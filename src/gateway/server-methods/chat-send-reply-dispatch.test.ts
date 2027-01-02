import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { buildEmbeddedRunPayloads } from "../../agents/embedded-agent-runner/run/payloads.js";
import { createSubscribedSessionHarness } from "../../agents/embedded-agent-subscribe.e2e-harness.js";
import { runAgentHarnessBeforeMessageWriteHook } from "../../agents/harness/hook-helpers.js";
import { observeReplyDelivery } from "../../agents/reply-completion.js";
import { guardSessionManager } from "../../agents/session-tool-result-guard-wrapper.js";
import { sessionManagerReadTranscriptStart } from "../../agents/sessions/session-manager-current-turn.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../../agents/stream-message-shared.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
} from "../../auto-reply/reply-payload.js";
import { createReplyDispatcher } from "../../auto-reply/reply/reply-dispatcher.js";
import type { ReplyDispatchOperation } from "../../auto-reply/reply/reply-dispatcher.types.js";
import {
  loadTranscriptEventsSync,
  resolveSessionTranscriptDatabasePath,
  replaceSessionEntry,
  SessionTranscriptProjectionUnavailableError,
} from "../../config/sessions/session-accessor.js";
import { loadSessionEntryForAdmission } from "../../config/sessions/session-accessor.sqlite-entry-admission.js";
import { memorySessionActorOwners } from "../../config/sessions/session-actor-memory-owner.js";
import { withSessionActorStorage } from "../../config/sessions/session-actor-storage-acquisition.js";
import * as historyReaders from "../../config/sessions/session-transcript-worker-readers.js";
import { withOwnedSessionTranscriptWrites } from "../../config/sessions/transcript-write-context.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import * as hookRunnerGlobal from "../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import {
  attachSessionTranscriptRunId,
  emitSessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  projectChatDisplayMessage,
  projectChatDisplayMessages,
} from "../chat-display-projection.js";
import { buildAssistantReplyContentFromInputs } from "./chat-assistant-content.js";
import {
  buildTranscriptReplyTextFromInputs,
  readChatSendReplyPayload,
  selectChatSendFinalReplyInputs,
} from "./chat-send-command-replies.js";
import {
  createReplyDispatch,
  createReplyTranscriptFixture,
  withReplyTranscript,
} from "./chat-send-reply-dispatch.test-support.js";

function interceptDeliverySnapshot(afterRead: () => void) {
  const createReaders = historyReaders.createSessionHistoryWorkerReaders;
  return vi
    .spyOn(historyReaders, "createSessionHistoryWorkerReaders")
    .mockImplementation((runRequest) => {
      const readers = createReaders(runRequest);
      return {
        ...readers,
        readAnchors: async (input, signal) => {
          const facts = await readers.readAnchors(input, signal);
          afterRead();
          return facts;
        },
      };
    });
}

async function withoutSql(pattern: RegExp, run: () => void | Promise<void>) {
  const sql = observeHostDataSql();
  try {
    await run();
    expect(sql.queries.filter((query) => pattern.test(query))).toEqual([]);
  } finally {
    sql.restore();
  }
}

const admission = { run: async <T>(operation: () => Promise<T>) => operation() };
const textBlock = (text: string) => ({ type: "text" as const, text });
const answerMessage = (content: Parameters<typeof buildAssistantMessage>[0]["content"]) =>
  buildAssistantMessage({
    model: { api: "openai-responses", provider: "openai", id: "synthetic" },
    content,
    stopReason: "stop",
    usage: buildUsageWithNoCost({}),
  });
const assistant = (content = "Committed answer.") => ({ role: "assistant", content });
const nextInput = () => ({
  role: "user",
  content: "Inspect the synthetic fixture.",
  idempotencyKey: "next-input:user",
});

describe("chat delivery watermark preparation", () => {
  it("consumes the committed manager boundary without caller transcript SQL", async () => {
    await withReplyTranscript(async ({ dispatch, append, scope, runId }) => {
      await append("prior-answer", assistant("Earlier answer."));
      const manager = await SessionManager.openAsync(scope);
      const observed = observeHostDataSql();
      try {
        const start = manager[sessionManagerReadTranscriptStart]();
        using realpath = vi.spyOn(fs.realpathSync, "native");
        expect(dispatch.captureAgentTranscriptStart(runId, start)).toBe(true);
        expect(realpath).not.toHaveBeenCalled();
        expect(
          observed.queries.filter((sql) =>
            /transcript_events|transcript_rewrite_watermarks|session_transcript_cold_archives/i.test(
              sql,
            ),
          ),
        ).toEqual([]);
      } finally {
        observed.restore();
      }
      expect(await dispatch.resolveReplyDelivery()).toBe("missing");
      await append("current-answer", assistant("Current answer."));
      expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
      expect(
        dispatch.captureAgentTranscriptStart(runId, {
          ...scope,
          sessionKey: `${scope.sessionKey}:bound`,
          generation: null,
          maxSeq: 0,
        }),
      ).toBe(false);
      expect(await dispatch.resolveReplyDelivery()).toBe("missing");
    });
  });

  it.each([false, true])(
    "keeps watermark and current-session reads off the Gateway thread (incognito=%s)",
    async (incognito) => {
      await withOpenClawTestState({ label: "chat-watermark-owner" }, async () => {
        const sessionKey = "agent:main:dashboard:incognito-watermark";
        const run = async () => {
          const { dispatch, append } = await createReplyTranscriptFixture(
            incognito ? sessionKey : undefined,
          );
          await dispatch.runAgentMediaTranscript(admission, async () => {
            await withoutSql(/\bfrom\s+"?session_(?:nodes|participants)\b/i, () => {
              dispatch.captureAgentTranscriptStart();
            });
            await append("answer", assistant());
            await withoutSql(
              /\bfrom\s+"?(?:transcript_events|session_nodes|session_participants)\b/i,
              async () => {
                using realpath = vi.spyOn(fs.realpathSync, "native");
                expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
                expect(realpath).not.toHaveBeenCalled();
              },
            );
          });
        };
        if (incognito) {
          await withSessionActorStorage(
            { sessionKey, agentId: "main" },
            {
              create: true,
              lifetime: { assertCurrent() {}, assertReadable() {} },
              authority: { assertCurrent() {}, authorize() {} },
            },
            async (binding) => {
              try {
                await run();
              } finally {
                memorySessionActorOwners.closeSession(
                  { agentId: binding.agentId, path: binding.path },
                  sessionKey,
                );
              }
            },
          );
        } else {
          await run();
        }
      });
    },
  );

  it.each(["retired", "aborted", "rejected"] as const)(
    "rechecks %s before consuming the delivery snapshot",
    async (change) => {
      await withReplyTranscript(async ({ dispatch, append, retire, abortController }) => {
        dispatch.captureAgentTranscriptStart();
        await append("answer", assistant());
        const failure = new Error("delivery snapshot read rejected");
        using _ = interceptDeliverySnapshot(() => {
          if (change === "retired") {
            retire();
          } else if (change === "aborted") {
            abortController.abort(failure);
          } else {
            throw failure;
          }
        });
        const delivery = dispatch.resolveReplyDelivery();
        if (change === "rejected" || change === "aborted") {
          await expect(delivery).rejects.toBe(failure);
        } else {
          expect(await delivery).toBe("missing");
        }
      }, true);
    },
  );

  it("uses admitted metadata with detached history and refreshes a changed tail", async () => {
    await withReplyTranscript(async ({ dispatch, append, appendSync, scope }) => {
      dispatch.captureAgentTranscriptStart();
      await append("answer", assistant());
      const { databaseClaim } = await loadSessionEntryForAdmission(scope);
      assert(
        "kind" in databaseClaim && databaseClaim.kind === "worker" && databaseClaim.reader,
        "Expected admitted durable session reader",
      );
      try {
        await withOwnedSessionTranscriptWrites(
          {
            sessionTarget: scope,
            sessionReader: databaseClaim.reader,
            withTranscriptWrite: async (write) => write(),
          },
          async () => {
            expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
            {
              using _ = interceptDeliverySnapshot(() => {
                appendSync("next-input", { role: "user", content: "A new question." });
              });
              expect(await dispatch.resolveReplyDelivery()).toBe("pending");
            }
            expect(await dispatch.resolveReplyDelivery()).toBe("missing");
            await append("next-answer", assistant("The new answer."));
            expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
          },
        );
      } finally {
        await databaseClaim.release();
      }
    });
  });
});

describe("buildAssistantReplyContentFromInputs", () => {
  it.each([false, true])("preserves typed fallback status (with answer=%s)", async (withAnswer) => {
    const notice = "Model Fallback: backup/model";
    const fallbackNotice = setReplyPayloadMetadata(
      { text: notice, isFallbackNotice: true },
      { modelFallbackNotice: true },
    );
    const inputs: ReplyDispatchOperation[] = createStructuredOutboundPayloadPlan([
      fallbackNotice,
      ...(withAnswer ? [{ text: "Done." }] : []),
    ]).map((plan) => ({ kind: "prepared", plan }));
    const content = [
      { type: "text", text: notice, openclawStatusNotice: true, openclawFallback: true },
      ...(withAnswer ? [textBlock("Done.")] : []),
    ];
    expect(
      await buildAssistantReplyContentFromInputs({
        sessionKey: "agent:main:main",
        agentId: "main",
        transcriptMediaMessage: {
          content: [],
          transcriptText: "",
          payloadTexts: [notice, "Done."],
        },
        inputs,
      }),
    ).toEqual({ assistantContent: content, persistedAssistantContent: content });
  });

  it.each([false, true])("projects visible content (reasoning only=%s)", async (reasoningOnly) => {
    const notice = "Model Fallback: backup/model";
    const payloads = [
      { text: "Thinking.", isReasoning: true },
      ...(!reasoningOnly ? [{ text: notice, isFallbackNotice: true }, { text: "Done." }] : []),
    ];
    const inputs: ReplyDispatchOperation[] = reasoningOnly
      ? createStructuredOutboundPayloadPlan(payloads).map((plan) => ({ kind: "prepared", plan }))
      : payloads.map((payload) => ({ kind: "raw", payload }));
    const status = { type: "text", text: notice, openclawStatusNotice: true };
    expect(
      await buildAssistantReplyContentFromInputs({
        sessionKey: "agent:main:main",
        agentId: "main",
        transcriptMediaMessage: {
          content: [],
          transcriptText: "",
          payloadTexts: ["Thinking.", notice, "Persisted."],
        },
        inputs,
      }),
    ).toEqual({
      assistantContent: reasoningOnly ? undefined : [status, textBlock("Done.")],
      persistedAssistantContent: reasoningOnly ? undefined : [status, textBlock("Persisted.")],
    });
  });
});

