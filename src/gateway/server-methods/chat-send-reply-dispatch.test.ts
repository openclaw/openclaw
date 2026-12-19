import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { describe, expect, it, vi } from "vitest";
import { createSolidPngBuffer } from "../../../test/helpers/image-fixtures.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createClaudeParser, joinJsonlFrames } from "../../agents/cli-output.test-helpers.js";
import { buildPreparedCliRunContext } from "../../agents/cli-runner.test-helpers.js";
import { resolveCliAssistantRows } from "../../agents/cli-runner/assistant-identity.js";
import { buildCliRunResult } from "../../agents/cli-runner/cli-run-settlement.js";
import {
  collectCliNativeReplies,
  persistCliAssistantTranscript,
} from "../../agents/cli-runner/cli-run-transcript.js";
import { prepareCliRunTerminalReply } from "../../agents/cli-runner/terminal-reply.js";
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
import { buildReplyPayloads } from "../../auto-reply/reply/agent-runner-payloads.js";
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
import { buildInboundReplyPayloadSendingBeforeDeliver } from "../../infra/outbound/deliver-hooks.js";
import { createStructuredOutboundPayloadPlan } from "../../infra/outbound/payloads.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import * as hookRunnerGlobal from "../../plugins/hook-runner-global.js";
import { createHookRunnerWithRegistry } from "../../plugins/hooks.test-fixtures.js";
import {
  attachSessionTranscriptRunId,
  emitSessionTranscriptUpdate,
} from "../../sessions/transcript-events.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { projectChatDisplayMessage, projectChatDisplayMessages } from "../chat-display-projection.js";
import { listManagedImageRecordEntries } from "../managed-image-record-store.js";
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

