import fs from "node:fs/promises";
import path from "node:path";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { collectReplyMediaEntries } from "openclaw/plugin-sdk/channel-outbound";
import type {
  PluginHookReplyPayloadSendingEvent,
  PluginHookReplyPayloadSendingResult,
} from "openclaw/plugin-sdk/core";
import { drainPendingDeliveries } from "openclaw/plugin-sdk/delivery-queue-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { readQueuedDeliveryEntriesForTest } from "openclaw/plugin-sdk/plugin-test-runtime";
import {
  buildReplyPayloads,
  createReplyToModeFilterForChannel,
  setReplyPayloadMetadata,
} from "openclaw/plugin-sdk/reply-payload-testing";
import { patchSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { makeAgentAssistantMessage, makeAgentUserMessage } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it, vi } from "vitest";
import {
  createTelegramDispatchHttpFixture,
  installTelegramDispatchHook,
  telegramReplyId,
} from "./bot-message-dispatch.telegram-http.test-support.js";
import { resolveTelegramTestUpload } from "./send.telegram-http.test-support.js";

const recoveryPrefix = "The complete answer preserves this sufficiently long opening paragraph";
const recoveredAnswer =
  recoveryPrefix + " and continues with all the source-backed details required for this answer.";
const shortened = recoveryPrefix + "...";
const assistant = (text: string, timestamp = Date.now()) =>
  makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp });
const user = (content: string) => makeAgentUserMessage({ content, timestamp: Date.now() });

function installHook(
  handler: (
    event: PluginHookReplyPayloadSendingEvent,
  ) => PluginHookReplyPayloadSendingResult | undefined,
) {
  installTelegramDispatchHook({ hookName: "reply_payload_sending", handler }, "recovery");
}