describe("createChatSendReplyDispatch", () => {
  it("owns assistant media before transcript publication only during its live dispatch", async () => {
    let current = true;
    const dispatch = createReplyDispatch("run-media", { isRunCurrent: () => current });
    const rawText =
      "[[reply_to_current]] Artifacts ready\nMEDIA:./artifact.json\n```text\nMEDIA:./example.png\n```";
    const prepare = () =>
      runAgentHarnessBeforeMessageWriteHook({
        message: answerMessage([textBlock(rawText)]),
        prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
      });
    expect(projectChatDisplayMessage(prepare())).toMatchObject({
      content: [textBlock(rawText)],
    });
    await dispatch.runAgentMediaTranscript(admission, async () => {
      const persisted = prepare();
      expect(persisted).toMatchObject({
        content: [textBlock(rawText)],
        openclawDelivery: { mediaUrls: ["./artifact.json"] },
      });
      expect(projectChatDisplayMessage(persisted)).toMatchObject({
        content: [
          textBlock("[[reply_to_current]] Artifacts ready\n```text\nMEDIA:./example.png\n```"),
        ],
      });
      current = false;
      expect(prepare()).not.toHaveProperty("openclawDelivery");
      current = true;
    });
    expect(prepare()).not.toHaveProperty("openclawDelivery");
  });

  it("captures visible replies, promotes tool media, and marks blocked turns", async () => {
    const markBlocked = vi.fn();
    const dispatch = createReplyDispatch("run-1", {
      isAgentRunStarted: () => false,
      userTurnRecorder: { markBlocked, getAdmissionReceipt: () => undefined },
    });
    const blockedPayload = setReplyPayloadMetadata(
      { text: "blocked" },
      { beforeAgentRunBlocked: true },
    );

    const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
    dispatcher.sendBlockReply(blockedPayload);
    dispatcher.sendToolResult({ text: "tool summary", mediaUrl: "https://example.test/audio.mp3" });
    dispatcher.sendFinalReply({ text: "done" });
    await dispatcher.waitForIdle();

    dispatcher.markComplete();
    expect(markBlocked).toHaveBeenCalledOnce();
    expect(
      dispatch.deliveredReplies.map(({ kind, input }) => ({
        kind,
        payload: readChatSendReplyPayload(input),
      })),
    ).toEqual([
      { payload: blockedPayload, kind: "block" },
      { payload: { text: undefined, mediaUrl: "https://example.test/audio.mp3" }, kind: "final" },
      { payload: { text: "done" }, kind: "final" },
    ]);
  });

  it("preserves prepared literal directives through callback modifiers and final projection", async () => {
    const dispatch = createReplyDispatch("run-prepared");
    const dispatcher = createReplyDispatcher({
      ...dispatch.dispatcherOptions,
      beforeDeliver: async (payload) =>
        copyReplyPayloadMetadata(payload, { ...payload, text: `${payload.text} changed` }),
    });
    const literalChunks = ["`prefix", "[[reply_to:literal]] [[audio_as_voice]] suffix`"];
    dispatcher.sendBlockReply({ text: "[[reply_to:command]] Command" });
    for (const plan of createStructuredOutboundPayloadPlan(
      literalChunks.map((text) => ({ text })),
    )) {
      dispatcher.sendPreparedReply("block", plan);
    }
    dispatcher.sendFinalReply({ text: "[[reply_to:command]] Command" });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    const inputs = selectChatSendFinalReplyInputs({
      deliveredReplies: dispatch.deliveredReplies,
      foldCommandBlocks: true,
      suppressReplies: false,
    });
    const prepared = inputs.filter((input) => input.kind === "prepared");
    for (const input of prepared) {
      expect(readChatSendReplyPayload(input).replyToId).toBeUndefined();
      expect(readChatSendReplyPayload(input).audioAsVoice).not.toBe(true);
    }
    const visible = ["Command changed", ...literalChunks.map((text) => `${text} changed`)].join(
      "\n\n",
    );
    const content = await buildAssistantReplyContentFromInputs({
      sessionKey: "agent:main:main",
      inputs,
    });
    expect(content.assistantContent).toEqual([textBlock(visible)]);
    expect(buildTranscriptReplyTextFromInputs(inputs)).toBe(`[[reply_to:command]]\n${visible}`);
  });

  it.each(["raw", "prepared"] as const)(
    "preserves indented code through split %s WebChat replies",
    async (operation) => {
      const text = "    const value = 1;\n    use(value);";
      const dispatch = createReplyDispatch("run-indented-code");
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      const payloads = [{ text: "    const value = 1;\n" }, { text: "    use(value);" }];
      if (operation === "prepared") {
        for (const plan of createStructuredOutboundPayloadPlan(payloads)) {
          dispatcher.sendPreparedReply("final", plan);
        }
      } else {
        for (const payload of payloads) {
          dispatcher.sendFinalReply(payload);
        }
      }
      dispatcher.markComplete();
      await dispatcher.waitForIdle();

      const inputs = selectChatSendFinalReplyInputs({
        deliveredReplies: dispatch.deliveredReplies,
        foldCommandBlocks: false,
        suppressReplies: false,
      });
      const content = await buildAssistantReplyContentFromInputs({
        sessionKey: "agent:main:main",
        inputs,
      });

      expect.soft(content.assistantContent).toEqual([textBlock(text)]);
      expect.soft(buildTranscriptReplyTextFromInputs(inputs)).toBe(text);
    },
  );

  it("publishes ordered command text while pending and suppresses hidden or retired output", async () => {
    let current = true;
    let agentRunStarted = false;
    const onCommandBlock = vi.fn();
    const dispatch = createReplyDispatch("run-command", {
      isAgentRunStarted: () => agentRunStarted,
      isRunCurrent: () => current,
      onCommandBlock,
      commandTurn: true,
    });
    const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
    dispatcher.sendBlockReply({ text: "[[reply_to_current]] First" });
    await dispatcher.waitForIdle();
    for (const text of ["Second", "NO_REPLY", "NO_REPLY.", "ANNOUNCE_SKIP"]) {
      dispatcher.sendBlockReply({ text });
      await dispatcher.waitForIdle();
    }
    const expected = "First\n\nSecond\n\nNO_REPLY\n\nNO_REPLY.\n\nANNOUNCE_SKIP";
    expect(onCommandBlock).toHaveBeenLastCalledWith(expected);

    onCommandBlock.mockClear();
    dispatcher.sendBlockReply({ text: "hidden reasoning", isReasoning: true });
    dispatcher.sendBlockReply({ text: "side answer", btw: { question: "side question" } });
    await dispatcher.waitForIdle();
    expect(onCommandBlock).not.toHaveBeenCalled();

    current = false;
    dispatcher.sendBlockReply({ text: "retired command" });
    await dispatcher.waitForIdle();
    expect(onCommandBlock).not.toHaveBeenCalled();

    current = true;
    agentRunStarted = true;
    dispatcher.sendBlockReply({ text: "native agent stream" });
    dispatcher.sendFinalReply({ text: "native final" });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();
    expect(onCommandBlock).not.toHaveBeenCalled();
  });

  it("publishes only compaction notices before an ordinary turn's run starts", async () => {
    const onCommandBlock = vi.fn();
    const dispatch = createReplyDispatch("run-ordinary", {
      isAgentRunStarted: () => false,
      onCommandBlock,
    });
    const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
    dispatcher.sendBlockReply({ text: "inline status", isStatusNotice: true });
    dispatcher.sendBlockReply({ text: "🧹 Compacting context...", isCompactionNotice: true });
    await dispatcher.waitForIdle();
    expect(onCommandBlock.mock.calls).toEqual([["🧹 Compacting context..."]]);
  });

  it("keeps every capture and media side effect behind beforeDeliver cancellation", async () => {
    const markBlocked = vi.fn();
    const dispatch = createReplyDispatch("run-cancel", {
      isRunCurrent: undefined,
      userTurnRecorder: { markBlocked, getAdmissionReceipt: () => undefined },
    });
    const dispatcher = createReplyDispatcher({
      ...dispatch.dispatcherOptions,
      beforeDeliver: async () => null,
    });

    dispatcher.sendBlockReply(
      setReplyPayloadMetadata({ text: "blocked" }, { beforeAgentRunBlocked: true }),
    );
    dispatcher.sendToolResult({ mediaUrl: "https://example.test/tool.png" });
    dispatcher.sendFinalReply({ mediaUrl: "https://example.test/final.png" });
    for (const plan of createStructuredOutboundPayloadPlan([
      setReplyPayloadMetadata({ text: "prepared blocked" }, { beforeAgentRunBlocked: true }),
    ])) {
      dispatcher.sendPreparedReply("block", plan);
    }
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    expect(dispatch.deliveredReplies).toEqual([]);
    expect(markBlocked).not.toHaveBeenCalled();
  });

  it("finalizes media inside the admission without masking dispatch errors", async () => {
    const dispatchError = new Error("dispatch failed");
    const warn = vi.fn();
    let insideAdmission = false;
    let finalizedInsideAdmission = false;
    const dispatch = createReplyDispatch("run-finalize", {
      isRunCurrent: undefined,
      isAgentRunStarted: () => {
        finalizedInsideAdmission = insideAdmission;
        throw new Error("finalizer failed");
      },
      logGateway: { ...createSubsystemLogger("test/chat-send-reply-dispatch"), warn },
    });
    const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
    dispatcher.sendFinalReply({ mediaUrl: "https://example.test/final.png" });
    dispatcher.markComplete();
    await dispatcher.waitForIdle();

    await expect(
      dispatch.runAgentMediaTranscript(
        {
          run: async (operation) => {
            insideAdmission = true;
            try {
              return await operation();
            } finally {
              insideAdmission = false;
            }
          },
        },
        async () => {
          throw dispatchError;
        },
      ),
    ).rejects.toBe(dispatchError);

    expect(finalizedInsideAdmission).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });

  it.each([
    { phase: "final_answer", text: "Fixture inspected.", expected: "delivered" },
    { phase: "commentary", text: "Inspecting the fixture.", expected: "missing" },
    { phase: undefined, text: "Inspecting the fixture.", expected: "missing" },
    { phase: "final_answer", text: "NO_REPLY", expected: "delivered" },
    { phase: "final_answer", text: "", expected: "missing" },
  ])(
    "uses committed display answers, not tool progress ($phase, $text)",
    async ({ phase, text, expected }) => {
      await withReplyTranscript(async ({ dispatch, append }) => {
        dispatch.captureAgentTranscriptStart();
        await append("answer", {
          role: "assistant",
          stopReason: "toolUse",
          content: [
            {
              ...textBlock(text),
              ...(phase ? { textSignature: JSON.stringify({ v: 1, id: "answer", phase }) } : {}),
            },
            { type: "toolCall", id: "read-fixture", name: "read", arguments: {} },
          ],
        });
        await append("tool-result", {
          role: "toolResult",
          toolCallId: "read-fixture",
          content: [textBlock("Fixture exists.")],
        });
        await append("silent-terminal", {
          role: "assistant",
          stopReason: "stop",
          content: [textBlock("NO_REPLY")],
        });
        expect(await dispatch.resolveReplyDelivery()).toBe(expected);
      }, true);
    },
  );

  it("retains pending custody when committed answer projection is unavailable", async () => {
    await withReplyTranscript(async ({ dispatch, append, scope }) => {
      dispatch.captureAgentTranscriptStart();
      await append("answer", assistant());
      let unavailable = true;
      using _ = interceptDeliverySnapshot(() => {
        if (unavailable) {
          unavailable = false;
          throw new SessionTranscriptProjectionUnavailableError(scope.sessionId);
        }
      });
      expect(await observeReplyDelivery(dispatch.resolveReplyDelivery, 0, () => {})).toBe(
        "pending",
      );
      expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
    });
  });

  it("requires a committed answer after the current input, not an earlier input or preview", async () => {
    await withReplyTranscript(async ({ dispatch, append, scope, runId }) => {
      await append("prior-answer", assistant("Earlier answer."));
      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        emitSessionTranscriptUpdate({
          target: scope,
          messageId: "uncommitted-answer",
          message: attachSessionTranscriptRunId(assistant("Preview only."), runId),
        });
        expect(await dispatch.resolveReplyDelivery()).toBe("missing");
        await append("first-answer", assistant());
        expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
        expect(await dispatch.resolveReplyDelivery(8)).toBe("missing");
        await append("next-input", nextInput());
        expect(await dispatch.resolveReplyDelivery(8)).toBe("missing");
        await append("next-answer", assistant("Next fixture inspected."));
        expect(await dispatch.resolveReplyDelivery(8)).toBe("delivered");
        dispatch.captureAgentTranscriptStart("successor-run");
        await append("retired-run-answer", assistant("Late old-run answer."));
        expect(await dispatch.resolveReplyDelivery()).toBe("missing");
      });
      expect(await dispatch.resolveReplyDelivery()).toBe("missing");
    });
  });

  it.each(["retired", "aborted", "lifecycle", "reset", "foreign-lifecycle"] as const)(
    "rechecks accepted history against %s changes",
    async (change) => {
      await withReplyTranscript(async ({ dispatch, append, scope, abortController, retire }) => {
        dispatch.captureAgentTranscriptStart();
        await append("answer", assistant());
        expect(await dispatch.resolveReplyDelivery()).toBe("delivered");
        const inFlightReceipt =
          change === "retired" || change === "aborted"
            ? dispatch.resolveReplyDelivery()
            : undefined;
        if (change === "retired") {
          retire();
        } else if (change === "aborted") {
          abortController.abort();
        } else if (change === "lifecycle" || change === "reset") {
          await replaceSessionEntry(scope, {
            sessionId: change === "reset" ? "replacement-session" : scope.sessionId,
            lifecycleRevision: "replacement",
            updatedAt: 2,
          });
        } else if (change === "foreign-lifecycle") {
          const foreign = new DatabaseSync(resolveSessionTranscriptDatabasePath(scope));
          try {
            foreign
              .prepare(
                "UPDATE session_nodes SET entry_json = json_set(entry_json, '$.lifecycleRevision', ?) WHERE session_key = ?",
              )
              .run("foreign-replacement", scope.sessionKey);
          } finally {
            foreign.close();
          }
        }
        if (inFlightReceipt) {
          expect(await inFlightReceipt).toBe("missing");
        }
        expect(await dispatch.resolveReplyDelivery()).toBe("missing");
      }, true);
    },
  );

  it.each(["new-input", "branch", "answer-rewrite", "unrelated-rewrite", "append"] as const)(
    "retains factual delivery while rechecking a concurrent %s",
    async (change) => {
      await withReplyTranscript(async ({ dispatch, append, appendSync, rewriteSync, inputId }) => {
        dispatch.captureAgentTranscriptStart();
        await append("answer", assistant());
        {
          using _ = interceptDeliverySnapshot(() => {
            if (change === "new-input") {
              appendSync("next-input", nextInput());
            } else if (change === "branch" || change === "append") {
              appendSync(
                "later-answer",
                assistant("NO_REPLY"),
                change === "branch" ? inputId : undefined,
              );
            } else {
              rewriteSync(
                change === "answer-rewrite" ? "answer" : inputId,
                change === "answer-rewrite" ? "NO_REPLY" : "Edited input display.",
              );
            }
          });
          expect(await dispatch.resolveReplyDelivery()).toBe("pending");
        }
        expect(await dispatch.resolveReplyDelivery()).toBe(
          change === "append" || change === "unrelated-rewrite" ? "delivered" : "missing",
        );
      }, true);
    },
  );
});

