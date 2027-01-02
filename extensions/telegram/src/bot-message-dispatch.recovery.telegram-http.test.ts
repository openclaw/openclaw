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
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import {
  buildReplyPayloads,
  createReplyToModeFilterForChannel,
  setReplyPayloadMetadata,
} from "openclaw/plugin-sdk/reply-payload-testing";
import { patchSessionEntry } from "openclaw/plugin-sdk/session-store-runtime";
import { readVisibleSessionTranscriptMessageEntries } from "openclaw/plugin-sdk/session-transcript-runtime";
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

  const warning = "File is larger than the 8MB limit.";

  it("reports a rejected block instead of the file warning without retrying the turn", async () => {
    const { context, dispatch } = await transcriptCase("rejected-block");
    context.mediaDownloadNotice = { text: warning, replyToId: String(context.msg.message_id) };
    http.respondToCall = ({ fields }) =>
      fields.text === "Early reply"
        ? { error_code: 400, description: "Bad Request: reply rejected" }
        : undefined;
    await dispatch(async () => undefined, {
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ text: "Early reply" });
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(sentTexts()).toEqual(["No response generated. Please try again."]);
  });

  it.each(["rejected block", "dispatch exception"])(
    "warns once after adoption instead of retrying a %s",
    async (failure) => {
      const { context, dispatch } = await transcriptCase("adopted-failure");
      context.mediaDownloadNotice = { text: warning, replyToId: String(context.msg.message_id) };
      http.respondToCall = ({ fields }) =>
        fields.text === "Early reply"
          ? { error_code: 400, description: "Bad Request: reply rejected" }
          : undefined;
      await dispatch(async () => undefined, {
        allowErrors: true,
        suppressFailureFallback: true,
        turnAdoptionLifecycle: { onAdopted: async () => {} },
        producer: async ({ dispatcher, replyOptions }) => {
          await replyOptions?.turnAdoptionLifecycle?.onAdopted();
          if (failure === "dispatch exception") {
            throw new Error("dispatch failed after adoption");
          }
          dispatcher.sendBlockReply({ text: "Early reply" });
          return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
        },
      });
      expect(sentTexts()).toEqual([warning]);
    },
  );

  it("warns once when an adopted spooled reply is skipped as empty", async () => {
    const { context, dispatch } = await transcriptCase("adopted-empty");
    context.mediaDownloadNotice = { text: warning, replyToId: String(context.msg.message_id) };
    await dispatch(async () => undefined, {
      suppressFailureFallback: true,
      turnAdoptionLifecycle: { onAdopted: async () => {} },
      producer: async ({ dispatcher, replyOptions }) => {
        await replyOptions?.turnAdoptionLifecycle?.onAdopted();
        const queuedFinal = dispatcher.sendFinalReply({ text: "" });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(sentTexts()).toEqual([warning]);
  });

  it.each(["cancels", "empties"])(
    "keeps the file warning when a plugin %s the answer",
    async (action) => {
      const { context, dispatch } = await transcriptCase("plugin-" + action);
      context.mediaDownloadNotice = { text: warning, replyToId: String(context.msg.message_id) };
      installHook(({ kind, payload }) =>
        kind !== "final"
          ? undefined
          : action === "cancels"
            ? { cancel: true }
            : { payload: { ...payload, text: "" } },
      );
      await dispatch(async () => undefined);
      expect(sentTexts()).toEqual([warning]);
    },
  );

  it.each([undefined, "No answer"])("keeps the file warning out of history (%s)", async (text) => {
    const { context, scope, dispatch } = await transcriptCase("standalone-warning");
    context.mediaDownloadNotice = { text: warning, replyToId: String(context.msg.message_id) };
    await dispatch(async () => undefined, {
      replyToMode: "first",
      producer: async ({ dispatcher }) => {
        const queuedFinal =
          text !== undefined &&
          dispatcher.sendFinalReply({ text, isError: true, isStatusNotice: true });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(sentTexts()).toEqual([text ? warning + "\n\n" + text : warning]);
    const entries = await readVisibleSessionTranscriptMessageEntries(scope);
    expect(entries.map(({ message }) => message.role)).toEqual(["user"]);
  });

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

  const drainQueueLater = async () => {
    http.respondToCall = undefined;
    await vi.advanceTimersByTimeAsync(601_000);
    await drainPendingDeliveries({
      drainKey: "telegram:later-test",
      logLabel: "later test drain",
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
    await drainQueueLater();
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

  const rejectEarlyReply =
    (rejections: number, countUpload: () => number) =>
    (call: { method: string; fields: unknown }) =>
      (call.method === "sendDocument" && countUpload() <= rejections) ||
      JSON.stringify(call.fields).includes("Delivery failed")
        ? { error_code: 400, description: "Bad Request: DOCUMENT_INVALID" }
        : undefined;

  it.each([
    {
      name: "retries the file in the early reply",
      rejections: 1,
      uploads: 2,
      expected: { delivered: 1, failedBeforeSend: 0, failedAfterSend: 0 },
      texts: ["Here is the report.", "Final text."],
    },
    {
      name: "saves an early reply that Telegram rejects completely with the final",
      rejections: 2,
      uploads: 3,
      expected: { failedBeforeSend: 1, failedAfterSend: 0 },
      texts: ["Final text."],
    },
  ])("sends the file once and $name", async ({ rejections, uploads: tries, expected, texts }) => {
    const { workspace, cfg, dispatch } = await transcriptCase("rejected-early-reply");
    const source = path.join(workspace, "report.txt");
    await fs.writeFile(source, "Report\n");
    let documents = 0;
    http.respondToCall = rejectEarlyReply(rejections, () => (documents += 1));
    const reply = { text: "Here is the report.", mediaUrls: [source] };
    let early: unknown;
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ ...reply });
        early = ((await dispatcher.waitForIdle()) || undefined)?.counts.block;
        const queuedFinal = dispatcher.sendFinalReply({ ...reply, text: "Final text." });
        return { queuedFinal, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(early).toMatchObject(expected);
    expect(documents).toBe(tries);
    expect(await uploadTexts()).toEqual(["Report\n"]);
    expect(http.texts().filter(Boolean)).toEqual(texts);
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
    await drainQueueLater();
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
    http.respondToCall = rejectEarlyReply(reject ? 2 : 0, () => (documents += 1));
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

  const rejectedFilesCase = async (
    label: string,
    isRejected: (name: string) => boolean,
    rejectNotice = false,
  ) => {
    const turn = await transcriptCase(label);
    const files = ["A", "B", "C"].map((name) => path.join(turn.workspace, `${name}.txt`));
    for (const file of files) {
      await fs.writeFile(file, `${path.basename(file, ".txt")}\n`);
    }
    let rejected = 0;
    http.respondToCall = (call) => {
      if (
        rejectNotice &&
        call.method === "sendMessage" &&
        JSON.stringify(call.fields).includes("Delivery failed")
      ) {
        return { error_code: 400, description: "Bad Request: CHAT_WRITE_FORBIDDEN" };
      }
      if (
        call.method !== "sendDocument" ||
        !isRejected(resolveTelegramTestUpload(call.fields, "document").name)
      ) {
        return undefined;
      }
      rejected += 1;
      return { error_code: 400, description: "Bad Request: DOCUMENT_INVALID" };
    };
    return {
      ...turn,
      files,
      dispatchFinalAfterFiles: (content: ReplyPayload, richMessages: boolean) =>
        turn.dispatch(async () => undefined, {
          cfg: turn.cfg,
          allowErrors: true,
          telegramCfg: { richMessages },
          producer: async ({ dispatcher }) => {
            dispatcher.sendBlockReply({ text: "Three files.", mediaUrls: files });
            await dispatcher.waitForIdle();
            dispatcher.sendFinalReply({ mediaUrls: files, ...content });
            return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
          },
        }),
      rejectedCount: () => rejected,
      notices: () => http.texts().filter((text) => text.includes("Delivery failed")),
    };
  };

  it.each([
    { name: "retries a rejected file once", reject: ["B"], rejections: 1, uploads: "ACB" },
    { name: "names a file that stays rejected", reject: ["B"], uploads: "AC" },
    { name: "keeps the text when the first file stays rejected", reject: ["A"], uploads: "BC" },
    { name: "keeps the text when every file stays rejected", reject: ["A", "B", "C"], uploads: "" },
  ])("$name in an early message", async ({ reject, rejections = Infinity, uploads: expected }) => {
    let calls = 0;
    const { cfg, dispatch, files, notices, rejectedCount } = await rejectedFilesCase(
      "rejected-files",
      (name) => reject.includes(path.basename(name, ".txt")) && ++calls <= rejections,
    );
    let early: unknown;
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ text: "Three files.", mediaUrls: files });
        early = ((await dispatcher.waitForIdle()) || undefined)?.counts.block;
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(early).toMatchObject({ delivered: 1, failedAfterSend: 0 });
    expect((await uploadTexts()).map((text) => text.trim()).join("")).toBe(expected);
    expect(rejectedCount()).toBe(Math.min(rejections, reject.length * 2));
    expect(http.texts().filter((text) => text.startsWith("Three files."))).toHaveLength(1);
    expect(notices()).toHaveLength(rejections === 1 ? 0 : 1);
    for (const file of rejections === 1 ? [] : reject) {
      expect(notices()[0]).toContain(`${file}.txt: Delivery failed`);
    }
  });

  it.each([
    {
      name: "stops at the first file when Telegram blocks the chat",
      fail: (name: string) =>
        name === "A.txt"
          ? { error_code: 403, description: "Forbidden: bot was blocked" }
          : undefined,
      calls: ["A.txt"],
    },
    {
      name: "stops without a notice when a later file has an unknown outcome",
      fail: (name: string) => {
        if (name === "C.txt") {
          throw new Error("connection dropped");
        }
        return name === "A.txt"
          ? { error_code: 400, description: "Bad Request: DOCUMENT_INVALID" }
          : undefined;
      },
      calls: ["A.txt", "B.txt", "C.txt"],
    },
  ])("$name", async ({ fail, calls: expected }) => {
    const { cfg, dispatch, files, notices } = await rejectedFilesCase("stopped-files", () => false);
    const calls: string[] = [];
    http.respondToCall = (call) => {
      if (call.method !== "sendDocument") {
        return undefined;
      }
      const { name } = resolveTelegramTestUpload(call.fields, "document");
      calls.push(name);
      return fail(name);
    };
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ text: "Three files.", mediaUrls: files });
        await dispatcher.waitForIdle();
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(calls).toEqual(expected);
    expect(notices()).toEqual([]);
  });

  it.each(["block", "tool"] as const)(
    "reports a file rejected in a %s message once when later messages name it again",
    async (kind) => {
      const { cfg, dispatch, files, notices, rejectedCount } = await rejectedFilesCase(
        "reported-file",
        (name) => name === "B.txt",
      );
      await dispatch(async () => undefined, {
        cfg,
        allowErrors: true,
        producer: async ({ dispatcher }) => {
          const first = { text: "Three files.", mediaUrls: files };
          if (kind === "tool") {
            dispatcher.sendToolResult(first);
          } else {
            dispatcher.sendBlockReply(first);
          }
          dispatcher.sendBlockReply({ text: "Again.", mediaUrls: [files[1]!] });
          await dispatcher.waitForIdle();
          dispatcher.sendFinalReply({ text: "Done.", mediaUrls: [files[1]!] });
          return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
        },
      });
      expect(rejectedCount()).toBe(2);
      expect(notices()).toHaveLength(1);
      expect(http.texts()).toEqual(expect.arrayContaining(["Again.", "Done."]));
    },
  );

  it.each([
    { name: "sends the others, the text and one notice when one is rejected", dropped: false },
    { name: "sends nothing again when the connection drops", dropped: true },
  ])("splits the album of a final reply and $name", async ({ dropped }) => {
    const { workspace, cfg, dispatch } = await transcriptCase("final-split-album");
    const names = ["A.png", "B.png", "C.png"];
    const mediaUrls = names.map((name) => path.join(workspace, name));
    const pixel = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a6V8AAAAASUVORK5CYII=",
      "base64",
    );
    await Promise.all(mediaUrls.map((file) => fs.writeFile(file, pixel)));
    const tried: string[] = [];
    http.respondToCall = (call) => {
      if (call.method === "sendMediaGroup") {
        return { error_code: 400, description: "Bad Request: PHOTO_INVALID_DIMENSIONS" };
      }
      if (call.method !== "sendPhoto") {
        return undefined;
      }
      const { name } = resolveTelegramTestUpload(call.fields, "photo");
      tried.push(name);
      if (name !== "B.png") {
        return undefined;
      }
      if (dropped) {
        throw new Error("connection dropped");
      }
      return { error_code: 400, description: "Bad Request: FILE_INVALID" };
    };
    const text = "x".repeat(1100);
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      finalReply: { text, mediaUrls },
    });
    const requests = http.calls.length;
    await drainQueueLater();
    expect(http.calls).toHaveLength(requests);
    expect(http.callsFor("sendMediaGroup")).toHaveLength(1);
    expect(tried).toEqual(dropped ? ["A.png", "B.png"] : ["A.png", "B.png", "C.png", "B.png"]);
    const texts = http.texts();
    expect(texts.filter((item) => item.includes(text))).toHaveLength(dropped ? 0 : 1);
    const notices = texts.filter((item) => item.includes("Delivery failed"));
    expect(notices).toHaveLength(dropped ? 0 : 1);
    expect(notices.join("")).toContain(dropped ? "" : "B.png: Delivery failed");
  });

  const docsUrl = "https://example.com/docs";
  const docsButtons = { type: "buttons" as const, buttons: [{ label: "Open docs", url: docsUrl }] };
  it.each([
    {
      name: "plain",
      richMessages: false,
      content: { text: "Three files.", presentation: { blocks: [docsButtons] } },
    },
    {
      name: "rich, with fallback text",
      richMessages: true,
      content: {
        text: `Three files.\n\n- Open docs: ${docsUrl}`,
        presentationTextMode: "fallback" as const,
        presentation: { blocks: [{ type: "text" as const, text: "Three files." }, docsButtons] },
      },
    },
    {
      name: "interactive text",
      richMessages: false,
      content: {
        interactive: { blocks: [{ type: "text" as const, text: "Three files." }, docsButtons] },
      },
    },
    {
      name: "only buttons",
      richMessages: false,
      lead: "Choose an option.",
      content: { presentation: { blocks: [docsButtons] } },
    },
    {
      name: "only interactive buttons",
      richMessages: false,
      lead: "",
      content: { interactive: { blocks: [docsButtons] } },
    },
  ])(
    "keeps the text and the buttons of a final reply when every file is rejected ($name)",
    async ({ richMessages, content, lead = "Three files." }) => {
      const { cfg, dispatch, files, rejectedCount } = await rejectedFilesCase(
        "final-all-rejected",
        () => true,
      );
      await dispatch(async () => undefined, {
        cfg,
        telegramCfg: { richMessages },
        finalReply: { mediaUrls: files, ...content },
      });
      expect(rejectedCount()).toBe(6);
      expect(await uploadTexts()).toEqual([]);
      const texts = http.texts().filter(Boolean);
      expect(texts).toHaveLength(1);
      expect(texts[0]!.split(/Three files\.|Choose an option\./)).toHaveLength(lead ? 2 : 1);
      expect(texts[0]).toContain(lead);
      expect(texts[0]).not.toContain("Open docs");
      for (const name of ["A", "B", "C"]) {
        expect(texts[0]!.split(`${name}.txt: Delivery failed`)).toHaveLength(2);
      }
      const withButtons = acceptedCalls.filter((call) =>
        JSON.stringify(call.fields.reply_markup ?? null).includes(docsUrl),
      );
      expect(withButtons).toHaveLength(1);
    },
  );

  it.each([
    {
      hookName: "message_sending" as const,
      handler: (event: { metadata?: Record<string, unknown> }) =>
        Array.isArray(event.metadata?.mediaUrls) && event.metadata.mediaUrls.length > 0
          ? { content: "Redacted." }
          : undefined,
      shown: "I couldn't deliver my reply",
    },
    {
      hookName: "reply_payload_sending" as const,
      handler: (event: PluginHookReplyPayloadSendingEvent) => ({
        payload: { ...event.payload, text: "Redacted." },
      }),
      shown: "Redacted.",
    },
  ])(
    "never sends the text a plugin removed with $hookName when every file is rejected",
    async ({ shown, ...hook }) => {
      const { cfg, dispatch, files, rejectedCount } = await rejectedFilesCase(
        "final-hook-redacted",
        () => true,
      );
      installTelegramDispatchHook(hook, "redaction");
      await dispatch(async () => undefined, {
        cfg,
        allowErrors: true,
        finalReply: { text: "Private detail.", mediaUrls: files },
      });
      expect(rejectedCount()).toBe(6);
      const captions = http.callsFor("sendDocument").map((call) => call.fields.caption);
      expect(captions).toContain("Redacted.");
      expect(captions).not.toContain("Private detail.");
      const texts = http.texts().filter(Boolean);
      expect(texts).toEqual([expect.stringContaining(shown)]);
      expect(texts.join("")).not.toContain("Private detail.");
    },
  );

  it("moves the caption of a final reply to the next file when the first is rejected", async () => {
    const { cfg, dispatch, files, notices } = await rejectedFilesCase(
      "final-caption",
      (name) => name === "A.txt",
    );
    await dispatch(async () => undefined, {
      cfg,
      finalReply: { text: "Three files.", mediaUrls: files },
    });
    const uploaded = acceptedCalls.filter((call) => call.method === "sendDocument");
    expect(
      uploaded.map(({ fields }) => [
        resolveTelegramTestUpload(fields, "document").name,
        fields.caption || "",
      ]),
    ).toEqual([
      ["B.txt", "Three files."],
      ["C.txt", ""],
    ]);
    expect(http.texts().filter((text) => text.includes("Three files."))).toHaveLength(1);
    expect(notices()).toHaveLength(1);
  });

  it("sends nothing more after the first file when Telegram doesn't find the chat", async () => {
    const { cfg, dispatch, files, notices } = await rejectedFilesCase(
      "final-chat-not-found",
      () => false,
    );
    http.respondToCall = (call) =>
      call.method === "sendDocument"
        ? { error_code: 400, description: "Bad Request: chat not found" }
        : undefined;
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      finalReply: { text: "Three files.", mediaUrls: files },
    });
    expect(http.callsFor("sendDocument")).toHaveLength(1);
    expect(notices()).toEqual([]);
    expect(http.texts().filter((text) => text.includes("Three files."))).toEqual([]);
  });

  it("sends only the failed file again when its notice didn't arrive", async () => {
    let calls = 0;
    const { cfg, dispatch, files, notices, rejectedCount } = await rejectedFilesCase(
      "failed-notice",
      (name) => name === "B.txt" && ++calls <= 2,
      true,
    );
    const mediaUrls = files.slice(0, 2);
    let early: unknown;
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({ text: "Two files.", mediaUrls });
        early = ((await dispatcher.waitForIdle()) || undefined)?.counts.block;
        dispatcher.sendFinalReply({ text: "Done.", mediaUrls });
        return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(early).toMatchObject({ failedBeforeSend: 0, failedAfterSend: 1 });
    expect(rejectedCount()).toBe(2);
    expect(notices()).toEqual([]);
    expect(await uploadTexts()).toEqual(["A\n", "B\n"]);
    expect(http.texts().filter(Boolean)).toEqual(["Two files.", "Done."]);
  });

  const retryButtons = () => ({
    blocks: [
      { type: "buttons" as const, buttons: [{ label: "Retry", url: "https://example.com/retry" }] },
    ],
  });

  it.each([
    { name: "every file arrived", rejections: 0, tried: "ABC", uploads: "ABC" },
    {
      name: "a rejected file arrived on its second try",
      rejections: 1,
      tried: "ABCB",
      uploads: "ACB",
    },
    { name: "a file stayed rejected", rejections: 99, tried: "ABCB", uploads: "AC" },
  ])(
    "sends the buttons of a final without text and no file again when $name",
    async ({ rejections, tried: expectedTries, uploads: expectedUploads }) => {
      let tried = "";
      let rejected = 0;
      const { dispatchFinalAfterFiles, notices } = await rejectedFilesCase(
        "buttons-after-files",
        (name) => {
          tried += name[0];
          return name === "B.txt" && ++rejected <= rejections;
        },
      );
      await dispatchFinalAfterFiles({ presentation: retryButtons() }, true);
      const withButtons = acceptedCalls.filter((call) =>
        JSON.stringify(call.fields).includes("https://example.com/retry"),
      );
      expect(withButtons).toHaveLength(1);
      expect(JSON.stringify(withButtons[0]!.fields)).toContain("Choose an option.");
      expect(tried).toBe(expectedTries);
      expect((await uploadTexts()).map((text) => text.trim()).join("")).toBe(expectedUploads);
      expect(notices()).toHaveLength(rejections === 99 ? 1 : 0);
    },
  );

  it.each([
    {
      name: "table",
      content: {
        presentation: {
          blocks: [
            {
              type: "table" as const,
              caption: "Servers",
              headers: ["Name", "State"],
              rows: [["alpha", "healthy"]],
            },
          ],
        },
      },
      arrived: "healthy",
    },
    {
      name: "reaction",
      content: { channelData: { telegram: { reaction: { emoji: "👍", replyToId: "77" } } } },
      arrived: "👍",
    },
    {
      name: "interactive text",
      content: { interactive: { blocks: [{ type: "text" as const, text: "Ready" }] } },
      arrived: "Ready",
    },
  ])("sends a final $name without repeating its files", async ({ content, arrived }) => {
    const { dispatchFinalAfterFiles } = await rejectedFilesCase("content-after-files", () => false);
    await dispatchFinalAfterFiles(content, true);
    expect(
      acceptedCalls.filter((call) => JSON.stringify(call.fields).includes(arrived)),
    ).toHaveLength(1);
    expect((await uploadTexts()).map((text) => text.trim()).join("")).toBe("ABC");
  });

  it.each([false, true])(
    "sends a final text with buttons once without its files when richMessages is %s",
    async (richMessages) => {
      const { dispatchFinalAfterFiles } = await rejectedFilesCase("text-after-files", () => false);
      await dispatchFinalAfterFiles(
        { text: "Pick one.", presentation: retryButtons() },
        richMessages,
      );
      const sent = acceptedCalls.map((call) => JSON.stringify(call.fields));
      const withText = sent.filter((fields) => fields.includes("Pick one."));
      expect(withText).toHaveLength(1);
      expect(withText[0]).toContain("https://example.com/retry");
      expect(sent.join("\n")).not.toContain("Choose an option.");
      expect((await uploadTexts()).map((text) => text.trim()).join("")).toBe("ABC");
    },
  );

  it("sends the text once when a blocked voice message comes before a file", async () => {
    const { cfg, dispatch, files, workspace } = await rejectedFilesCase(
      "blocked-voice",
      () => false,
    );
    const voice = path.join(workspace, "note.ogg");
    await fs.writeFile(voice, Buffer.from("OggS\0\x02voice-note"));
    let voiceCalls = 0;
    http.respondToCall = (call) => {
      if (call.method !== "sendVoice") {
        return undefined;
      }
      voiceCalls += 1;
      return { error_code: 400, description: "Bad Request: VOICE_MESSAGES_FORBIDDEN" };
    };
    await dispatch(async () => undefined, {
      cfg,
      allowErrors: true,
      producer: async ({ dispatcher }) => {
        dispatcher.sendBlockReply({
          text: "Spoken text.",
          mediaUrls: [voice, files[0]!],
          audioAsVoice: true,
        });
        await dispatcher.waitForIdle();
        return { queuedFinal: false, counts: dispatcher.getQueuedCounts() };
      },
    });
    expect(voiceCalls).toBe(1);
    expect(await uploadTexts()).toEqual(["OggS\0\x02voice-note", "A\n"]);
    const sent = acceptedCalls.map((call) => JSON.stringify(call.fields)).join("\n");
    expect(sent.split("Spoken text.")).toHaveLength(2);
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
        dispatcher.sendFinalReply(await reply("report---2.txt", { presentation: retryButtons() }));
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