it("keeps CLI commentary, plural final media, and accepted hook media on their chat.send rows", async () => {
  await withReplyTranscript(async ({ dispatch, scope, runId, userTurnRecorder }, state) => {
    await mkdir(state.workspaceDir, { recursive: true });
    const paths = ["progress.png", "first.png", "second.png"].map((name) =>
      path.join(state.workspaceDir, name),
    );
    const hookMedia = path.join(state.workspaceDir, "hook.png");
    for (const filename of [...paths, hookMedia]) {
      await writeFile(filename, createSolidPngBuffer(1, 1, { r: 24, g: 64, b: 128 }));
    }
    const texts = [
      `Working\nMEDIA:${paths[0]}`,
      `First answer\nMEDIA:${paths[1]}`,
      `Second answer\nMEDIA:${paths[2]}`,
    ];
    let originals: unknown[] = [];
    await dispatch.runAgentMediaTranscript(admission, async () => {
      dispatch.captureAgentTranscriptStart();
      const context = buildPreparedCliRunContext({
        sessionTarget: scope,
        workspaceDir: state.workspaceDir,
        runId,
      });
      Object.assign(context.params, {
        storePath: scope.storePath,
        persistAssistantTranscript: true,
        userTurnTranscriptRecorder: userTurnRecorder,
        prepareAssistantTranscriptMessage: dispatch.prepareAssistantTranscriptMessage,
      });
      const native = collectCliNativeReplies(context.params, context.modelId);
      const parser = createClaudeParser(native.callbacks);
      parser.push(
        joinJsonlFrames(
          {
            type: "assistant",
            session_id: "native",
            uuid: "progress",
            message: {
              id: "work",
              role: "assistant",
              stop_reason: "tool_use",
              content: [
                { type: "text", text: texts[0] },
                { type: "tool_use", id: "read", name: "Read", input: { file_path: "input.txt" } },
              ],
            },
          },
          {
            type: "user",
            message: {
              role: "user",
              content: [{ type: "tool_result", tool_use_id: "read", content: "Read." }],
            },
          },
          ...texts.slice(1).map((text, index) => ({
            type: "assistant",
            session_id: "native",
            uuid: `answer-${index}`,
            message: {
              id: "answers",
              role: "assistant",
              stop_reason: index === 1 ? "end_turn" : null,
              content: [{ type: "text", text }],
            },
          })),
          { type: "result", subtype: "success", result: texts.join("\n\n") },
        ),
      );
      parser.finish();
      const output = parser.getOutput();
      assert(output);
      expect(output.text).toContain(texts[0]);
      const receipt = await persistCliAssistantTranscript({
        runParams: context.params,
        ...resolveCliAssistantRows({
          output,
          cliSessionId: output.sessionId,
          nativeReplies: [...native.replies.values()],
          sourceReplyWasDelivered: false,
        }),
        modelId: context.modelId,
        stopReason: "stop",
      });
      originals = loadTranscriptEventsSync(scope).flatMap((event) => {
        const message = asOptionalRecord(asOptionalRecord(event)?.message);
        return message?.role === "assistant" ? [structuredClone(message.content)] : [];
      });
      const result = buildCliRunResult({
        context,
        output,
        preparedReply: prepareCliRunTerminalReply(context, output),
        assistantTranscriptOwned: receipt.owned,
        assistantTranscriptIdempotencyKey: receipt.idempotencyKey,
        assistantTranscriptSources: receipt.sources,
        usedHistoryPrompt: false,
        userTurnHandled: true,
        sessionBindingDisabled: true,
        preparedContextAgentMeta: {},
      });
      expect(result.payloads?.map(({ text }) => text)).toEqual([output.text]);
      const { replyPayloads } = await buildReplyPayloads({
        payloads: result.payloads ?? [],
        blockStreamingEnabled: false,
        blockReplyPipeline: null,
        replyToMode: "off",
      });
      expect(replyPayloads[0]?.mediaUrls).toEqual(paths);
      const hook = createHookRunnerWithRegistry([
        {
          hookName: "reply_payload_sending",
          handler: (event: unknown) => {
            const payload = asOptionalRecord(asOptionalRecord(event)?.payload);
            assert(payload);
            expect(payload.mediaUrls).toEqual(paths);
            return { payload: { ...payload, mediaUrls: [...paths, hookMedia] } };
          },
        },
      ]).runner;
      using _ = vi.spyOn(hookRunnerGlobal, "getGlobalHookRunner").mockReturnValue(hook);
      const dispatcher = createReplyDispatcher({
        ...dispatch.dispatcherOptions,
        beforeDeliver: buildInboundReplyPayloadSendingBeforeDeliver(
          { Provider: "webchat", Surface: "webchat", SessionKey: scope.sessionKey },
          { runId },
        ),
      });
      for (const payload of replyPayloads) {
        dispatcher.sendFinalReply(payload);
      }
      dispatcher.markComplete();
      await dispatcher.waitForIdle();
    });
    const rows = loadTranscriptEventsSync(scope).flatMap((event) => {
      const row = asOptionalRecord(event);
      const message = asOptionalRecord(row?.message);
      return message?.role === "assistant" ? [{ id: row?.id, message }] : [];
    });
    expect(rows).toHaveLength(3);
    expect(rows.map(({ message }) => message.content)).toEqual(originals);
    expect(
      rows.map(({ message }) =>
        asOptionalRecord(Array.isArray(message.content) ? message.content[0] : undefined)?.text,
      ),
    ).toEqual(texts);
    const records = await listManagedImageRecordEntries({ sessionKey: scope.sessionKey });
    expect(records).toHaveLength(4);
    for (const [index, row] of rows.entries()) {
      const owned = records.filter(({ record }) => record.messageId === row.id);
      const labels = [path.basename(paths[index]!), ...(index === 2 ? ["hook.png"] : [])];
      expect(owned).toHaveLength(labels.length);
      expect(owned.map(({ record }) => record.alt)).toEqual(expect.arrayContaining(labels));
    }
    for (const includeCommentaryFallbacks of [false, true]) {
      const projected = projectChatDisplayMessages(rows.map(({ message }) => message), {
        includeCommentaryFallbacks,
      });
      const images = projected.flatMap((message) =>
        Array.isArray(message.content)
          ? message.content.map(asOptionalRecord).filter((block) => block?.type === "image")
          : [],
      );
      expect(images.map((block) => block?.alt)).toEqual(
        includeCommentaryFallbacks
          ? ["progress.png", "first.png", "second.png", "hook.png"]
          : ["first.png", "second.png", "hook.png"],
      );
    }
  });
});