it.each([
  { replyCount: 1, streaming: false, silentTail: false },
  { replyCount: 2, streaming: true, silentTail: false },
  { replyCount: 2, streaming: true, silentTail: false, freshAttempts: true },
  { replyCount: 1, streaming: false, silentTail: true },
])(
  "enriches $replyCount exact document replies (streaming=$streaming, silentTail=$silentTail, freshAttempts=$freshAttempts)",
  async ({ replyCount, streaming, silentTail, freshAttempts }) => {
    await withReplyTranscript(async ({ dispatch, scope, runId, userTurnRecorder }, state) => {
      const filename = state.statePath("media", "contributor-checklist.md");
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, "# Contributor checklist\n- [ ] Run the focused check\n");
      const originals: unknown[] = [];
      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Attached guide contents.\nInspect the synthetic fixture.", () => {});
        const manager = guardSessionManager(await SessionManager.openAsync(scope), {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          runId,
        });
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        const streamed = new Array<ReturnType<typeof getReplyPayloadMetadata>>();
        const subscribe = () =>
          createSubscribedSessionHarness({
            runId,
            blockReplyBreak: "message_end",
            onBlockReply: streaming
              ? (payload) => {
                  streamed.push(getReplyPayloadMetadata(payload));
                  dispatcher.sendBlockReply(payload);
                }
              : undefined,
          });
        let { emit, subscription } = subscribe();
        const persist = async (message: ReturnType<typeof answerMessage>) => {
          originals.push(structuredClone(message.content));
          emit({ type: "message_start", message });
          emit({ type: "message_end", message });
          await subscription.waitForPendingEvents();
          const completed = subscription.getCurrentAttemptAssistant();
          await manager.appendMessageAsync(message);
          return completed;
        };
        try {
          for (let index = 1; index <= replyCount; index += 1) {
            if (freshAttempts && index > 1) {
              subscription.unsubscribe();
              ({ emit, subscription } = subscribe());
            }
            const text = `Checklist reply ${index}.\nMEDIA:${filename}`;
            const message = answerMessage([
              { ...textBlock(text), textSignature: `signed-answer-${index}` },
            ]);
            const completed = await persist(message);
            if (streaming) {
              continue;
            }
            if (silentTail) {
              await persist(answerMessage([]));
              expect(subscription.getKeptAnswer()).toBeDefined();
            }
            const payloads = buildEmbeddedRunPayloads({
              assistantTexts: [text],
              lastAssistant: message,
              currentAssistant: silentTail ? subscription.getCurrentAttemptAssistant() : completed,
              keptAnswer: subscription.getKeptAnswer(),
              assistantMessageIndex: index,
              isCronTrigger: false,
              sessionKey: scope.sessionKey,
              verboseLevel: "off",
              reasoningLevel: "off",
              toolResultFormat: "plain",
            });
            expect(payloads).toHaveLength(1);
            dispatcher.sendFinalReply(payloads[0]!);
          }
        } finally {
          subscription.unsubscribe();
        }
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
        if (freshAttempts) {
          expect(streamed.map((reply) => reply?.assistantMessageIndex)).toEqual([1, 1]);
          const committedIds = streamed.map(
            (reply) => reply?.assistantTranscriptSource?.committedMessageId,
          );
          expect(committedIds).toEqual([expect.any(String), expect.any(String)]);
          expect(new Set(committedIds).size).toBe(2);
        }
      });
      const events = loadTranscriptEventsSync(scope).map(asOptionalRecord);
      const assistants = events
        .map((event) => asOptionalRecord(event?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(replyCount + Number(silentTail));
      expect(assistants.map((message) => message?.content)).toEqual(originals);
      for (const message of assistants.slice(0, replyCount)) {
        const display = projectChatDisplayMessage(message);
        const displayContent = display?.content;
        const content = Array.isArray(displayContent) ? displayContent.map(asOptionalRecord) : [];
        expect(content.filter((block) => block?.type === "attachment")).toHaveLength(1);
        expect(JSON.stringify(display)).not.toContain("MEDIA:");
      }
    });
  },
);