describe("Telegram transcript-backed answer recovery through HTTP", () => {
  const http = createTelegramDispatchHttpFixture();
  const { visibleMessages, acceptedCalls, dispatchProgressTurn } = http;
  const sends = () => http.acceptedFor("sendMessage");
  const uploads = () =>
    http
      .acceptedFor("sendDocument")
      .map((call) => resolveTelegramTestUpload(call.fields, "document"));
  const replyId = (fields: Record<string, unknown>) => telegramReplyId(fields) ?? null;
  const sentTexts = () => sends().map((call) => call.fields.text);
  const uploadTexts = () => Promise.all(uploads().map((file) => file.text()));

  async function transcriptCase(sessionId: string) {
    const context = http.createContext();
    const scope = {
      agentId: context.route.agentId,
      sessionId,
      sessionKey: context.route.sessionKey,
      storePath: http.state.path("sessions.json"),
    };
    const workspace = http.state.workspaceDir;
    const entry = { sessionId, updatedAt: Date.now() };
    await patchSessionEntry({ ...scope, fallbackEntry: entry, update: () => entry });
    const manager = SessionManager.open(scope, workspace);
    manager.appendMessage(user("Answer with the requested files."));
    const cfg = {
      agents: {
        defaults: { sandbox: { mode: "off" as const } },
        entries: { default: { workspace } },
      },
    };
    const dispatch = (
      emit: Parameters<typeof dispatchProgressTurn>[0],
      options: Partial<NonNullable<Parameters<typeof dispatchProgressTurn>[1]>> = {},
    ) =>
      dispatchProgressTurn(emit, {
        context,
        mode: "off",
        toolProgress: false,
        finalReply: { text: recoveredAnswer },
        ...options,
      });
    return { context, scope, workspace, manager, cfg, dispatch };
  }

  it.each([
    { name: "retries a transcript-correlated final", controls: undefined },
    {
      name: "does not replay Telegram controls",
      controls: {
        telegram: { buttons: [[{ text: "Continue", callback_data: "continue" }]] },
      },
    },
    { name: "does not replay other channel controls", controls: { other: { action: "send" } } },
  ])("$name without rerunning the model", async ({ controls }) => {
    const { manager, dispatch } = await transcriptCase("ambiguous-transcript-final");
    let modelRuns = 0,
      preparations = 0,
      attempts = 0;
    installHook(({ kind, payload }) => {
      if (kind !== "final") {
        return undefined;
      }
      preparations += 1;
      const channelData = payload.channelData;
      const telegram = channelData?.telegram;
      if (controls) {
        return {
          payload: {
            ...payload,
            channelData: {
              ...channelData,
              ...controls,
              telegram: { ...(isRecord(telegram) ? telegram : {}), ...controls.telegram },
            },
          },
        };
      }
      expect(telegram).toEqual({
        promptContextSource: {
          transcriptMessageId: expect.any(String),
          deliverySignature: expect.any(String),
        },
      });
      return undefined;
    });
    http.respondToCall = (call) => {
      if (call.method !== "sendMessage" || call.fields.text !== recoveredAnswer) {
        return;
      }
      attempts += 1;
      if (controls || attempts === 1) {
        throw Object.assign(new Error("socket closed after request"), { code: "ECONNRESET" });
      }
    };
    await dispatch(
      async () => {
        modelRuns += 1;
        manager.appendMessage(assistant(recoveredAnswer));
        manager.flushPendingPersistence();
      },
      { allowErrors: Boolean(controls) },
    );
    expect(modelRuns).toBe(1);
    if (controls) {
      expect(attempts).toBe(1);
      expect(sends().some((call) => call.fields.text === recoveredAnswer)).toBe(false);
    } else {
      expect(preparations).toBe(1);
      expect(http.callsFor("sendMessage").map((call) => call.fields.text)).toEqual([
        recoveredAnswer,
        recoveredAnswer,
      ]);
      expect(sentTexts()).toEqual([recoveredAnswer]);
      expect(http.texts()).toEqual([recoveredAnswer]);
    }
  });

  it("replays the saved final through durable custody after its own HTTP deadline", async () => {
    const { manager, dispatch } = await transcriptCase("deadline-transcript-final");
    const firstArrived = createDeferred<void>();
    const firstRelease = createDeferred<void>();
    void firstRelease.promise.catch(() => undefined);
    const retryArrived = createDeferred<void>();
    const retryRelease = createDeferred<void>();
    const isFinal = (call: { method: string; fields: Record<string, unknown> }) =>
      call.method === "sendMessage" && call.fields.text === recoveredAnswer;
    http.holdNextCall = {
      predicate: isFinal,
      arrived: firstArrived,
      release: firstRelease,
    };
    let modelRuns = 0;
    const delivering = dispatch(async () => {
      modelRuns += 1;
      manager.appendMessage(assistant(recoveredAnswer));
      manager.flushPendingPersistence();
    });
    const settledTooSoon = delivering.then(() => {
      throw new Error("final caller settled before saved-final recovery");
    });
    void settledTooSoon.catch(() => undefined);
    try {
      await Promise.race([firstArrived.promise, settledTooSoon]);
      expect(readQueuedDeliveryEntriesForTest(http.state.stateDir)).toMatchObject([
        { retryAmbiguousFinalText: true, attemptCount: 1 },
      ]);
      http.holdNextCall = {
        predicate: isFinal,
        arrived: retryArrived,
        release: retryRelease,
      };
      await vi.advanceTimersByTimeAsync(60_000);
      await Promise.race([retryArrived.promise, settledTooSoon]);
      firstRelease.reject(new Error("discard the expired response"));
      expect(readQueuedDeliveryEntriesForTest(http.state.stateDir)).toMatchObject([
        {
          retryAmbiguousFinalText: true,
          ambiguousTransportError: true,
          attemptCount: 2,
          maxRetries: 2,
        },
      ]);
      expect(modelRuns).toBe(1);
      expect(http.callsFor("sendMessage").map((call) => call.fields.text)).toEqual([
        recoveredAnswer,
        recoveredAnswer,
      ]);
      retryRelease.resolve();
      await delivering;
      expect(readQueuedDeliveryEntriesForTest(http.state.stateDir)).toEqual([]);
      expect(sentTexts()).toEqual([recoveredAnswer]);
      expect(http.texts()).toEqual([recoveredAnswer]);
    } finally {
      firstRelease.reject(new Error("discard the expired response"));
      retryRelease.resolve();
      await delivering.catch(() => undefined);
    }
  });

  const drainAfterFlood = async () => {
    http.respondToCall = undefined;
    await vi.advanceTimersByTimeAsync(601_000);
    await drainPendingDeliveries({
      drainKey: "telegram:flood-test",
      logLabel: "flood test drain",
      stateDir: http.state.stateDir,
      cfg: { channels: { telegram: { botToken: http.token, apiRoot: http.apiRoot } } },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      selectEntry: () => ({ match: true, bypassBackoff: true }),
    });
  };

  it("keeps a flood-refused final queued for recovery without a resend notice", async () => {
    const { manager, dispatch } = await transcriptCase("flood-refused-final");
    http.respondToCall = (call) =>
      call.method === "sendMessage" && call.fields.text === recoveredAnswer
        ? {
            error_code: 429,
            description: "Too Many Requests: retry after 600",
            parameters: { retry_after: 600 },
          }
        : undefined;
    await dispatch(
      async () => {
        manager.appendMessage(assistant(recoveredAnswer));
        manager.flushPendingPersistence();
      },
      { allowErrors: true },
    );
    const notice = /deliver my reply|went wrong|No answer|No response|Please try again/;
    expect(http.texts().filter((text) => notice.test(text) || text === recoveredAnswer)).toEqual(
      [],
    );
    const [entry] = readQueuedDeliveryEntriesForTest(http.state.stateDir);
    expect(entry).toMatchObject({ attemptCount: 1, lastError: expect.stringContaining("429") });
    expect(entry?.recoveryState).toBeUndefined();
    expect(entry?.platformSendAttemptId).toBeUndefined();
    await drainAfterFlood();
    expect(http.texts().filter((text) => notice.test(text) || text === recoveredAnswer)).toEqual([
      recoveredAnswer,
    ]);
    expect(readQueuedDeliveryEntriesForTest(http.state.stateDir)).toEqual([]);
  });

  it("recovers the latest scoped answer without reopening an accepted first target", async () => {
    const { context, manager, dispatch } = await transcriptCase("latest-queued-answer");
    const first = "The first queued answer remains visible in the conversation.";
    const { replyPayloads } = await buildReplyPayloads({
      payloads: [first, recoveredAnswer].map((text) => ({ text: "[[reply_to_current]]" + text })),
      blockStreamingEnabled: false,
      blockReplyPipeline: null,
      applyReplyToMode: createReplyToModeFilterForChannel("first", "telegram"),
      replyToMode: "first",
      replyToChannel: "telegram",
      currentMessageId: String(context.msg.message_id),
    });
    installHook(({ kind, payload }) =>
      kind === "final" && payload.text === recoveredAnswer
        ? { payload: { ...payload, text: shortened } }
        : undefined,
    );
    await dispatch(
      async () => {
        manager.appendMessage(assistant("[[reply_to_current]]" + first));
        manager.appendMessage(user("Now answer the queued follow-up."));
        manager.appendMessage(assistant("[[reply_to_current]]" + recoveredAnswer));
        manager.flushPendingPersistence();
      },
      { replyToMode: "first", finalReply: replyPayloads },
    );
    expect(sentTexts()).toEqual([first, recoveredAnswer]);
    expect(sends().map((call) => replyId(call.fields))).toEqual([context.msg.message_id, null]);
    expect(http.callsFor("deleteMessage")).toEqual([]);
  });

  it("rejects stale and other-session transcript recovery", async () => {
    const { manager, scope, workspace, dispatch } = await transcriptCase("stale-answer");
    manager.appendMessage(assistant(recoveredAnswer + "\n[[reply_to:42]]", Date.now() - 60_000));
    manager.flushPendingPersistence();
    await dispatch(
      async () => {
        const otherScope = {
          ...scope,
          sessionId: "unrelated-answer",
          sessionKey: scope.sessionKey + ":other",
        };
        const entry = { sessionId: otherScope.sessionId, updatedAt: Date.now() };
        await patchSessionEntry({ ...otherScope, fallbackEntry: entry, update: () => entry });
        const other = SessionManager.open(otherScope, workspace);
        other.appendMessage(user("Different conversation."));
        other.appendMessage(assistant(recoveredAnswer + "\n[[reply_to:99]]"));
        other.flushPendingPersistence();
      },
      { finalReply: { text: shortened } },
    );
    expect(sentTexts()).toEqual([shortened]);
    expect(sends()[0]?.fields.reply_parameters).toBeUndefined();
    expect(sends()[0]?.fields.reply_to_message_id).toBeUndefined();
  });

  it("keeps preceding media scoped while a longer answer preview is active", async () => {
    const { workspace, manager, cfg, dispatch } = await transcriptCase("active-answer-recovery");
    const document = path.join(workspace, "earlier-answer.txt");
    await fs.writeFile(document, "Attachment belonging only to the earlier answer.\n");
    const payload = setReplyPayloadMetadata(
      { text: shortened, mediaUrl: document },
      { precedingInputAnswer: true },
    );
    let previewId: number | undefined;
    await dispatch(
      async (options) => {
        manager.appendMessage(assistant(shortened));
        manager.appendMessage(user("Continue with the complete latest answer."));
        manager.appendMessage(assistant(recoveredAnswer));
        manager.flushPendingPersistence();
        await options?.onPartialReply?.({ text: recoveredAnswer });
        await http.waitForText(recoveredAnswer, "sendMessage");
        previewId = [...visibleMessages.keys()][0];
      },
      { cfg, mode: "partial", finalReply: [payload, { text: recoveredAnswer }] },
    );
    expect(http.texts().filter(Boolean)).toEqual([shortened, recoveredAnswer]);
    expect(visibleMessages.get(previewId!)).toBe(shortened);
    expect(await uploadTexts()).toEqual(["Attachment belonging only to the earlier answer.\n"]);
  });

  it("sends the whole reply once when Telegram rejects the early copy", async () => {
    const { workspace, cfg, dispatch } = await transcriptCase("rejected-early-reply");
    const source = path.join(workspace, "report.txt");
    await fs.writeFile(source, "Report\n");
    let documents = 0;
    http.respondToCall = (call) =>
      call.method === "sendDocument" && ++documents === 1
        ? { error_code: 400, description: "Bad Request: DOCUMENT_INVALID" }
        : undefined;
    const reply = { text: "Here is the report.", mediaUrls: [source] };
    let early: unknown;
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ ...reply });
        early = ((await dispatcher.waitForIdle()) || undefined)?.counts.block;
        const queuedFinal = dispatcher.sendFinalReply({ ...reply });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(early).toMatchObject({ failedBeforeSend: 1, failedAfterSend: 0 });
    expect(documents).toBe(2);
    expect(await uploadTexts()).toEqual(["Report\n"]);
    expect(http.texts().filter(Boolean)).toEqual(["Here is the report."]);
  });

  it("queues the final when a long rate limit rejects its early copy", async () => {
    const { manager, dispatch } = await transcriptCase("flood-refused-early-reply");
    http.respondToCall = (call) =>
      call.method === "sendMessage"
        ? {
            error_code: 429,
            description: "Too Many Requests: retry after 600",
            parameters: { retry_after: 600 },
          }
        : undefined;
    let early: unknown;
    await dispatch(async () => undefined, {
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ text: recoveredAnswer });
        early = ((await dispatcher.waitForIdle()) || undefined)?.counts.block;
        manager.appendMessage(assistant(recoveredAnswer));
        manager.flushPendingPersistence();
        const queuedFinal = dispatcher.sendFinalReply({ text: recoveredAnswer });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(early).toMatchObject({ failedBeforeSend: 1, failedAfterSend: 0 });
    expect(readQueuedDeliveryEntriesForTest(http.state.stateDir)).toHaveLength(1);
    await drainAfterFlood();
    expect(http.texts().filter((text) => text === recoveredAnswer)).toEqual([recoveredAnswer]);
    expect(readQueuedDeliveryEntriesForTest(http.state.stateDir)).toEqual([]);
  });

  it.each([
    {
      name: "its second part is rejected",
      text: `${"First part. ".repeat(330)}\n\n${"Second part. ".repeat(100)}`,
      failAt: 2,
      respond: () => ({ error_code: 403, description: "Forbidden: bot was blocked by the user" }),
    },
    {
      name: "the connection drops",
      text: recoveredAnswer,
      failAt: 1,
      respond: () => {
        throw Object.assign(new Error("socket closed after request"), { code: "ECONNRESET" });
      },
    },
  ])("does not report an early reply as unsent when $name", async ({ text, failAt, respond }) => {
    const { dispatch } = await transcriptCase("possibly-sent-early-reply");
    let attempts = 0;
    http.respondToCall = (call) =>
      call.method === "sendMessage" && ++attempts === failAt ? respond() : undefined;
    let early: unknown;
    await dispatch(async () => undefined, {
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ text });
        early = ((await dispatcher.waitForIdle()) || undefined)?.counts.block;
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(early).toMatchObject({ failedBeforeSend: 0, failedAfterSend: 1 });
  });

  it.each([
    { name: "sends an unchanged file once", final: "draft", expected: ["draft"] },
    {
      name: "adds no notice when the final is only the sent file",
      final: "draft",
      finalText: undefined,
      expected: ["draft"],
    },
    { name: "sends a rewritten file again", final: "revised", expected: ["draft", "revised"] },
    { name: "sends a rejected file again", final: "draft", reject: true, expected: ["draft"] },
    {
      name: "sends a file that a hook replaced in the early reply",
      final: "draft",
      swap: true,
      expected: ["other", "draft"],
    },
  ])("$name when each reply has its own copy", async (testCase) => {
    const { final, reject, swap, expected } = testCase;
    const finalText = "finalText" in testCase ? testCase.finalText : "Final text.";
    const { workspace, cfg, dispatch } = await transcriptCase("separate-media-copies");
    const other = path.join(workspace, "other.txt");
    await fs.writeFile(other, "other");
    const reply = async (text: string | undefined, copy: string, content: string) => {
      const file = path.join(workspace, copy);
      await fs.writeFile(file, content);
      return setReplyPayloadMetadata(
        { text, mediaUrls: [file] },
        { replyMediaSourceUrls: new Map([[file, ["report.txt"]]]) },
      );
    };
    if (swap) {
      installHook(({ kind, payload }) =>
        kind === "block" ? { payload: { ...payload, mediaUrls: [other] } } : undefined,
      );
    }
    let documents = 0;
    http.respondToCall = (call) =>
      reject && call.method === "sendDocument" && ++documents === 1
        ? { error_code: 400, description: "Bad Request: DOCUMENT_INVALID" }
        : undefined;
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply(await reply("Early text.", "report---1.txt", "draft"));
        await dispatcher.waitForIdle();
        dispatcher.sendFinalReply(await reply(finalText, "report---2.txt", final));
        return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(await uploadTexts()).toEqual(expected);
    expect(http.texts().filter(Boolean)).toEqual(
      [reject ? undefined : "Early text.", finalText].filter(Boolean),
    );
  });

  it("keeps the buttons of a final that repeats the sent file without text", async () => {
    const { workspace, cfg, dispatch } = await transcriptCase("separate-media-copy-with-buttons");
    const reply = async (copy: string, payload: Parameters<typeof setReplyPayloadMetadata>[0]) => {
      const file = path.join(workspace, copy);
      await fs.writeFile(file, "draft");
      return setReplyPayloadMetadata(
        { ...payload, mediaUrls: [file] },
        { replyMediaSourceUrls: new Map([[file, ["report.txt"]]]) },
      );
    };
    await dispatch(async () => undefined, {
      cfg,
      telegramCfg: { richMessages: true },
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply(await reply("report---1.txt", { text: "Early text." }));
        await dispatcher.waitForIdle();
        dispatcher.sendFinalReply(
          await reply("report---2.txt", {
            presentation: {
              blocks: [
                {
                  type: "buttons",
                  buttons: [{ label: "Retry", url: "https://example.com/retry" }],
                },
              ],
            },
          }),
        );
        return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(
      acceptedCalls.filter((call) => JSON.stringify(call.fields).includes("Retry")),
    ).toHaveLength(1);
  });

  it("deduplicates only accepted source aliases after a partial block and recovered final", async () => {
    const { context, workspace, manager, cfg, dispatch } =
      await transcriptCase("accepted-media-aliases");
    const sources = ["A", "B", "C"].map((name) => path.join(workspace, `${name}.txt`));
    await Promise.all(
      sources.map((source, index) => fs.writeFile(source, `Document ${["A", "B", "C"][index]}\n`)),
    );
    installHook(({ kind, payload }) => {
      if (kind === "block") {
        if (payload.text === recoveredAnswer) {
          return { cancel: true };
        }
        const media = collectReplyMediaEntries(payload);
        const selected = [media[1]!, media[0]!];
        return {
          payload: {
            ...payload,
            mediaUrl: undefined,
            mediaUrls: selected.map(({ url }) => url),
            attachments: selected.map(({ attachment }) => attachment ?? {}),
          },
        };
      }
      return {
        payload: {
          ...payload,
          text: shortened,
          replyToId: undefined,
          replyToCurrent: undefined,
          replyToTag: undefined,
        },
      };
    });
    let documents = 0;
    http.respondToCall = (call) =>
      call.method === "sendDocument" && ++documents === 2
        ? { error_code: 400, description: "Bad Request: DOCUMENT_INVALID" }
        : undefined;
    await dispatch(
      async (options) => {
        await options?.onBlockReply?.({ text: "Initial documents.", mediaUrls: sources });
        await http.waitForMethod("sendDocument");
        await options?.onBlockReply?.({ text: recoveredAnswer, mediaUrls: sources });
        manager.appendMessage(
          assistant(
            recoveredAnswer +
              sources.map((source) => "\nMEDIA:" + source).join("") +
              "\n[[reply_to_current]]",
          ),
        );
        manager.flushPendingPersistence();
      },
      {
        cfg,
        allowErrors: true,
        finalReply: { text: recoveredAnswer, mediaUrls: sources.slice(0, 2), mediaUrl: sources[2] },
      },
    );
    expect(await uploadTexts()).toEqual(["Document B\n", "Document A\n", "Document C\n"]);
    expect(uploads().map((file) => file.name)).toEqual(["B.txt", "A.txt", "C.txt"]);
    const final = acceptedCalls.filter(
      (call) => (call.fields.caption ?? call.fields.text) === recoveredAnswer,
    );
    expect(final).toHaveLength(1);
    expect(Number(replyId(final[0]!.fields))).toBe(context.msg.message_id);
    expect(http.texts().filter(Boolean)).toEqual(["Initial documents.", recoveredAnswer]);
  });
});