it("keeps before_message_write edits once when settling committed media replies", async () => {
  await withReplyTranscript(async ({ dispatch, scope, runId, userTurnRecorder }, state) => {
    const filename = state.statePath("media", "hook-edited-checklist.md");
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "# Hook edited checklist\n");
    const hookSpy = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            if (message?.role !== "assistant" || !Array.isArray(message.content)) {
              return undefined;
            }
            const nextContent = message.content.map((entry) => {
              const block = asOptionalRecord(entry);
              return block?.type === "text" && typeof block.text === "string"
                ? { ...block, text: `${block.text}\n\nFOOTER LINE` }
                : entry;
            });
            return { message: { ...message, content: nextContent } };
          },
        },
      ]).runner,
    );
    try {
      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Inspect the synthetic fixture.", () => {});
        const manager = guardSessionManager(await SessionManager.openAsync(scope), {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          runId,
          prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
        });
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        const { emit, subscription } = createSubscribedSessionHarness({
          runId,
          blockReplyBreak: "message_end",
        });
        const preHookText = `Caption.\n\nMEDIA:${filename}`;
        const message = answerMessage([textBlock(preHookText)]);
        try {
          emit({ type: "message_start", message });
          emit({ type: "message_end", message });
          await subscription.waitForPendingEvents();
          const completed = subscription.getCurrentAttemptAssistant();
          await manager.appendMessageAsync(message);
          const payloads = buildEmbeddedRunPayloads({
            assistantTexts: [preHookText],
            lastAssistant: message,
            currentAssistant: completed,
            keptAnswer: subscription.getKeptAnswer(),
            assistantMessageIndex: 1,
            isCronTrigger: false,
            sessionKey: scope.sessionKey,
            verboseLevel: "off",
            reasoningLevel: "off",
            toolResultFormat: "plain",
          });
          expect(payloads).toHaveLength(1);
          dispatcher.sendFinalReply(payloads[0]!);
        } finally {
          subscription.unsubscribe();
        }
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      });
    } finally {
      hookSpy.mockRestore();
    }
    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message) => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.content).toEqual([
      textBlock(`Caption.\n\nMEDIA:${filename}\n\nFOOTER LINE`),
    ]);
    const display = projectChatDisplayMessage(assistants[0]);
    const displayContent = Array.isArray(display?.content)
      ? display.content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment", "text"]);
    expect(displayContent[0]?.text).toBe("Caption.\n");
    expect(displayContent[2]?.text).toBe("FOOTER LINE");
    expect(JSON.stringify(display)).not.toContain("MEDIA:");
  });
});

it.each([
  { path: "keyed-plain", hookFooter: false },
  { path: "keyed-hook", hookFooter: true },
  { path: "committed-hook", hookFooter: true },
] as const)(
  "preserves configured responsePrefix on media replies ($path)",
  async ({ path: variant, hookFooter }) => {
    await withOpenClawTestState({ label: "reply-prefix-media" }, async (state) => {
      await state.writeConfig({ messages: { responsePrefix: "[Agent]" } });
      const { dispatch, scope, runId, userTurnRecorder, append } =
        await createReplyTranscriptFixture(`agent:main:prefix-${variant}`, true);
      const filename = state.statePath("media", `prefix-${variant}.md`);
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, "# Prefixed media checklist\n");
      const hookSpy = hookFooter
        ? vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
            createHookRunnerWithRegistry([
              {
                hookName: "before_message_write",
                handler: (event: unknown) => {
                  const message = asOptionalRecord(asOptionalRecord(event)?.message);
                  if (message?.role !== "assistant" || !Array.isArray(message.content)) {
                    return undefined;
                  }
                  const nextContent = message.content.map((entry) => {
                    const block = asOptionalRecord(entry);
                    return block?.type === "text" && typeof block.text === "string"
                      ? { ...block, text: `${block.text}\n\nFOOTER LINE` }
                      : entry;
                  });
                  return { message: { ...message, content: nextContent } };
                },
              },
            ]).runner,
          )
        : undefined;
      const preHookText = `Caption.\n\nMEDIA:${filename}`;
      const expectedPersistedText = hookFooter ? `${preHookText}\n\nFOOTER LINE` : preHookText;
      try {
        await dispatch.runAgentMediaTranscript(admission, async () => {
          dispatch.captureAgentTranscriptStart();
          const capturePrompt = userTurnRecorder.captureModelPromptProjection;
          assert(capturePrompt, "Expected the real user-turn prompt projection owner");
          await capturePrompt("Inspect the synthetic fixture.", () => {});
          const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
          if (variant === "committed-hook") {
            const manager = guardSessionManager(await SessionManager.openAsync(scope), {
              agentId: scope.agentId,
              sessionKey: scope.sessionKey,
              runId,
              prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
            });
            const { emit, subscription } = createSubscribedSessionHarness({
              runId,
              blockReplyBreak: "message_end",
            });
            const message = answerMessage([textBlock(preHookText)]);
            try {
              emit({ type: "message_start", message });
              emit({ type: "message_end", message });
              await subscription.waitForPendingEvents();
              const completed = subscription.getCurrentAttemptAssistant();
              await manager.appendMessageAsync(message);
              const payloads = buildEmbeddedRunPayloads({
                assistantTexts: [preHookText],
                lastAssistant: message,
                currentAssistant: completed,
                keptAnswer: subscription.getKeptAnswer(),
                assistantMessageIndex: 1,
                isCronTrigger: false,
                sessionKey: scope.sessionKey,
                verboseLevel: "off",
                reasoningLevel: "off",
                toolResultFormat: "plain",
              });
              expect(payloads).toHaveLength(1);
              dispatcher.sendFinalReply(payloads[0]!);
            } finally {
              subscription.unsubscribe();
            }
          } else {
            const idempotencyKey = `cli-assistant:prefix-${variant}`;
            await append("cli-prefix-answer", {
              ...answerMessage([textBlock(expectedPersistedText)]),
              api: "cli",
              provider: "claude-cli",
              idempotencyKey,
            });
            dispatcher.sendFinalReply(
              setReplyPayloadMetadata(
                {
                  text: "Caption.",
                  mediaUrl: filename,
                  mediaUrls: [filename],
                  trustedLocalMedia: true,
                },
                {
                  assistantTranscriptOwned: true,
                  assistantTranscriptIdempotencyKey: idempotencyKey,
                },
              ),
            );
          }
          dispatcher.markComplete();
          await dispatcher.waitForIdle();
        });
      } finally {
        hookSpy?.mockRestore();
      }
      const assistants = loadTranscriptEventsSync(scope)
        .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(1);
      expect(assistants[0]?.content).toEqual([textBlock(expectedPersistedText)]);
      const display = projectChatDisplayMessage(assistants[0]);
      const displayContent = Array.isArray(display?.content)
        ? display.content.map(asOptionalRecord)
        : [];
      if (hookFooter) {
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment", "text"]);
        expect(displayContent[0]?.text).toBe("[Agent] Caption.\n");
        expect(displayContent[2]?.text).toBe("FOOTER LINE");
      } else {
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment"]);
        expect(displayContent[0]?.text).toBe("[Agent] Caption.\n");
      }
      expect(JSON.stringify(display)).not.toContain("MEDIA:");
    });
  },
);

it("preserves signed final media caption beside commentary and responsePrefix through history projection", async () => {
  await withOpenClawTestState({ label: "reply-phased-media-history" }, async (state) => {
    await state.writeConfig({ messages: { responsePrefix: "[Agent]" } });
    const { dispatch, scope, userTurnRecorder, append } = await createReplyTranscriptFixture(
      "agent:main:phased-media-history",
      true,
    );
    const filename = state.statePath("media", "phased-media.md");
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "# Phased media checklist\n");
    const idempotencyKey = "cli-assistant:phased-media-history";
    await dispatch.runAgentMediaTranscript(admission, async () => {
      dispatch.captureAgentTranscriptStart();
      const capturePrompt = userTurnRecorder.captureModelPromptProjection;
      assert(capturePrompt, "Expected the real user-turn prompt projection owner");
      await capturePrompt("Inspect the phased fixture.", () => {});
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      await append("cli-phased-answer", {
        ...answerMessage([
          {
            ...textBlock("Checking files..."),
            textSignature: JSON.stringify({ v: 1, id: "c1", phase: "commentary" }),
          },
          {
            ...textBlock(`Caption.\n\nMEDIA:${filename}\n\nFOOTER LINE`),
            textSignature: JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
          },
        ]),
        api: "cli",
        provider: "claude-cli",
        idempotencyKey,
      });
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata(
          {
            text: "Caption.",
            mediaUrl: filename,
            mediaUrls: [filename],
            trustedLocalMedia: true,
          },
          {
            assistantTranscriptOwned: true,
            assistantTranscriptIdempotencyKey: idempotencyKey,
          },
        ),
      );
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    });
    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message): message is Record<string, unknown> => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    const history = projectChatDisplayMessages(assistants);
    expect(history).toHaveLength(1);
    const displayContent = Array.isArray(history[0]?.content)
      ? history[0].content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment", "text"]);
    expect(displayContent[0]?.text).toBe("[Agent] Caption.\n");
    expect(displayContent[2]?.text).toBe("FOOTER LINE");
    expect(JSON.stringify(history)).not.toContain("Checking files...");
    expect(JSON.stringify(history)).not.toContain("MEDIA:");
  });
});

it("does not disclose pre-hook caption when before_message_write clears all text beside a separate attachment", async () => {
  await withReplyTranscript(async ({ dispatch, scope, runId, userTurnRecorder }, state) => {
    const filename = state.statePath("media", "hook-cleared-separate.md");
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "# Hook cleared attachment\n");
    const preHookCaption = "Sensitive pre-hook caption.";
    const hookSpy = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            return message?.role === "assistant"
              ? { message: { ...message, content: [] } }
              : undefined;
          },
        },
      ]).runner,
    );
    try {
      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Inspect the cleared-caption fixture.", () => {});
        const manager = guardSessionManager(await SessionManager.openAsync(scope), {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          runId,
          prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
        });
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        const { emit, subscription } = createSubscribedSessionHarness({
          runId,
          blockReplyBreak: "message_end",
        });
        const message = answerMessage([textBlock(preHookCaption)]);
        try {
          emit({ type: "message_start", message });
          emit({ type: "message_end", message });
          await subscription.waitForPendingEvents();
          const completed = subscription.getCurrentAttemptAssistant();
          const committedMessageId = await manager.appendMessageAsync(message);
          assert(typeof committedMessageId === "string" && committedMessageId.length > 0);
          const payloads = buildEmbeddedRunPayloads({
            assistantTexts: [preHookCaption],
            lastAssistant: message,
            currentAssistant: completed,
            keptAnswer: subscription.getKeptAnswer(),
            assistantMessageIndex: 1,
            isCronTrigger: false,
            sessionKey: scope.sessionKey,
            verboseLevel: "off",
            reasoningLevel: "off",
            toolResultFormat: "plain",
          });
          expect(payloads).toHaveLength(1);
          dispatcher.sendFinalReply(
            setReplyPayloadMetadata(
              copyReplyPayloadMetadata(payloads[0]!, {
                ...payloads[0]!,
                mediaUrl: filename,
                mediaUrls: [filename],
                trustedLocalMedia: true,
              }),
              { assistantTranscriptSource: { committedMessageId } },
            ),
          );
        } finally {
          subscription.unsubscribe();
        }
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      });
    } finally {
      hookSpy.mockRestore();
    }
    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message): message is Record<string, unknown> => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(assistants[0]?.content).toEqual([]);
    const history = projectChatDisplayMessages(assistants);
    expect(history).toHaveLength(1);
    const displayContent = Array.isArray(history[0]?.content)
      ? history[0].content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual(["attachment"]);
    expect(JSON.stringify(history)).not.toContain(preHookCaption);
  });
});

it("keeps a separately appended hook footer block visible in phased media history projection", async () => {
  await withReplyTranscript(async ({ dispatch, scope, runId, userTurnRecorder }, state) => {
    const filename = state.statePath("media", "phased-separate-footer.md");
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "# Phased separate footer\n");
    const hookSpy = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
      createHookRunnerWithRegistry([
        {
          hookName: "before_message_write",
          handler: (event: unknown) => {
            const message = asOptionalRecord(asOptionalRecord(event)?.message);
            if (message?.role !== "assistant" || !Array.isArray(message.content)) {
              return undefined;
            }
            return {
              message: {
                ...message,
                content: [...message.content, textBlock("FOOTER LINE")],
              },
            };
          },
        },
      ]).runner,
    );
    try {
      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Inspect the phased separate-footer fixture.", () => {});
        const manager = guardSessionManager(await SessionManager.openAsync(scope), {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          runId,
          prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
        });
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        const { emit, subscription } = createSubscribedSessionHarness({
          runId,
          blockReplyBreak: "message_end",
        });
        const preHookText = `Caption.\nMEDIA:${filename}`;
        const message = answerMessage([
          {
            ...textBlock(preHookText),
            textSignature: JSON.stringify({ v: 1, id: "f1", phase: "final_answer" }),
          },
        ]);
        try {
          emit({ type: "message_start", message });
          emit({ type: "message_end", message });
          await subscription.waitForPendingEvents();
          const completed = subscription.getCurrentAttemptAssistant();
          await manager.appendMessageAsync(message);
          const payloads = buildEmbeddedRunPayloads({
            assistantTexts: [preHookText],
            lastAssistant: message,
            currentAssistant: completed,
            keptAnswer: subscription.getKeptAnswer(),
            assistantMessageIndex: 1,
            isCronTrigger: false,
            sessionKey: scope.sessionKey,
            verboseLevel: "off",
            reasoningLevel: "off",
            toolResultFormat: "plain",
          });
          expect(payloads).toHaveLength(1);
          dispatcher.sendFinalReply(payloads[0]!);
        } finally {
          subscription.unsubscribe();
        }
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      });
    } finally {
      hookSpy.mockRestore();
    }
    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message): message is Record<string, unknown> => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    const history = projectChatDisplayMessages(assistants);
    expect(history).toHaveLength(1);
    const displayContent = Array.isArray(history[0]?.content)
      ? history[0].content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment", "text"]);
    expect(displayContent[0]?.text).toBe("Caption.");
    expect(displayContent[2]?.text).toBe("FOOTER LINE");
    expect(JSON.stringify(history)).not.toContain("MEDIA:");
  });
});

it("keeps a final attachment visible when only the final caption is cleared beside signed commentary", async () => {
  await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append }, state) => {
    const filename = state.statePath("media", "commentary-cleared-caption.md");
    await mkdir(path.dirname(filename), { recursive: true });
    await writeFile(filename, "# Cleared caption beside commentary\n");
    const preHookCaption = "Sensitive pre-hook caption.";
    const idempotencyKey = "cli-assistant:commentary-cleared-caption";
    await dispatch.runAgentMediaTranscript(admission, async () => {
      dispatch.captureAgentTranscriptStart();
      const capturePrompt = userTurnRecorder.captureModelPromptProjection;
      assert(capturePrompt, "Expected the real user-turn prompt projection owner");
      await capturePrompt("Inspect commentary plus cleared caption.", () => {});
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      await append("cli-commentary-cleared", {
        ...answerMessage([
          {
            ...textBlock("Checking files..."),
            textSignature: JSON.stringify({ v: 1, id: "c1", phase: "commentary" }),
          },
        ]),
        api: "cli",
        provider: "claude-cli",
        idempotencyKey,
      });
      dispatcher.sendFinalReply(
        setReplyPayloadMetadata(
          {
            text: preHookCaption,
            mediaUrl: filename,
            mediaUrls: [filename],
            trustedLocalMedia: true,
          },
          {
            assistantTranscriptOwned: true,
            assistantTranscriptIdempotencyKey: idempotencyKey,
          },
        ),
      );
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    });
    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message): message is Record<string, unknown> => message?.role === "assistant");
    expect(assistants).toHaveLength(1);

    const defaultHistory = projectChatDisplayMessages(assistants);
    expect(defaultHistory).toHaveLength(1);
    const defaultBlocks = Array.isArray(defaultHistory[0]?.content)
      ? defaultHistory[0].content.map(asOptionalRecord)
      : [];
    expect(defaultBlocks.filter((block) => block?.type === "attachment")).toHaveLength(1);
    expect(JSON.stringify(defaultHistory)).not.toContain(preHookCaption);
    expect(JSON.stringify(defaultHistory)).not.toContain("Checking files...");

    const withFallbacks = projectChatDisplayMessages(assistants, {
      includeCommentaryFallbacks: true,
    });
    expect(withFallbacks).toHaveLength(2);
    expect(withFallbacks[0]).toMatchObject({
      content: [textBlock("Checking files...")],
      openclawStreamFallback: { itemId: "c1" },
    });
    const finalBlocks = Array.isArray(withFallbacks[1]?.content)
      ? withFallbacks[1].content.map(asOptionalRecord)
      : [];
    expect(finalBlocks.filter((block) => block?.type === "attachment")).toHaveLength(1);
    expect(JSON.stringify(withFallbacks[1])).not.toContain(preHookCaption);
  });
});

it.each([
  { label: "trailing-space unedited", usageLine: "Usage: 12 in / 3 out ", hookFooter: false },
  { label: "trailing-space hook-edited", usageLine: "Usage: 12 in / 3 out ", hookFooter: true },
  {
    label: "indented trailing-space hook-edited",
    usageLine: "  Usage: 12 in / 3 out ",
    hookFooter: true,
  },
])(
  "preserves custom usage footer after WebChat PDF media preparation trims trailing whitespace ($label)",
  async ({ label, usageLine, hookFooter }) => {
    await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append }, state) => {
      const filename = state.statePath("media", "receipt.pdf");
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, Buffer.from("%PDF-1.4\n%%EOF\n", "utf8"));
      const preHookText = `Caption.\n\nMEDIA:${filename}`;
      const persistedText = hookFooter ? `${preHookText}\n\nFOOTER LINE` : preHookText;
      const idempotencyKey = `cli-assistant:pdf-usage-${label.replaceAll(" ", "-")}`;

      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Attach the PDF with usage footer.", () => {});
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        await append("cli-pdf-usage", {
          ...answerMessage([textBlock(persistedText)]),
          api: "cli",
          provider: "claude-cli",
          idempotencyKey,
        });
        dispatcher.sendFinalReply(
          setReplyPayloadMetadata(
            {
              text: `Caption.\n${usageLine}`,
              mediaUrl: filename,
              mediaUrls: [filename],
              trustedLocalMedia: true,
            },
            {
              assistantTranscriptOwned: true,
              assistantTranscriptIdempotencyKey: idempotencyKey,
              responseUsageLine: usageLine,
            },
          ),
        );
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      });

      const assistants = loadTranscriptEventsSync(scope)
        .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(1);
      expect(assistants[0]?.content).toEqual([textBlock(persistedText)]);
      const display = projectChatDisplayMessage(assistants[0]);
      const displayContent = Array.isArray(display?.content)
        ? display.content.map(asOptionalRecord)
        : [];
      if (hookFooter) {
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment", "text"]);
        expect(displayContent[0]?.text).toBe("Caption.\n");
        expect(displayContent[2]?.text).toBe(`FOOTER LINE\n${usageLine}`);
      } else {
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment"]);
        expect(displayContent[0]?.text).toBe(`Caption.\n${usageLine}`);
      }
      expect(JSON.stringify(display)).not.toContain("MEDIA:");
    });
  },
);

it.each([
  { label: "replacement", nextText: "Published caption" },
  { label: "redaction to empty", nextText: "" },
])(
  "honors reply_payload_sending caption $label on keyed WebChat CLI media replies without disclosing draft text",
  async ({ label, nextText }) => {
    await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append }, state) => {
      const { runReplyPayloadSendingHook } =
        await import("../../auto-reply/reply/reply-payload-sending-hook.js");
      const filename = state.statePath("media", "draft-proof.png");
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(
        filename,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const idempotencyKey = `cli-assistant:delivery-hook-${label.replaceAll(" ", "-")}`;
      const { runner } = createHookRunnerWithRegistry([
        {
          hookName: "reply_payload_sending",
          handler: (event: unknown) => {
            const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
            return payload ? { payload: { ...payload, text: nextText } } : undefined;
          },
        },
      ]);

      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Send the drafted media reply.", () => {});
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        await append("cli-draft-media", {
          ...answerMessage([textBlock(`Draft caption\n\nMEDIA:${filename}`)]),
          api: "cli",
          provider: "claude-cli",
          idempotencyKey,
        });
        const hooked = await runReplyPayloadSendingHook(
          {
            payload: setReplyPayloadMetadata(
              {
                text: "Draft caption",
                mediaUrl: filename,
                mediaUrls: [filename],
                trustedLocalMedia: true,
              },
              {
                assistantTranscriptOwned: true,
                assistantTranscriptIdempotencyKey: idempotencyKey,
              },
            ),
            kind: "final",
            channel: "webchat",
            sessionKey: scope.sessionKey,
            context: { channelId: "webchat", sessionKey: scope.sessionKey },
          },
          runner,
        );
        assert(hooked);
        dispatcher.sendFinalReply(hooked);
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      });

      const assistants = loadTranscriptEventsSync(scope)
        .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(1);
      const display = projectChatDisplayMessage(assistants[0]);
      const displayContent = Array.isArray(display?.content)
        ? display.content.map(asOptionalRecord)
        : [];
      if (nextText) {
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "image"]);
        expect(displayContent[0]?.text).toBe(nextText);
      } else {
        expect(displayContent.map((block) => block?.type)).toEqual(["image"]);
      }
      expect(JSON.stringify(display)).not.toContain("Draft caption");
      expect(JSON.stringify(display)).not.toContain("MEDIA:");
    });
  },
);

it.each([
  { label: "replacement", nextText: "Published caption", expectedText: "Published caption" },
  { label: "redaction to empty", nextText: "", expectedText: "" },
  { label: "whitespace redaction", nextText: "   ", expectedText: "" },
])(
  "honors projected message_sending caption $label alone on keyed WebChat CLI media replies without disclosing draft text",
  async ({ label, nextText, expectedText }) => {
    await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append }, state) => {
      const { buildProjectedInboundMessageSendingBeforeDeliver } =
        await import("../../infra/outbound/deliver-hooks.js");
      const filename = state.statePath("media", "draft-msg-hook.png");
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(
        filename,
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        ),
      );
      const idempotencyKey = `cli-assistant:msg-sending-hook-${label.replaceAll(" ", "-")}`;
      const hookSpy = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(
        createHookRunnerWithRegistry([
          {
            hookName: "message_sending",
            handler: () => ({ content: nextText }),
          },
        ]).runner,
      );
      try {
        const beforeDeliver = buildProjectedInboundMessageSendingBeforeDeliver({
          Surface: "webchat",
          Provider: "webchat",
          SessionKey: scope.sessionKey,
          From: "webchat:user",
          To: "webchat:user",
          Body: "Send the drafted media reply.",
        });
        await dispatch.runAgentMediaTranscript(admission, async () => {
          dispatch.captureAgentTranscriptStart();
          const capturePrompt = userTurnRecorder.captureModelPromptProjection;
          assert(capturePrompt, "Expected the real user-turn prompt projection owner");
          await capturePrompt("Send the drafted media reply.", () => {});
          const dispatcher = createReplyDispatcher({
            ...dispatch.dispatcherOptions,
            beforeDeliver,
          });
          await append("cli-draft-msg-hook", {
            ...answerMessage([textBlock(`Draft caption\n\nMEDIA:${filename}`)]),
            api: "cli",
            provider: "claude-cli",
            idempotencyKey,
          });
          const payload = setReplyPayloadMetadata(
            {
              text: "Draft caption",
              mediaUrl: filename,
              mediaUrls: [filename],
              trustedLocalMedia: true,
            },
            {
              assistantTranscriptOwned: true,
              assistantTranscriptIdempotencyKey: idempotencyKey,
            },
          );
          dispatcher.sendFinalReply(payload);
          dispatcher.markComplete();
          await dispatcher.waitForIdle();
        });
      } finally {
        hookSpy.mockRestore();
      }

      const assistants = loadTranscriptEventsSync(scope)
        .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(1);
      const display = projectChatDisplayMessage(assistants[0]);
      const displayContent = Array.isArray(display?.content)
        ? display.content.map(asOptionalRecord)
        : [];
      if (expectedText) {
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "image"]);
        expect(displayContent[0]?.text).toBe(expectedText);
      } else {
        expect(displayContent.map((block) => block?.type)).toEqual(["image"]);
      }
      expect(JSON.stringify(display)).not.toContain("Draft caption");
      expect(JSON.stringify(display)).not.toContain("MEDIA:");
    });
  },
);

it.each([
  {
    label: "shared word prefix",
    savedCaption: "Notebook ready.",
    expected: "Note Notebook ready.\n",
  },
  { label: "already prefixed", savedCaption: "Note Ready.", expected: "Note Ready.\n" },
])(
  "restores full responsePrefix separator without skipping on $label in media reply dispatch",
  async ({ label, savedCaption, expected }) => {
    await withOpenClawTestState({ label: "reply-prefix-boundary" }, async (state) => {
      await state.writeConfig({ messages: { responsePrefix: "Note" } });
      const { dispatch, scope, userTurnRecorder, append } = await createReplyTranscriptFixture(
        `agent:main:prefix-boundary-${label.replaceAll(" ", "-")}`,
        true,
      );
      const filename = state.statePath("media", "prefix-boundary.md");
      await mkdir(path.dirname(filename), { recursive: true });
      await writeFile(filename, "# Prefix boundary proof\n");
      const idempotencyKey = `cli-assistant:prefix-boundary-${label.replaceAll(" ", "-")}`;

      await dispatch.runAgentMediaTranscript(admission, async () => {
        dispatch.captureAgentTranscriptStart();
        const capturePrompt = userTurnRecorder.captureModelPromptProjection;
        assert(capturePrompt, "Expected the real user-turn prompt projection owner");
        await capturePrompt("Attach the note.", () => {});
        const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
        await append("cli-prefix-boundary", {
          ...answerMessage([textBlock(`${savedCaption}\n\nMEDIA:${filename}`)]),
          api: "cli",
          provider: "claude-cli",
          idempotencyKey,
        });
        dispatcher.sendFinalReply(
          setReplyPayloadMetadata(
            {
              text: "Caption.",
              mediaUrl: filename,
              mediaUrls: [filename],
              trustedLocalMedia: true,
            },
            {
              assistantTranscriptOwned: true,
              assistantTranscriptIdempotencyKey: idempotencyKey,
            },
          ),
        );
        dispatcher.markComplete();
        await dispatcher.waitForIdle();
      });

      const assistants = loadTranscriptEventsSync(scope)
        .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
        .filter((message) => message?.role === "assistant");
      expect(assistants).toHaveLength(1);
      const display = projectChatDisplayMessage(assistants[0]);
      const displayContent = Array.isArray(display?.content)
        ? display.content.map(asOptionalRecord)
        : [];
      expect(displayContent.map((block) => block?.type)).toEqual(["text", "attachment"]);
      expect(displayContent[0]?.text).toBe(expected);
      expect(JSON.stringify(display)).not.toContain("MEDIA:");
    });
  },
);

it.each([
  {
    label: "omits empty text on media-only reply",
    savedText: (file: string) => `MEDIA:${file}\n\nFOOTER LINE`,
    initialText: "" as string | undefined,
    omitText: true,
    nextText: undefined as string | undefined,
    expectedTypes: ["image", "text"],
    expectedText: "FOOTER LINE",
  },
  {
    label: "sets empty text on undefined media-only reply",
    savedText: (file: string) => `MEDIA:${file}\n\nFOOTER LINE`,
    initialText: undefined as string | undefined,
    omitText: false,
    nextText: "" as string | undefined,
    expectedTypes: ["image", "text"],
    expectedText: "FOOTER LINE",
  },
  {
    label: "explicitly clears nonempty caption by omitting text",
    savedText: (file: string) => `Caption.\n\nMEDIA:${file}`,
    initialText: "Caption." as string | undefined,
    omitText: true,
    nextText: undefined as string | undefined,
    expectedTypes: ["image"],
    expectedText: undefined as string | undefined,
  },
  {
    label: "overrides blank media-only caption with nonempty text",
    savedText: (file: string) => `MEDIA:${file}\n\nFOOTER LINE`,
    initialText: "" as string | undefined,
    omitText: false,
    nextText: "Override caption" as string | undefined,
    expectedTypes: ["text", "image"],
    expectedText: "Override caption",
  },
])(
  "handles reply_payload_sending when hook $label on committed media replies",
  async ({ savedText, initialText, omitText, nextText, expectedTypes, expectedText }) => {
    await withReplyTranscript(
      async ({ dispatch, scope, userTurnRecorder, append, runId }, state) => {
        const { runReplyPayloadSendingHook } =
          await import("../../auto-reply/reply/reply-payload-sending-hook.js");
        const filename = state.statePath("media", "blank-caption.png");
        await mkdir(path.dirname(filename), { recursive: true });
        await writeFile(
          filename,
          Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
            "base64",
          ),
        );
        const { runner } = createHookRunnerWithRegistry([
          {
            hookName: "reply_payload_sending",
            handler: (event: unknown) => {
              const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
              if (!payload) {
                return undefined;
              }
              if (omitText) {
                const { text: _omitted, ...rest } = payload;
                return { payload: rest };
              }
              return { payload: { ...payload, text: nextText } };
            },
          },
        ]);

        await dispatch.runAgentMediaTranscript(admission, async () => {
          dispatch.captureAgentTranscriptStart();
          const capturePrompt = userTurnRecorder.captureModelPromptProjection;
          assert(capturePrompt, "Expected the real user-turn prompt projection owner");
          await capturePrompt("Attach the image.", () => {});
          const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
          await append("embedded-blank-media", {
            ...attachSessionTranscriptRunId(answerMessage([textBlock(savedText(filename))]), runId),
          });
          const hooked = await runReplyPayloadSendingHook(
            {
              payload: setReplyPayloadMetadata(
                {
                  ...(initialText !== undefined ? { text: initialText } : {}),
                  mediaUrl: filename,
                  mediaUrls: [filename],
                  trustedLocalMedia: true,
                },
                {
                  assistantTranscriptSource: {
                    committedMessageId: "embedded-blank-media",
                  },
                },
              ),
              kind: "final",
              channel: "webchat",
              sessionKey: scope.sessionKey,
              context: { channelId: "webchat", sessionKey: scope.sessionKey },
            },
            runner,
          );
          assert(hooked);
          dispatcher.sendFinalReply(hooked);
          dispatcher.markComplete();
          await dispatcher.waitForIdle();
        });

        const assistants = loadTranscriptEventsSync(scope)
          .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
          .filter((message) => message?.role === "assistant");
        expect(assistants).toHaveLength(1);
        const display = projectChatDisplayMessage(assistants[0]);
        const displayContent = Array.isArray(display?.content)
          ? display.content.map(asOptionalRecord)
          : [];
        expect(displayContent.map((block) => block?.type)).toEqual(expectedTypes);
        if (expectedText) {
          const textBlockEntry = displayContent.find((block) => block?.type === "text");
          expect(textBlockEntry?.text).toBe(expectedText);
        } else {
          expect(JSON.stringify(display)).not.toContain("Caption.");
        }
        expect(JSON.stringify(display)).not.toContain("MEDIA:");
      },
    );
  },
);

it("keeps two headed inline images under their own headings when reply_payload_sending appends a footer", async () => {
  await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append, runId }, state) => {
    const { runReplyPayloadSendingHook } =
      await import("../../auto-reply/reply/reply-payload-sending-hook.js");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    );
    const bluePath = state.statePath("media", "blue.png");
    const orangePath = state.statePath("media", "orange.png");
    await mkdir(path.dirname(bluePath), { recursive: true });
    await writeFile(bluePath, pngBytes);
    await writeFile(orangePath, pngBytes);
    const { runner } = createHookRunnerWithRegistry([
      {
        hookName: "reply_payload_sending",
        handler: (event: unknown) => {
          const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
          return typeof payload?.text === "string"
            ? { payload: { ...payload, text: `${payload.text}\n\nHOOK FOOTER` } }
            : undefined;
        },
      },
    ]);

    await dispatch.runAgentMediaTranscript(admission, async () => {
      dispatch.captureAgentTranscriptStart();
      const capturePrompt = userTurnRecorder.captureModelPromptProjection;
      assert(capturePrompt, "Expected the real user-turn prompt projection owner");
      await capturePrompt("Show both cards.", () => {});
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      await append("embedded-two-cards", {
        ...attachSessionTranscriptRunId(
          answerMessage([
            textBlock(
              `Blue image card\n\nMEDIA:${bluePath}\n\nOrange image card\n\nMEDIA:${orangePath}`,
            ),
          ]),
          runId,
        ),
      });
      const hooked = await runReplyPayloadSendingHook(
        {
          payload: setReplyPayloadMetadata(
            {
              text: "Blue image card\n\nOrange image card",
              mediaUrls: [bluePath, orangePath],
              trustedLocalMedia: true,
            },
            {
              assistantTranscriptSource: {
                committedMessageId: "embedded-two-cards",
              },
            },
          ),
          kind: "final",
          channel: "webchat",
          sessionKey: scope.sessionKey,
          context: { channelId: "webchat", sessionKey: scope.sessionKey },
        },
        runner,
      );
      assert(hooked);
      dispatcher.sendFinalReply(hooked);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    });

    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message) => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    const display = projectChatDisplayMessage(assistants[0]);
    const displayContent = Array.isArray(display?.content)
      ? display.content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual([
      "text",
      "image",
      "text",
      "image",
      "text",
    ]);
    expect(String(displayContent[0]?.text ?? "").trim()).toBe("Blue image card");
    expect(displayContent[1]?.alt).toBe("blue.png");
    expect(String(displayContent[2]?.text ?? "").trim()).toBe("Orange image card");
    expect(displayContent[3]?.alt).toBe("orange.png");
    expect(displayContent[4]?.text).toBe("HOOK FOOTER");
    expect(JSON.stringify(display)).not.toContain("MEDIA:");
  });
});

it("keeps single-newline outbound footer after second image when heading shrinks from two lines to one across sequential outbound hooks", async () => {
  await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append, runId }, state) => {
    const { runReplyPayloadSendingHook } =
      await import("../../auto-reply/reply/reply-payload-sending-hook.js");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    );
    const bluePath = state.statePath("media", "blue-shrink.png");
    const orangePath = state.statePath("media", "orange-shrink.png");
    await mkdir(path.dirname(bluePath), { recursive: true });
    await writeFile(bluePath, pngBytes);
    await writeFile(orangePath, pngBytes);
    const { runner } = createHookRunnerWithRegistry([
      {
        hookName: "reply_payload_sending",
        handler: (event: unknown) => {
          const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
          return typeof payload?.text === "string"
            ? {
                payload: {
                  ...payload,
                  text: payload.text.replace("Orange image card\nRoute map", "Amber image card"),
                },
              }
            : undefined;
        },
      },
      {
        hookName: "reply_payload_sending",
        handler: (event: unknown) => {
          const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
          return typeof payload?.text === "string"
            ? { payload: { ...payload, text: `${payload.text}\nHOOK FOOTER` } }
            : undefined;
        },
      },
    ]);

    await dispatch.runAgentMediaTranscript(admission, async () => {
      dispatch.captureAgentTranscriptStart();
      const capturePrompt = userTurnRecorder.captureModelPromptProjection;
      assert(capturePrompt, "Expected the real user-turn prompt projection owner");
      await capturePrompt("Show both cards.", () => {});
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      await append("embedded-two-cards-shrink", {
        ...attachSessionTranscriptRunId(
          answerMessage([
            textBlock(
              `Blue image card\n\nMEDIA:${bluePath}\n\nOrange image card\nRoute map\n\nMEDIA:${orangePath}`,
            ),
          ]),
          runId,
        ),
      });
      const hooked = await runReplyPayloadSendingHook(
        {
          payload: setReplyPayloadMetadata(
            {
              text: "Blue image card\n\nOrange image card\nRoute map",
              mediaUrls: [bluePath, orangePath],
              trustedLocalMedia: true,
            },
            {
              assistantTranscriptSource: {
                committedMessageId: "embedded-two-cards-shrink",
              },
            },
          ),
          kind: "final",
          channel: "webchat",
          sessionKey: scope.sessionKey,
          context: { channelId: "webchat", sessionKey: scope.sessionKey },
        },
        runner,
      );
      assert(hooked);
      dispatcher.sendFinalReply(hooked);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    });

    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message) => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    const display = projectChatDisplayMessage(assistants[0]);
    const displayContent = Array.isArray(display?.content)
      ? display.content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual([
      "text",
      "image",
      "text",
      "image",
      "text",
    ]);
    expect(displayContent[0]?.text).toBe("Blue image card");
    expect(displayContent[1]?.alt).toBe("blue-shrink.png");
    expect(displayContent[2]?.text).toBe("Amber image card");
    expect(displayContent[3]?.alt).toBe("orange-shrink.png");
    expect(displayContent[4]?.text).toBe("HOOK FOOTER");
    expect(JSON.stringify(display)).not.toContain("Orange image card");
    expect(JSON.stringify(display)).not.toContain("Route map");
  });
});

it.each([
  {
    label: "write-hook footer inside saved text block plus outbound note",
    savedBlocks: (imagePath: string) => [
      textBlock(`Caption.\n\nMEDIA:${imagePath}\n\nFOOTER LINE`),
    ],
    outboundNote: "OUTBOUND NOTE",
    expectedTexts: ["Caption.", "FOOTER LINE", "OUTBOUND NOTE"],
  },
  {
    label: "separate write-hook OK block preserved when outbound note is BOOK READY",
    savedBlocks: (imagePath: string) => [
      textBlock(`Caption.\n\nMEDIA:${imagePath}`),
      textBlock("OK"),
    ],
    outboundNote: "BOOK READY",
    expectedTexts: ["Caption.", "OK", "BOOK READY"],
  },
])(
  "preserves saved write-hook text alongside additive outbound note ($label)",
  async ({ savedBlocks, outboundNote, expectedTexts }) => {
    await withReplyTranscript(
      async ({ dispatch, scope, userTurnRecorder, append, runId }, state) => {
        const { runReplyPayloadSendingHook } =
          await import("../../auto-reply/reply/reply-payload-sending-hook.js");
        const pngBytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        );
        const imagePath = state.statePath("media", "additive.png");
        await mkdir(path.dirname(imagePath), { recursive: true });
        await writeFile(imagePath, pngBytes);
        const { runner } = createHookRunnerWithRegistry([
          {
            hookName: "reply_payload_sending",
            handler: (event: unknown) => {
              const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
              return typeof payload?.text === "string"
                ? { payload: { ...payload, text: `${payload.text}\n\n${outboundNote}` } }
                : undefined;
            },
          },
        ]);

        await dispatch.runAgentMediaTranscript(admission, async () => {
          dispatch.captureAgentTranscriptStart();
          const capturePrompt = userTurnRecorder.captureModelPromptProjection;
          assert(capturePrompt, "Expected the real user-turn prompt projection owner");
          await capturePrompt("Show additive image.", () => {});
          const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
          await append("embedded-additive", {
            ...attachSessionTranscriptRunId(answerMessage(savedBlocks(imagePath)), runId),
          });
          const hooked = await runReplyPayloadSendingHook(
            {
              payload: setReplyPayloadMetadata(
                {
                  text: "Caption.",
                  mediaUrls: [imagePath],
                  trustedLocalMedia: true,
                },
                {
                  assistantTranscriptSource: {
                    committedMessageId: "embedded-additive",
                  },
                },
              ),
              kind: "final",
              channel: "webchat",
              sessionKey: scope.sessionKey,
              context: { channelId: "webchat", sessionKey: scope.sessionKey },
            },
            runner,
          );
          assert(hooked);
          dispatcher.sendFinalReply(hooked);
          dispatcher.markComplete();
          await dispatcher.waitForIdle();
        });

        const assistants = loadTranscriptEventsSync(scope)
          .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
          .filter((message) => message?.role === "assistant");
        expect(assistants).toHaveLength(1);
        const display = projectChatDisplayMessage(assistants[0]);
        const displayContent = Array.isArray(display?.content)
          ? display.content.map(asOptionalRecord)
          : [];
        expect(displayContent.map((block) => block?.type)).toEqual([
          "text",
          "image",
          "text",
          "text",
        ]);
        expect(
          displayContent
            .filter((block) => block?.type === "text")
            .map((block) => String(block?.text ?? "").trim()),
        ).toEqual(expectedTexts);
        expect(JSON.stringify(display)).not.toContain("MEDIA:");
      },
    );
  },
);

it.each(["keyed", "committed"] as const)(
  "preserves saved write-hook FOOTER LINE when reply_payload_sending appends punctuation on %s media replies",
  async (settlementMode) => {
    await withReplyTranscript(
      async ({ dispatch, scope, userTurnRecorder, append, runId }, state) => {
        const { runReplyPayloadSendingHook } =
          await import("../../auto-reply/reply/reply-payload-sending-hook.js");
        const pngBytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
          "base64",
        );
        const imagePath = state.statePath("media", `punct-${settlementMode}.png`);
        await mkdir(path.dirname(imagePath), { recursive: true });
        await writeFile(imagePath, pngBytes);
        const { runner } = createHookRunnerWithRegistry([
          {
            hookName: "reply_payload_sending",
            handler: (event: unknown) => {
              const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
              return typeof payload?.text === "string"
                ? { payload: { ...payload, text: `${payload.text}!` } }
                : undefined;
            },
          },
        ]);

        await dispatch.runAgentMediaTranscript(admission, async () => {
          dispatch.captureAgentTranscriptStart();
          const capturePrompt = userTurnRecorder.captureModelPromptProjection;
          assert(capturePrompt, "Expected the real user-turn prompt projection owner");
          await capturePrompt("Show draft image.", () => {});
          const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
          const messageId = `msg-punct-${settlementMode}`;
          const idempotencyKey = `key-punct-${settlementMode}`;
          await append(messageId, {
            ...attachSessionTranscriptRunId(
              answerMessage([textBlock(`Draft\n\nMEDIA:${imagePath}\n\nFOOTER LINE`)]),
              runId,
            ),
            ...(settlementMode === "keyed" ? { idempotencyKey } : {}),
          });
          const hooked = await runReplyPayloadSendingHook(
            {
              payload: setReplyPayloadMetadata(
                {
                  text: "Draft",
                  mediaUrls: [imagePath],
                  trustedLocalMedia: true,
                },
                settlementMode === "keyed"
                  ? {
                      assistantTranscriptOwned: true,
                      assistantTranscriptIdempotencyKey: idempotencyKey,
                    }
                  : {
                      assistantTranscriptSource: {
                        committedMessageId: messageId,
                      },
                    },
              ),
              kind: "final",
              channel: "webchat",
              sessionKey: scope.sessionKey,
              context: { channelId: "webchat", sessionKey: scope.sessionKey },
            },
            runner,
          );
          assert(hooked);
          dispatcher.sendFinalReply(hooked);
          dispatcher.markComplete();
          await dispatcher.waitForIdle();
        });

        const assistants = loadTranscriptEventsSync(scope)
          .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
          .filter((message) => message?.role === "assistant");
        expect(assistants).toHaveLength(1);
        const display = projectChatDisplayMessage(assistants[0]);
        const displayContent = Array.isArray(display?.content)
          ? display.content.map(asOptionalRecord)
          : [];
        expect(displayContent.map((block) => block?.type)).toEqual(["text", "image", "text"]);
        expect(String(displayContent[0]?.text ?? "").trim()).toBe("Draft!");
        expect(displayContent[1]?.alt).toBe(`punct-${settlementMode}.png`);
        expect(String(displayContent[2]?.text ?? "").trim()).toBe("FOOTER LINE");
        expect(JSON.stringify(display)).not.toContain("MEDIA:");
      },
    );
  },
);

it("keeps an edited post-image paragraph below the second image when a later reply_payload_sending hook appends a footer", async () => {
  await withReplyTranscript(async ({ dispatch, scope, userTurnRecorder, append, runId }, state) => {
    const { runReplyPayloadSendingHook } =
      await import("../../auto-reply/reply/reply-payload-sending-hook.js");
    const pngBytes = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
      "base64",
    );
    const bluePath = state.statePath("media", "blue-para.png");
    const orangePath = state.statePath("media", "orange-para.png");
    await mkdir(path.dirname(bluePath), { recursive: true });
    await writeFile(bluePath, pngBytes);
    await writeFile(orangePath, pngBytes);
    const { runner } = createHookRunnerWithRegistry([
      {
        hookName: "reply_payload_sending",
        handler: (event: unknown) => {
          const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
          return typeof payload?.text === "string"
            ? {
                payload: {
                  ...payload,
                  text: payload.text
                    .replace("Orange image card", "Amber image card")
                    .replace("Original closing paragraph.", "Updated closing paragraph."),
                },
              }
            : undefined;
        },
      },
      {
        hookName: "reply_payload_sending",
        handler: (event: unknown) => {
          const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
          return typeof payload?.text === "string"
            ? { payload: { ...payload, text: `${payload.text}\n\nHOOK FOOTER` } }
            : undefined;
        },
      },
    ]);

    await dispatch.runAgentMediaTranscript(admission, async () => {
      dispatch.captureAgentTranscriptStart();
      const capturePrompt = userTurnRecorder.captureModelPromptProjection;
      assert(capturePrompt, "Expected the real user-turn prompt projection owner");
      await capturePrompt("Show cards with closing paragraph.", () => {});
      const dispatcher = createReplyDispatcher(dispatch.dispatcherOptions);
      await append("embedded-two-cards-para", {
        ...attachSessionTranscriptRunId(
          answerMessage([
            textBlock(
              `Blue image card\n\nMEDIA:${bluePath}\n\nOrange image card\n\nMEDIA:${orangePath}\n\nOriginal closing paragraph.`,
            ),
          ]),
          runId,
        ),
      });
      const hooked = await runReplyPayloadSendingHook(
        {
          payload: setReplyPayloadMetadata(
            {
              text: "Blue image card\n\nOrange image card\n\nOriginal closing paragraph.",
              mediaUrls: [bluePath, orangePath],
              trustedLocalMedia: true,
            },
            {
              assistantTranscriptSource: {
                committedMessageId: "embedded-two-cards-para",
              },
            },
          ),
          kind: "final",
          channel: "webchat",
          sessionKey: scope.sessionKey,
          context: { channelId: "webchat", sessionKey: scope.sessionKey },
        },
        runner,
      );
      assert(hooked);
      dispatcher.sendFinalReply(hooked);
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    });

    const assistants = loadTranscriptEventsSync(scope)
      .map((event) => asOptionalRecord(asOptionalRecord(event)?.message))
      .filter((message) => message?.role === "assistant");
    expect(assistants).toHaveLength(1);
    const display = projectChatDisplayMessage(assistants[0]);
    const displayContent = Array.isArray(display?.content)
      ? display.content.map(asOptionalRecord)
      : [];
    expect(displayContent.map((block) => block?.type)).toEqual([
      "text",
      "image",
      "text",
      "image",
      "text",
    ]);
    expect(displayContent[0]?.text).toBe("Blue image card");
    expect(displayContent[1]?.alt).toBe("blue-para.png");
    expect(displayContent[2]?.text).toBe("Amber image card");
    expect(displayContent[3]?.alt).toBe("orange-para.png");
    expect(displayContent[4]?.text).toBe("Updated closing paragraph.\n\nHOOK FOOTER");
    expect(JSON.stringify(display)).not.toContain("Orange image card");
    expect(JSON.stringify(display)).not.toContain("Original closing paragraph.");
  });
});
