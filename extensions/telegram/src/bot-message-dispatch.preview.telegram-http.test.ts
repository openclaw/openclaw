import fs from "node:fs/promises";
import path from "node:path";
import { projectAgentToolActivity } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { PluginHookReplyPayloadSendingEvent } from "openclaw/plugin-sdk/core";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { ReplyPayload } from "openclaw/plugin-sdk/reply-payload";
import {
  buildReplyPayloads,
  createBlockReplyDeliveryHandler,
  createTypingController,
  createTypingSignaler,
  setReplyPayloadMetadata,
  type DirectBlockDelivery,
} from "openclaw/plugin-sdk/reply-payload-testing";
import { describe, expect, it, vi } from "vitest";
import {
  createTelegramDispatchHttpFixture,
  installTelegramDispatchHook as installHook,
} from "./bot-message-dispatch.telegram-http.test-support.js";
import { buildTypingThreadParams } from "./bot/helpers.js";
import * as draftStreams from "./draft-stream.js";
import { liveTelegramStopButtons } from "./native-command-callback-data.js";
import { createTelegramSendChatActionHandler } from "./sendchataction-401-backoff.js";

describe("Telegram preview, presentation, and progress delivery through HTTP", () => {
  const http = createTelegramDispatchHttpFixture();
  const {
    calls,
    visibleMessages,
    visibleMarkup,
    acceptedCalls,
    emitToolStart,
    dispatchProgressTurn,
    waitForBotApiCall,
  } = http;
  const sends = () => http.acceptedFor("sendMessage");
  const sentTexts = () => sends().map((call) => call.fields.text);

  type Scenario = NonNullable<Parameters<typeof dispatchProgressTurn>[1]>;
  type Events = Parameters<typeof dispatchProgressTurn>[0];
  type Options = Parameters<Events>[0];
  function runTurn(events: Events, scenario: Partial<Scenario>) {
    return dispatchProgressTurn(events, { mode: "partial", toolProgress: false, ...scenario });
  }
  function assertContains(actual: unknown, ...expected: string[]) {
    for (const text of expected) {
      expect(actual).toContain(text);
    }
  }
  function assertExcludes(actual: unknown, ...unexpected: string[]) {
    for (const text of unexpected) {
      expect(actual).not.toContain(text);
    }
  }
  function produce(producer: NonNullable<Scenario["producer"]>, scenario: Partial<Scenario> = {}) {
    return runTurn(async () => undefined, { ...scenario, producer });
  }
  async function accepts(options: Options, text: string, channelData: ReplyPayload["channelData"]) {
    expect(await options?.onToolResult?.({ text, channelData })).toBe(true);
  }
  function emitPreamble(options: Options, progressText: string) {
    return options?.onItemEvent?.({
      kind: "preamble",
      itemId: "preamble",
      phase: "end",
      progressText,
    });
  }
  function tool(
    options: Parameters<typeof emitToolStart>[0],
    name: string,
    toolCallId: string,
    phase: "start" | "update" = "start",
    args?: Record<string, unknown>,
  ) {
    return emitToolStart(options, { name, toolCallId, phase, ...(args ? { args } : {}) });
  }
  function groupContext(id: number, title: string) {
    const context = http.createContext();
    const chat = { id, type: "supergroup" as const, title };
    context.chatId = id;
    context.isGroup = true;
    context.msg.chat = context.primaryCtx.message.chat = chat;
    context.route.sessionKey = `agent:default:telegram:group:${id}`;
    Object.assign(context.ctxPayload, {
      ChatType: "group",
      From: `telegram:group:${id}`,
      To: `telegram:${id}`,
      SessionKey: context.route.sessionKey,
      WasMentioned: true,
    });
    return context;
  }

  it.each([
    { mode: "progress", refused: false, uncertain: false },
    { mode: "progress", refused: true, uncertain: false },
    { mode: "partial", refused: false, uncertain: false },
    { mode: "partial", refused: true, uncertain: false },
    { mode: "partial", refused: false, uncertain: true },
  ] as const)(
    "delivers completed answers while work continues ($mode, refused=$refused, uncertain=$uncertain)",
    async ({ mode, refused, uncertain }) => {
      const partialRefusal = mode === "partial" && refused;
      const firstPreview = "First answer with enough text for a visible partial preview.";
      const firstText = partialRefusal ? firstPreview + " Completed." : "First answer.";
      const first = setReplyPayloadMetadata({ text: firstText }, { assistantMessageIndex: 0 });
      const finalReply: ReplyPayload[] = [first, { text: "Second answer." }];
      const directBlockDeliveries: DirectBlockDelivery[] = [];
      let attempts = 0;
      let completionEditRefused = false;
      if (refused || uncertain) {
        http.respondToCall = (call) => {
          if (
            partialRefusal &&
            call.method === "editMessageText" &&
            call.fields.text === firstText &&
            attempts === 0
          ) {
            completionEditRefused = true;
            return { error_code: 400, description: "Bad Request: synthetic proof refusal" };
          }
          if (call.method === "sendMessage" && call.fields.text === firstText && ++attempts === 1) {
            return uncertain
              ? "no-message-id"
              : { error_code: 400, description: "Bad Request: synthetic proof refusal" };
          }
          return undefined;
        };
      }
      const typing = createTypingController({ typingIntervalSeconds: 0 });
      try {
        await runTurn(
          async (options) => {
            const handler = createBlockReplyDeliveryHandler({
              onBlockReply: async (payload, context) => options?.onBlockReply?.(payload, context),
              normalizeStreamingText: (payload) => ({ text: payload.text, skip: false }),
              applyReplyToMode: (payload) => payload,
              typingSignals: createTypingSignaler({ typing, mode: "never" }),
              blockStreamingEnabled: false,
              blockReplyPipeline: null,
              directBlockDeliveries,
            });
            if (mode === "progress") {
              await options?.onBlockReply?.({ text: "Still checking." });
            }
            if (refused && mode === "progress") {
              await tool(options, "exec", "initial-tool", "start", {
                command: "printf initial-work",
              });
              await http.waitForContaining("initial-work", "sendMessage");
            }
            if (mode === "partial") {
              await options?.onPartialReply?.(partialRefusal ? { text: firstPreview } : first);
              if (partialRefusal) {
                await http.waitForText(firstPreview, "sendMessage");
              }
            }
            await handler(first, { completed: true });
            expect(http.texts().includes(firstText)).toBe(!refused && !uncertain);
            expect(http.texts()).not.toContain("Still checking.");
            await options?.onAssistantMessageStart?.();
            await tool(options, "exec", "next-tool", "start", { command: "printf continued-work" });
            await http.waitForContaining("continued-work", "sendMessage");
            expect(http.texts().includes(firstText)).toBe(!refused && !uncertain);
            if (mode === "partial") {
              await options?.onPartialReply?.({ text: "Second answer." });
            }
            const { replyPayloads } = await buildReplyPayloads({
              payloads: finalReply,
              blockStreamingEnabled: false,
              blockReplyPipeline: null,
              directBlockDeliveries,
              replyToMode: "off",
            });
            finalReply.splice(0, finalReply.length, ...replyPayloads);
          },
          { mode, toolProgress: true, finalReply, allowErrors: refused || uncertain },
        );
        if (!partialRefusal) {
          expect(sentTexts().filter((text) => text === firstText)).toHaveLength(uncertain ? 0 : 1);
        }
        expect(http.texts()).toEqual(
          uncertain ? ["Second answer."] : [firstText, "Second answer."],
        );
        if (uncertain) {
          expect(directBlockDeliveries[0]?.pending).toBe(true);
          expect(attempts).toBe(1);
        } else if (refused && !partialRefusal) {
          expect(attempts).toBe(2);
        }
        if (partialRefusal) {
          expect(completionEditRefused).toBe(true);
          expect(attempts).toBeGreaterThan(0);
        }
      } finally {
        typing.cleanup();
      }
    },
  );

  it.each(["partial", "progress"] as const)(
    "retracts only answer previews in %s mode",
    async (mode) => {
      const first = "Completed answer A remains visible while the next answer changes.";
      const rejected = "Rejected draft B must disappear before the replacement is produced.";
      const rewrite = "Rewritten answer B is visible as a new preview before final delivery.";
      await produce(
        async ({ dispatcher, replyOptions }) => {
          dispatcher.sendBlockReply(
            setReplyPayloadMetadata(
              { text: first },
              { completedReply: true, assistantMessageIndex: 0 },
            ),
          );
          await dispatcher.waitForIdle();
          await replyOptions?.onAssistantMessageStart?.();
          if (mode === "progress") {
            await tool(replyOptions, "exec", "rewrite-tool", "start", {
              command: "printf rewrite-work",
            });
            await http.waitForContaining("rewrite-work", "sendMessage");
          }
          await replyOptions?.onPartialReply?.({ text: rejected });
          if (mode === "partial") {
            await http.waitForText(rejected, "sendMessage");
          }
          const beforeRetraction = http.texts();
          await replyOptions?.onPartialReply?.({ text: "", replace: true });
          await http.settleDetachedDeletes();
          if (mode === "partial") {
            await http.waitForMethod("deleteMessage");
            expect(http.texts()).toEqual([first]);
          } else {
            expect(http.texts()).toEqual(beforeRetraction);
            expect(http.texts().join("\n")).not.toContain(rejected);
          }
          await replyOptions?.onPartialReply?.({ text: rewrite });
          if (mode === "partial") {
            await http.waitForText(rewrite, "sendMessage");
            expect(http.texts()).toEqual([first, rewrite]);
          }
          dispatcher.sendFinalReply({ text: rewrite });
          return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
        },
        { mode, toolProgress: mode === "progress" },
      );
      expect(http.texts()).toEqual([first, rewrite]);
    },
  );

  it.each([
    ["partial", ""],
    ["block", ""],
    ["progress", ""],
    ["partial", "[bot] "],
    ["block", "[bot] "],
  ] as const)(
    "appends explicit chunks and replaces each final in %s mode with prefix %s",
    async (mode, prefix) => {
      const first = "This answer starts here and has enough text to preview. ";
      const chunk = "The next sentence belongs to the same answer. ";
      const finalText = "The authoritative final replaces the streamed draft.";
      await runTurn(async () => undefined, {
        mode,
        cfg: { messages: { responsePrefix: prefix.trimEnd() } },
        producer: async ({ dispatcher }) => {
          dispatcher.sendBlockReply({ text: first, textMode: "delta" });
          await dispatcher.waitForIdle();
          dispatcher.sendBlockReply({ text: chunk, textMode: "delta" });
          await dispatcher.waitForIdle();
          dispatcher.sendBlockReply({ text: first, textMode: "delta" });
          const streamed = mode === "progress" ? [] : [(prefix + first + chunk + first).trimEnd()];
          expect((await dispatcher.waitForIdle())?.anyVisibleDelivered).toBe(streamed.length > 0);
          expect(http.texts()).toEqual(streamed);
          dispatcher.sendFinalReply({ text: finalText });
          dispatcher.sendFinalReply({ text: "Separate status." });
          return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
        },
      });
      expect(http.texts()).toEqual([prefix + finalText, prefix + "Separate status."]);
      for (const send of sends()) {
        expect(send.fields).not.toHaveProperty("disable_notification");
      }
    },
  );

  it("preserves accumulated ACP answer chunks when a final status notice follows", async () => {
    const first = "First ACP answer chunk with enough text for a preview. ";
    const second = "Second ACP answer chunk completes the answer.";
    await produce(async ({ dispatcher }) => {
      dispatcher.sendBlockReply({ text: first, textMode: "delta" });
      dispatcher.sendBlockReply({ text: second, textMode: "delta" });
      await dispatcher.waitForIdle();
      dispatcher.sendFinalReply({ text: "Session ids resolved.", isStatusNotice: true });
      return { queuedFinal: true, counts: dispatcher.getQueuedCounts() };
    });
    expect(http.texts()).toEqual([first + second, "Session ids resolved."]);
  });

  it("accepts newer reply text while a visible draft edit is in flight", async () => {
    const first = "This answer has enough text to show an initial preview.";
    const second = `${first} Another sentence arrives.`;
    const final = `${second} The answer is complete.`;
    const editArrived = createDeferred<void>();
    const releaseEdit = createDeferred<void>();
    let previewId: number | undefined;
    await runTurn(
      async (options) => {
        const onPartialReply = options?.onPartialReply;
        if (!onPartialReply) {
          throw new Error("Expected a partial reply callback");
        }
        await onPartialReply({ text: first });
        await http.waitForMethod("sendMessage");
        [previewId] = visibleMessages.keys();
        expect(visibleMarkup.get(previewId!)).toMatchObject({
          inline_keyboard: [[{ callback_data: "tgstop" }]],
        });
        http.holdNextCall = {
          predicate: (call) => call.method === "editMessageText",
          arrived: editArrived,
          release: releaseEdit,
        };
        const part = Promise.resolve(onPartialReply({ text: second }));
        let latestSettled = false;
        let latest: Promise<unknown> | undefined;
        try {
          await editArrived.promise;
          latest = Promise.resolve(onPartialReply({ text: final })).then(() => {
            latestSettled = true;
          });
          await vi.waitFor(() => expect(latestSettled).toBe(true));
        } finally {
          releaseEdit.resolve();
          await Promise.allSettled([part, latest]);
        }
      },
      { finalReply: { text: final } },
    );
    expect(sends()).toHaveLength(1);
    expect(http.texts()).toEqual([final]);
    expect([...visibleMessages.keys()]).toEqual([previewId]);
    expect(JSON.stringify(visibleMarkup.get(previewId!) ?? null)).not.toContain('"tgstop"');
  });

  it("ends Stop on a moved message when the run fails before replacing it", async () => {
    let movedMessageId = 0;
    await dispatchProgressTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: "Looking for hotels in Goa with a sea view" });
        await http.waitForText("Looking for hotels in Goa with a sea view", "sendMessage");
        await vi.waitFor(() => expect(liveTelegramStopButtons.size).toBe(1));
        movedMessageId = [...visibleMessages.keys()][0]!;
        await emitToolStart(options, { toolCallId: "search", name: "exec", phase: "start" });
        expect(liveTelegramStopButtons.has(`default:123:${movedMessageId}`)).toBe(true);
        throw new Error("model failed");
      },
      {
        mode: "partial",
        toolProgress: false,
        allowErrors: true,
        suppressFailureFallback: true,
      },
    );
    expect(movedMessageId).toBeGreaterThan(0);
    expect(liveTelegramStopButtons.size).toBe(0);
  });

  it.each(["final", "stop"] as const)(
    "uses a single live partial preview across tools and commentary until %s",
    async (outcome) => {
      const abort = new AbortController();
      const commentary = "I will review the findings before moving on to the next check.";
      const final = "The review is complete. Both checks passed.";
      let previewId = 0;
      const expectSingleLivePreview = (text: string) => {
        expect([...visibleMessages.keys()]).toEqual([previewId]);
        expect(visibleMessages.get(previewId)).toContain(text);
        expect([...visibleMarkup.entries()]).toEqual([
          [previewId, { inline_keyboard: [[{ text: "⏹ Stop", callback_data: "tgstop" }]] }],
        ]);
        expect([...liveTelegramStopButtons]).toEqual([`default:123:${previewId}`]);
      };
      await runTurn(
        async (options) => {
          await tool(options, "exec", "first-tool", "start", { command: "printf first-check" });
          await http.waitForContaining("first-check", "sendMessage");
          previewId = [...visibleMessages.keys()][0]!;
          await vi.waitFor(() => expectSingleLivePreview("first-check"));

          await options?.onAssistantMessageStart?.();
          await options?.onPartialReply?.({ text: commentary });
          await http.waitForText(commentary);
          await vi.waitFor(() => expectSingleLivePreview(commentary));

          await tool(options, "exec", "second-tool", "start", { command: "printf next-check" });
          await http.waitForContaining("next-check");
          await vi.waitFor(() => expectSingleLivePreview("next-check"));
          expect(sends()).toHaveLength(1);

          if (outcome === "stop") {
            abort.abort();
            options?.onAgentRunTerminalOutcome?.("aborted");
            return;
          }
          await options?.onAssistantMessageStart?.();
          await options?.onPartialReply?.({ text: final });
          await http.waitForText(final);
          await vi.waitFor(() => expectSingleLivePreview(final));
        },
        {
          toolProgress: true,
          finalReply: { text: final },
          turnAdoptionLifecycle: { abortSignal: abort.signal, onAdopted: () => undefined },
        },
      );
      expect(sends()).toHaveLength(1);
      expect([...visibleMessages.keys()]).toEqual([previewId]);
      if (outcome === "final") {
        expect(http.texts()).toEqual([final]);
      } else {
        expect(visibleMessages.get(previewId)).toContain("next-check");
        expect(http.texts()).not.toContain(final);
      }
      expect([...visibleMarkup.values()]).not.toContainEqual(
        expect.objectContaining({
          inline_keyboard: [[expect.objectContaining({ callback_data: "tgstop" })]],
        }),
      );
      expect(liveTelegramStopButtons.has(`default:123:${previewId}`)).toBe(false);
    },
  );

  it.each(["progress", "partial"] as const)(
    "retires a stopped unfinished %s preview after a refused edit",
    async (mode) => {
      const createStream = draftStreams.createTelegramDraftStream;
      const streams: ReturnType<typeof createStream>[] = [];
      const capture = vi
        .spyOn(draftStreams, "createTelegramDraftStream")
        .mockImplementation((params) => {
          const stream = createStream(params);
          streams.push(stream);
          return stream;
        });
      const initialText = "An unfinished answer remains visible while more work is still required.";
      const finalText = "The ordinary reply is complete.";
      let previewId: number | undefined;
      let rejected = false;
      http.respondToCall = (call) => {
        if (
          call.method === "editMessageText" &&
          Number(call.fields.message_id) === previewId &&
          !rejected
        ) {
          rejected = true;
          return { error_code: 400, description: "Bad Request: synthetic preview edit refusal" };
        }
        return undefined;
      };
      try {
        await runTurn(
          async (options) => {
            if (mode === "progress") {
              await tool(options, "exec", "first-tool", "start", { command: "printf first-check" });
            } else {
              await options?.onPartialReply?.({ text: initialText });
            }
            await http.waitForContaining(
              mode === "progress" ? "first-check" : initialText,
              "sendMessage",
            );
            previewId = [...visibleMessages.keys()][0];
            if (mode === "progress") {
              await tool(options, "exec", "second-tool", "start", { command: "printf next-check" });
            } else {
              await options?.onPartialReply?.({ text: `${initialText} Another detail is ready.` });
            }
            await vi.waitFor(() => expect(streams.some((stream) => stream.isStopped())).toBe(true));
            expect(rejected).toBe(true);
            expect(visibleMessages.has(previewId!)).toBe(true);
            await options?.onAssistantMessageStart?.();
          },
          { mode, toolProgress: mode === "progress", finalReply: { text: finalText } },
        );
        expect(visibleMessages.has(previewId!)).toBe(false);
        expect(http.texts()).toEqual([finalText]);
      } finally {
        capture.mockRestore();
      }
    },
  );

  it("keeps the same preview after one HTTP 502 edit failure", async () => {
    const initial = "The initial answer is visible while the remaining work completes.";
    const updated = `${initial} More details are ready.`;
    const finalText = `${updated} The answer is complete.`;
    let rejected = false;
    http.respondToCall = (call) => {
      if (call.method === "editMessageText" && !rejected) {
        rejected = true;
        return { error_code: 502, description: "Bad Gateway" };
      }
      return undefined;
    };
    await runTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: initial });
        await http.waitForMethod("sendMessage");
        await options?.onPartialReply?.({ text: updated });
        await http.waitForMethod("editMessageText");
      },
      { finalReply: { text: finalText } },
    );
    expect(rejected).toBe(true);
    expect(sends()).toHaveLength(1);
    expect([...visibleMessages]).toEqual([[1, finalText]]);
  });

  it("delivers hooked progress before final with message_sending in progress mode", async () => {
    const mode = "progress";
    installHook({
      hookName: "message_sending",
      handler: (event: { content: string }) => ({
        content: event.content.replace("fixture-secret", "filtered"),
      }),
    });
    await runTurn(
      async (options, channelOptions) => {
        expect(channelOptions?.disableBlockStreaming).toBe(false);
        await options?.onPartialReply?.({ text: "Unapproved partial fixture-secret" });
        expect(visibleMessages.size).toBe(0);
        await options?.onBlockReply?.({ text: "Checking fixture-secret while work continues." });
        await http.waitForText("Checking filtered while work continues.");
        expect(http.texts()).toEqual(["Checking filtered while work continues."]);
      },
      { mode, finalReply: { text: "Finished fixture-secret." } },
    );
    expect(http.texts()).toEqual(["Checking filtered while work continues.", "Finished filtered."]);
    expect(JSON.stringify(calls)).not.toContain("fixture-secret");
    expect(calls.some((call) => call.method === "editMessageText")).toBe(false);
    const expected = ["Checking filtered while work continues.", "Finished filtered."];
    for (const [label, config] of [
      ["Opted-out", { telegramCfg: { streaming: { mode, block: { enabled: false } } } }],
      ["Global-off", { cfg: { agents: { defaults: { blockStreamingDefault: "off" } } } }],
    ] as const) {
      await runTurn(
        async (_options, channelOptions) => {
          expect(channelOptions?.disableBlockStreaming).toBe(true);
        },
        { mode, ...config, finalReply: { text: `${label} final fixture-secret.` } },
      );
      expected.push(`${label} final filtered.`);
      expect(http.texts()).toEqual(expected);
    }
  });

  it.each([
    { hook: "reply_payload_sending", mode: "partial" },
    { hook: "message_sending", mode: "progress" },
  ] as const)("gates real preview writes with $hook in $mode mode", async ({ hook, mode }) => {
    const modifierEntered = createDeferred<void>();
    const releaseModifier = createDeferred<void>();
    if (hook === "reply_payload_sending") {
      installHook({
        hookName: hook,
        handler: async (event: PluginHookReplyPayloadSendingEvent) => {
          modifierEntered.resolve();
          await releaseModifier.promise;
          return { payload: { ...event.payload, text: "Allowed final" } };
        },
      });
    } else if (hook === "message_sending") {
      installHook({
        hookName: hook,
        handler: async () => {
          modifierEntered.resolve();
          await releaseModifier.promise;
          return { content: "Allowed final" };
        },
      });
    }
    const dispatched = runTurn(
      async (options) => {
        await options?.onPartialReply?.({
          text: "Pre-hook answer containing fixture-secret-answer",
        });
        await tool(options, "exec", "private-tool", "start", {
          command: "echo fixture-secret-command",
        });
        await options?.onReasoningStream?.({
          text: "<think>Independent reasoning containing fixture-secret-reasoning</think>",
        });
      },
      {
        mode,
        toolProgress: true,
        cfg: { agents: { defaults: { reasoningDefault: "stream" } } },
        finalReply: { text: "Pre-hook fixture-secret-final" },
      },
    );
    try {
      await Promise.race([
        modifierEntered.promise,
        dispatched.then(() => {
          throw new Error("dispatch completed without entering the modifying hook");
        }),
      ]);
      expect(calls.filter((call) => call.method !== "sendChatAction")).toEqual([]);
    } finally {
      releaseModifier.resolve();
      await dispatched;
    }
    const writes = JSON.stringify(calls);
    expect(writes).not.toContain("fixture-secret");
    expect(http.texts()).toEqual(["Allowed final"]);
  });

  it("paginates quoted block finals without losing text or replacing the accepted preview", async () => {
    const mode = "block";
    const context = http.createContext();
    const expectedPages = ["A".repeat(600), "B".repeat(600), "C".repeat(600)];
    const finalText = expectedPages.join("");
    let preview: Array<[number, string]> = [];
    await runTurn(
      async (options) => {
        await options?.onPartialReply?.({ text: finalText });
        await http.waitForMethod("sendMessage");
        preview = [...visibleMessages];
      },
      {
        mode,
        context,
        replyToMode: "all",
        cfg: { agents: { defaults: { blockStreamingDefault: "on" } } },
        telegramCfg: {
          streaming: {
            mode,
            preview: { toolProgress: false, chunk: { minChars: 100, maxChars: 600 } },
          },
        },
        finalReply: { text: finalText, replyToCurrent: true },
      },
    );
    const pages = [...visibleMessages];
    expect(sends()[0]?.fields.reply_parameters).toMatchObject({
      message_id: context.msg.message_id,
      quote: "Run the failing command.",
      quote_position: 0,
    });
    for (const call of sends()) {
      if (call.fields.reply_to_message_id !== undefined) {
        expect(call.fields.reply_to_message_id).toBe(context.msg.message_id);
      } else {
        expect(call.fields.reply_parameters).toMatchObject({
          message_id: context.msg.message_id,
        });
      }
    }
    expect(preview).toHaveLength(1);
    expect(pages[0]?.[0]).toBe(preview[0]?.[0]);
    expect(pages.map(([, text]) => text)).toEqual(expectedPages);
  });

  it("keeps sending typing before Telegram expiry beyond the default pipeline cutoff", async () => {
    const acceptedTypingAt: number[] = [];
    http.respondToCall = (call) => {
      if (call.method === "sendChatAction" && call.fields.action === "typing") {
        acceptedTypingAt.push(Date.now());
      }
      return undefined;
    };
    await runTurn(
      async () => {
        await http.waitForMethod("sendChatAction");
        await http.waitForTypingSend();
        await vi.advanceTimersByTimeAsync(0);
        for (let interval = 0; interval < 17; interval += 1) {
          const previousCount = acceptedTypingAt.length;
          await vi.advanceTimersByTimeAsync(4_000);
          await http.waitForTypingSend();
          expect(acceptedTypingAt.length).toBeGreaterThan(previousCount);
          await vi.advanceTimersByTimeAsync(0);
        }
        expect(acceptedTypingAt.at(-1)! - acceptedTypingAt[0]!).toBeGreaterThan(60_000);
        for (let index = 1; index < acceptedTypingAt.length; index += 1) {
          expect(acceptedTypingAt[index]! - acceptedTypingAt[index - 1]!).toBeLessThan(5_000);
        }
        vi.setSystemTime(vi.getRealSystemTime());
      },
      { mode: "off", finalReply: { text: "Long-running work complete." } },
    );
    const settledTypingCount = acceptedTypingAt.length;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(acceptedTypingAt).toHaveLength(settledTypingCount);
  });

  it("keeps forum-topic typing under Telegram expiry across coalescing drift and mid-turn deliveries", async () => {
    vi.setSystemTime(1_000_000);
    const chatId = -100123456;
    const topicId = 77;
    const context = groupContext(chatId, "Forum");
    context.isForum = true;
    context.resolvedThreadId = topicId;
    context.replyThreadId = topicId;
    context.threadSpec = { scope: "forum", id: topicId };
    context.route.sessionKey = `agent:default:telegram:group:${chatId}:topic:${topicId}`;
    Object.assign(context.ctxPayload, {
      SessionKey: context.route.sessionKey,
      MessageThreadId: topicId,
      TransportThreadId: topicId,
    });
    const chatActions = createTelegramSendChatActionHandler({ logger: vi.fn() });
    const threadParams = buildTypingThreadParams(topicId);
    const acceptedTypingAt: number[] = [];
    let nextSendDelayMs = 150;
    let lastTypingSend = Promise.resolve();
    const sendViaHandler = () => {
      lastTypingSend = chatActions.sendChatAction(chatId, "typing", threadParams, async () => {
        const delayMs = nextSendDelayMs;
        nextSendDelayMs = 0;
        if (delayMs > 0) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
        }
        acceptedTypingAt.push(Date.now());
        await http.bot.api.sendChatAction(chatId, "typing", threadParams);
        return true;
      });
      return lastTypingSend;
    };
    context.sendChatActionHandler = {
      sendChatAction: (targetChatId, action, params) =>
        chatActions.sendChatAction(targetChatId, action, params, async () => {
          await http.bot.api.sendChatAction(targetChatId, action, params);
          return true;
        }),
      getNextAllowedDelayMs: chatActions.getNextAllowedDelayMs,
      isSuspended: chatActions.isSuspended,
      reset: chatActions.reset,
    };
    context.sendTyping = sendViaHandler;

    await runTurn(
      async (options) => {
        await vi.advanceTimersByTimeAsync(150);
        await lastTypingSend;
        await vi.advanceTimersByTimeAsync(0);
        expect(acceptedTypingAt).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(3_850);
        await lastTypingSend;
        await vi.advanceTimersByTimeAsync(0);
        expect(acceptedTypingAt).toHaveLength(2);

        await vi.advanceTimersByTimeAsync(1_500);
        chatActions.noteMessageDelivered(chatId, topicId);
        await vi.advanceTimersByTimeAsync(500);
        await options?.onReplyStart?.();
        await lastTypingSend;
        await vi.advanceTimersByTimeAsync(0);
        expect(acceptedTypingAt).toHaveLength(3);

        for (let step = 0; step < 3; step += 1) {
          const previousCount = acceptedTypingAt.length;
          await vi.advanceTimersByTimeAsync(4_000);
          await lastTypingSend;
          await vi.advanceTimersByTimeAsync(0);
          expect(acceptedTypingAt.length).toBeGreaterThan(previousCount);
        }
        expect(acceptedTypingAt.length).toBeGreaterThanOrEqual(6);
        for (let index = 1; index < acceptedTypingAt.length; index += 1) {
          expect(acceptedTypingAt[index]! - acceptedTypingAt[index - 1]!).toBeLessThan(5_000);
        }
        expect(http.acceptedFor("sendChatAction").at(-1)?.fields).toMatchObject({
          chat_id: chatId,
          action: "typing",
          message_thread_id: topicId,
        });
        vi.setSystemTime(vi.getRealSystemTime());
      },
      {
        mode: "off",
        context,
        preserveSendTyping: true,
        finalReply: { text: "Forum work complete." },
      },
    );
  });

  it("stops typing between failed recovery attempts and after the final failure", async () => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await runTurn(
        async () => {
          await http.waitForTypingSend();
          throw new Error("prepared reply dispatch runtime owner was not published for default");
        },
        {
          mode: "off",
          allowErrors: true,
          outcome: "failed-retryable",
          suppressFailureFallback: true,
        },
      );
      const typingCount = http.acceptedFor("sendChatAction").length;
      expect(typingCount).toBeGreaterThan(attempt);
      expect(sends()).toEqual([]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(http.acceptedFor("sendChatAction")).toHaveLength(typingCount);
    }
  });

  it.each([
    { mode: "partial", source: "partial", format: "presentation", richMessages: false },
    { mode: "partial", source: "partial", format: "presentation", richMessages: true },
    { mode: "partial", source: "partial", format: "native", richMessages: false },
    { mode: "partial", source: "partial", format: "web app", richMessages: true },
    { mode: "partial", source: "partial", format: "fallback text", richMessages: true },
    { mode: "partial", source: "two partials", format: "presentation", richMessages: false },
    { mode: "partial", source: "block", format: "presentation", richMessages: false },
    { mode: "progress", source: "block", format: "presentation", richMessages: false },
    { mode: "progress", source: "block after a tool", format: "presentation", richMessages: false },
  ] as const)(
    "keeps the answer above a buttons-only final ($mode, $source, $format, rich=$richMessages)",
    async ({ mode, source, format, richMessages }) => {
      const answer = "The report is ready. Which version should I send to the team?";
      const url = "https://example.com/short";
      const button = { label: "Short", ...(format === "web app" ? { webApp: { url } } : { url }) };
      const finalReply: ReplyPayload =
        format === "native"
          ? { channelData: { telegram: { buttons: [[{ text: "Short", url }]] } } }
          : {
              presentation: { blocks: [{ type: "buttons", buttons: [button] }] },
              ...(format === "fallback text"
                ? { text: `- Short: ${url}`, presentationTextMode: "fallback" }
                : {}),
            };
      await runTurn(
        async (options) => {
          if (source === "two partials") {
            const start = "The report is ready. Which version";
            await options?.onPartialReply?.({ text: start });
            await waitForBotApiCall((call) => JSON.stringify(call.fields).includes(start));
            await options?.onPartialReply?.({ text: answer });
          } else if (source === "partial") {
            await options?.onPartialReply?.({ text: answer });
            await waitForBotApiCall((call) => JSON.stringify(call.fields).includes(answer));
          } else {
            if (source === "block after a tool") {
              await tool(options, "exec", "first");
              await waitForBotApiCall((call) => call.method === "sendMessage");
            }
            await options?.onBlockReply?.({ text: answer });
          }
        },
        {
          mode,
          toolProgress: source === "block after a tool",
          telegramCfg: { richMessages },
          finalReply,
        },
      );
      const visible = JSON.stringify([...visibleMessages.values()]);
      expect(visible.split(answer)).toHaveLength(2);
      assertExcludes(visible, "Choose an option.");
      const withButtons = [...visibleMessages.keys()].filter((id) =>
        JSON.stringify(visibleMarkup.get(id) ?? null).includes(url),
      );
      expect(withButtons).toHaveLength(1);
      expect(JSON.stringify(visibleMessages.get(withButtons[0]!))).toContain(answer);
    },
  );

  it.each([
    { mode: "partial", name: "buttons in the next message", text: undefined },
    { mode: "partial", name: "a written prompt", text: "Choose an option." },
    { mode: "progress", name: "buttons in the next message", text: undefined },
  ] as const)(
    "shows an earlier answer once and $name on its own ($mode)",
    async ({ mode, text }) => {
      const answer = "The report is ready.";
      const url = "https://example.com/short";
      const sentAtOnce: ReplyPayload = {
        presentation: {
          blocks: [
            { type: "buttons", buttons: [{ label: "Open", url: "https://example.com/report" }] },
          ],
        },
      };
      await runTurn(
        async (options) => {
          await options?.onBlockReply?.({
            text: answer,
            ...(mode === "progress" ? sentAtOnce : {}),
          });
          await waitForBotApiCall((call) => JSON.stringify(call.fields).includes(answer));
          await options?.onAssistantMessageStart?.();
        },
        {
          mode,
          finalReply: {
            text,
            presentation: { blocks: [{ type: "buttons", buttons: [{ label: "Short", url }] }] },
          },
        },
      );
      const visible = [...visibleMessages.entries()].map(([id, message]) => ({
        message: JSON.stringify(message),
        markup: JSON.stringify(visibleMarkup.get(id) ?? null),
      }));
      expect(visible.filter((item) => item.message.includes(answer))).toHaveLength(1);
      const withButtons = visible.filter((item) => item.markup.includes(url));
      expect(withButtons).toHaveLength(1);
      expect(withButtons[0]!.message).toContain("Choose an option.");
    },
  );

  type LateButtonsCase = {
    name: string;
    mode?: "partial" | "progress";
    events?: string;
    final?: {
      text?: string;
      title?: string;
      blocks?: NonNullable<ReplyPayload["presentation"]>["blocks"];
      file?: boolean;
      disabled?: boolean;
      first?: string;
    };
    expected: string[];
  };
  it.each<LateButtonsCase>([
    { name: "an unseen fragment", events: "fragment", expected: ["Choose an option. [Short]"] },
    {
      name: "a short finished block",
      events: "short block",
      expected: ["All done.", "Choose an option. [Short]"],
    },
    {
      name: "a final with its own text",
      final: { text: "Pick a version." },
      expected: ["Pick a version. [Short]"],
    },
    {
      name: "a final with a text block",
      final: { blocks: [{ type: "text", text: "Pick a version." }] },
      expected: ["Pick a version. [Short]"],
    },
    {
      name: "a final with a title",
      final: { title: "Pick a version" },
      expected: ["Pick a version [Short]"],
    },
    {
      name: "a final with a file",
      final: { file: true },
      expected: ["Choose an option. [Short]", "file"],
    },
    {
      name: "a final with a disabled button",
      final: { disabled: true },
      expected: ["Actions:\n\n• Short"],
    },
    { name: "tool progress", events: "tool", expected: ["Choose an option. [Short]"] },
    {
      name: "tool progress after an answer",
      mode: "progress",
      events: "block, tool",
      expected: ["Choose an option. [Short]"],
    },
    {
      name: "a question that was already asked",
      events: "question",
      expected: ["ANSWER [Open]", "Choose an option. [Short]"],
    },
    {
      name: "an answer in the previous message",
      events: "block, new message",
      expected: ["ANSWER [Short]"],
    },
    {
      name: "a progress answer in the previous message",
      mode: "progress",
      events: "block, new message",
      expected: ["ANSWER [Short]"],
    },
    {
      name: "a second final",
      mode: "progress",
      events: "block",
      final: { first: "All sent." },
      expected: ["All sent.", "Choose an option. [Short]"],
    },
  ])(
    "shows the right text above the buttons for $name",
    async ({ mode = "partial", events = "partial", final = {}, expected }) => {
      const answer = "The report is ready. Which version should I send to the team?";
      const waitForAnswer = () =>
        waitForBotApiCall((call) => JSON.stringify(call.fields).includes(answer));
      const workspace = http.state.workspaceDir;
      const file = path.join(workspace, "report.txt");
      await fs.writeFile(file, "Report\n");
      const button = { label: "Short", url: "https://example.com/short", disabled: final.disabled };
      const buttonsOnly: ReplyPayload = {
        text: final.text,
        mediaUrl: final.file ? file : undefined,
        presentation: {
          title: final.title,
          blocks: [...(final.blocks ?? []), { type: "buttons", buttons: [button] }],
        },
      };
      await runTurn(
        async (options) => {
          if (events === "fragment") {
            await options?.onPartialReply?.({ text: "I'll check" });
          } else if (events === "partial") {
            await options?.onPartialReply?.({ text: answer });
            await waitForAnswer();
          } else if (events === "short block") {
            await options?.onBlockReply?.({ text: "All done." });
          } else if (events === "question") {
            await options?.onBlockReply?.({
              text: answer,
              channelData: { askUser: { questionId: "ask_0123456789abcdef0123456789abcdef" } },
              presentation: {
                blocks: [
                  {
                    type: "buttons",
                    buttons: [{ label: "Open", url: "https://example.com/open" }],
                  },
                ],
              },
            });
            await waitForAnswer();
          } else if (events.startsWith("block")) {
            await options?.onBlockReply?.({ text: answer });
          }
          if (events.endsWith("new message")) {
            if (mode === "partial") {
              await waitForAnswer();
            }
            await options?.onAssistantMessageStart?.();
          }
          if (events.endsWith("tool")) {
            await tool(options, "exec", "first");
            await waitForBotApiCall((call) => call.method === "sendMessage");
          }
        },
        {
          mode,
          toolProgress: events.endsWith("tool"),
          cfg: { agents: { entries: { default: { workspace } } } },
          finalReply: final.first ? [{ text: final.first }, buttonsOnly] : buttonsOnly,
        },
      );
      const visible = [...visibleMessages.entries()].map(([id, message]) => {
        const labels = JSON.stringify(visibleMarkup.get(id) ?? "").match(/(?<="text":")[^"]*/g);
        return `${message || "file"}${labels ? ` [${labels.join(",")}]` : ""}`;
      });
      expect(visible).toEqual(expected.map((text) => text.replace("ANSWER", answer)));
    },
  );

  it.each(["control-only", "immediate", "buffered"] as const)(
    "delivers presentation controls through %s",
    async (branch) => {
      const blocks: NonNullable<ReplyPayload["presentation"]>["blocks"] = [];
      if (branch !== "control-only") {
        blocks.push({
          type: "table",
          caption: "Pipeline",
          headers: ["Account", "Stage"],
          rows: [["Acme", "Won"]],
        });
      }
      blocks.push({
        type: "buttons",
        buttons: [
          { label: "Retry", value: "retry" },
          { label: "Launch", action: { type: "web-app", url: "https://example.com/app" } },
          { label: "Copy manually", value: "x".repeat(65) },
        ],
      });
      const controls: ReplyPayload = { presentation: { blocks } };
      if (branch === "buffered") {
        http.respondToCall = (call) =>
          String(call.fields.text).includes("first reasoning attempt")
            ? { error_code: 400, description: "Bad Request: reasoning rejected" }
            : undefined;
      }
      await runTurn(
        async (options) => {
          if (branch === "immediate") {
            await options?.onPartialReply?.({
              text: "The presentation is ready for review and selection.",
            });
            await http.waitForMethod("sendMessage");
            await options?.onBlockReply?.(controls);
            await waitForBotApiCall(
              (call) =>
                call.method === "editMessageText" &&
                JSON.stringify(call.fields.reply_markup)?.includes('"callback_data":"retry"'),
            );
            expect(visibleMarkup.get(1)).toMatchObject({
              inline_keyboard: expect.arrayContaining([
                expect.arrayContaining([{ text: "Retry", callback_data: "retry" }]),
              ]),
            });
          } else if (branch === "buffered") {
            await options?.onBlockReply?.({
              text: "<think>first reasoning attempt</think>",
              isReasoning: true,
            });
            await http.waitForContaining("first reasoning attempt");
          }
        },
        {
          mode: branch === "control-only" ? "off" : "partial",
          cfg: {
            agents: { defaults: { reasoningDefault: branch === "buffered" ? "stream" : "off" } },
          },
          finalReply:
            branch === "buffered"
              ? [
                  controls,
                  { text: "<think>accepted second reasoning attempt</think>", isReasoning: true },
                ]
              : controls,
          allowErrors: branch === "buffered",
        },
      );
      const answer = [...visibleMessages].find(([id]) => visibleMarkup.has(id));
      expect(answer).toBeDefined();
      expect(answer?.[1]).toContain("Copy manually");
      const markup = JSON.stringify(visibleMarkup.get(answer![0]));
      assertContains(
        markup,
        '"callback_data":"retry"',
        '"web_app":{"url":"https://example.com/app"}',
      );
      expect(markup).not.toContain("x".repeat(65));
      if (branch !== "control-only") {
        assertContains(answer?.[1], "Pipeline", "Acme", "Won");
      }
      if (branch === "buffered") {
        expect(String(sends()[0]?.fields.text)).toContain("accepted second reasoning attempt");
        expect(String(sends().at(-1)?.fields.text)).toContain("Pipeline");
      } else if (branch === "immediate") {
        expect([...visibleMessages.keys()]).toEqual([1]);
      }
    },
  );
  it.each([false, true])(
    "never makes disabled reply controls clickable (rich=%s)",
    async (richMessages) => {
      await runTurn(async () => undefined, {
        mode: "off",
        telegramCfg: { richMessages },
        finalReply: {
          text: "Choose an environment.",
          presentation: {
            blocks: [
              {
                type: "buttons",
                buttons: [
                  { label: "Deploy", value: "env|prod" },
                  { label: "✓ Staging", value: "env|staging", disabled: true },
                ],
              },
            ],
          },
        },
      });
      const answer = [...visibleMessages].find(([id]) => visibleMarkup.has(id));
      const deploy = { text: "Deploy", callback_data: "env|prod" };
      expect(answer && visibleMarkup.get(answer[0])).toEqual({
        inline_keyboard: [richMessages ? [deploy, { text: "✓ Staging", disabled: {} }] : [deploy]],
      });
      expect(answer?.[1].includes("Staging")).toBe(!richMessages);
      expect(JSON.stringify(calls)).not.toContain("env|staging");
    },
  );
  it.each([false, true])(
    "retires lazy partials only on new tool starts (update=%s)",
    async (update) => {
      const answer = "The first result is ready, and the remaining work is still running.";
      const failure = "The provider failed. Please try again.";
      await runTurn(
        async (options) => {
          if (update) {
            await tool(options, "exec", "first");
            await options?.onAssistantMessageStart?.();
            await options?.onPartialReply?.({ text: answer, delta: answer });
            await http.waitForText(answer, "sendMessage");
            await tool(options, "exec", "first", "update");
          } else {
            const partial = options?.onPartialReply?.({ text: answer, delta: answer });
            const started = tool(options, "exec", "first");
            await Promise.all([partial, started]);
          }
        },
        { finalReply: { text: failure, isError: true } },
      );
      if (update) {
        expect(http.texts()).toEqual([`${answer}\n\n${failure}`]);
      } else {
        await expect.poll(http.texts, { timeout: 5_000 }).toEqual([failure]);
      }
    },
  );

  it.each([false, true])("preserves indexed blocks unless skipped (skip=%s)", async (skip) => {
    const firstText = "The first assistant answer reports findings from site A.";
    const answer = "The second assistant answer reports findings from site B.";
    const first = setReplyPayloadMetadata(
      { text: skip ? "NO_REPLY" : firstText },
      { assistantMessageIndex: 0, ...(skip ? { silentReply: true } : {}) },
    );
    const second = setReplyPayloadMetadata({ text: answer }, { assistantMessageIndex: 1 });
    let previewId: number | undefined;
    await produce(async ({ dispatcher, replyOptions }) => {
      if (skip) {
        await replyOptions?.onPartialReply?.({ text: firstText });
        await http.waitForText(firstText, "sendMessage");
        previewId = [...visibleMessages.keys()][0];
        await replyOptions?.onBlockReplyQueued?.(first, { assistantMessageIndex: 0 });
        await replyOptions?.onAssistantMessageStart?.();
        dispatcher.sendBlockReply(first);
        await replyOptions?.onPartialReply?.({ text: answer });
      } else {
        await replyOptions?.onBlockReplyQueued?.(first, { assistantMessageIndex: 0 });
        await replyOptions?.onBlockReplyQueued?.(second, { assistantMessageIndex: 1 });
        dispatcher.sendBlockReply(first);
        await http.waitForText(firstText, "sendMessage");
        previewId = [...visibleMessages.keys()][0];
        dispatcher.sendBlockReply(second);
      }
      dispatcher.sendFinalReply(skip ? { text: answer } : second);
      const counts = dispatcher.getQueuedCounts();
      return { queuedFinal: counts.final > 0, counts };
    });
    expect(http.texts()).toEqual(skip ? [answer] : [firstText, answer]);
    expect(sentTexts()).toEqual([firstText, answer]);
    if (skip) {
      expect(visibleMessages.has(previewId!)).toBe(false);
      expect(
        acceptedCalls
          .filter((call) => call.method === "deleteMessage")
          .map((call) => Number(call.fields.message_id)),
      ).toEqual([previewId]);
    } else {
      expect(visibleMessages.get(previewId!)).toBe(firstText);
    }
  });

  it.each([false, true])(
    "keeps replay failure custody with a terminal provider failure=%s",
    async (terminalFailure) => {
      const context = groupContext(-1001234, "Replay room");
      await runTurn(
        async (options) => {
          if (terminalFailure) {
            options?.onAgentRunTerminalOutcome?.("failed");
          }
          throw new Error("private-provider-http-500");
        },
        {
          context,
          mode: "off",
          cfg: { messages: { groupChat: { visibleReplies: "message_tool" } } },
          telegramCfg: { silentErrorReplies: true },
          suppressFailureFallback: true,
          allowErrors: true,
          outcome: terminalFailure ? "completed" : "failed-retryable",
        },
      );
      const replies = sends();
      expect(replies).toHaveLength(terminalFailure ? 1 : 0);
      if (terminalFailure) {
        expect(replies[0]?.fields.text).toContain("Please try again.");
        expect(replies[0]?.fields.disable_notification).toBe(true);
      }
      expect(JSON.stringify(calls)).not.toContain("private-provider-http-500");
    },
  );
  it("preserves structured command detail against summaries with status privacy", async () => {
    await runTurn(
      async (options, channelOptions) => {
        await tool(options, "exec", "exec-1", "start", { command: "echo fixture-private-token" });
        await http.waitForContaining("Exec", "sendMessage");
        await accepts(channelOptions, "Formatted summary", {
          openclawToolProgressId: "tool:exec-1",
        });
        await options?.onCommandOutput?.({
          phase: "end",
          title: "command echo fixture-private-token",
          name: "exec",
          toolCallId: "exec-1",
          output: "fixture-private-output",
          exitCode: 2,
        });
        await options?.onItemEvent?.(
          projectAgentToolActivity({
            toolCallId: "exec-1",
            name: "exec",
            phase: "result",
            args: { command: "echo fixture-private-token" },
            isError: true,
          }),
        );
        await http.waitForContaining("failed", "editMessageText");
        const card = http.texts()[0] ?? "";
        expect(card.match(/Exec/gu)).toHaveLength(1);
        assertContains(card, "🛠️ <b>Exec</b>", "failed");
      },
      {
        mode: "progress",
        toolProgress: true,
        telegramCfg: {
          streaming: { mode: "progress", progress: { toolProgress: true, commandText: "status" } },
        },
        finalReply: { text: "The command failed." },
      },
    );
    const writes = JSON.stringify(calls.map((call) => call.fields.text));
    assertExcludes(
      writes,
      "Formatted summary",
      "fixture-private-output",
      "command echo",
      "fixture-private-token",
    );
  });

  it.each(["progress", "off"] as const)(
    "reports tool-result acceptance without duplicate notices (%s)",
    async (mode) => {
      await runTurn(
        async (options, channelOptions) => {
          const beforeEmpty = calls.length;
          expect(await channelOptions?.onToolResult?.({ text: " \n " })).toBe(false);
          expect(calls.slice(beforeEmpty).map((call) => call.method)).not.toContain("sendMessage");
          if (mode === "progress") {
            await options?.onReasoningProgress?.({ progressTokens: 50 });
            await options?.onReasoningProgress?.({ progressTokens: 200 });
            await http.waitForContaining("200 tokens");
            const card = http.texts()[0] ?? "";
            expect(card).toContain("200 tokens");
            expect(card).not.toContain("50 tokens");
            expect(card.match(/tokens/gu)).toHaveLength(1);
            await emitPreamble(options, "Checking the queued work");
            await accepts(channelOptions, "Agents summary", {
              openclawToolProgressId: "tool:dynamic-1",
            });
            await tool(options, "agents_list", "dynamic-1");
          }
          await accepts(channelOptions, "Fast mode enabled", {
            openclawProgressKind: "fast-mode-auto",
          });
          await http.waitForContaining("Fast mode enabled");
          const notices = http.texts().join("\n");
          expect(notices.match(/Fast mode enabled/gu)).toHaveLength(1);
          if (mode === "progress") {
            expect(http.texts()[0]).toContain("Checking the queued work");
            expect(http.texts()[0]?.match(/Agents/gu)).toHaveLength(1);
            assertExcludes(http.texts()[0], "Agents summary", "tokens");
          }
        },
        { mode, toolProgress: true, finalReply: { text: "The queued work is complete." } },
      );
      if (mode === "off") {
        expect(http.texts()).toEqual(["Fast mode enabled", "The queued work is complete."]);
      }
    },
  );

  it.each([
    { verbose: "on", mode: "progress", toolProgress: undefined, visible: true, preamble: true },
    { verbose: "full", mode: "progress", toolProgress: undefined, visible: true, preamble: true },
    { verbose: "off", mode: "progress", toolProgress: undefined, visible: false, preamble: true },
    { verbose: "on", mode: "progress", toolProgress: false, visible: false, preamble: true },
    { verbose: "full", mode: "progress", toolProgress: true, visible: true, preamble: true },
    { verbose: "on", mode: "partial", toolProgress: undefined, visible: true, preamble: true },
    { verbose: "on", mode: "off", toolProgress: undefined, visible: false, preamble: true },
    { verbose: "on", mode: "progress", toolProgress: undefined, visible: true, preamble: false },
  ] as const)(
    "keeps verbose $verbose diagnostics separate from $mode drafts (toolProgress=$toolProgress, preamble=$preamble)",
    async ({ verbose, mode, toolProgress, visible, preamble }) => {
      const diagnostic =
        verbose === "full" ? "fixture stdout line one\nfixture stdout line two" : "Exec";
      await runTurn(
        async (options) => {
          if (preamble) {
            await emitPreamble(options, "Inspecting the requested files");
          }
          await tool(options, "exec", "stdout");
          await options?.onToolResult?.({ text: diagnostic });
          if (mode === "progress") {
            await vi.advanceTimersByTimeAsync(2_000);
          }
        },
        {
          mode,
          toolProgress: true,
          telegramCfg: {
            streaming: { mode, progress: { toolProgress }, preview: { toolProgress } },
          },
          cfg: { agents: { defaults: { verboseDefault: verbose } } },
          finalReply: { text: "Inspection complete." },
        },
      );
      expect(http.texts().filter((text) => text === diagnostic)).toHaveLength(visible ? 1 : 0);
      expect(http.texts()).toContain("Inspection complete.");
      if (mode === "progress") {
        expect(
          acceptedCalls.some((call) =>
            String(call.fields.text).includes("Inspecting the requested files"),
          ),
        ).toBe(preamble);
        expect(http.texts()).not.toContain("Inspecting the requested files");
        if (!preamble) {
          expect(sentTexts()).toEqual([diagnostic, "Inspection complete."]);
        }
      }
    },
  );

  it.each([
    ["direct", "automatic", false],
    ["direct", "automatic", true],
    ["direct", "message_tool", false],
    ["direct", "message_tool", true],
    ["group", "automatic", false],
    ["group", "automatic", true],
    ["group", "message_tool", false],
    ["group", "message_tool", true],
  ] as const)(
    "respects send denial for %s/%s commentary (denied=%s)",
    async (chat, ownership, denied) => {
      const commentary = "Checking the requested workspace.";
      const finalText = "The requested inspection is complete.";
      const context =
        chat === "group" ? groupContext(-100123, "Inspection fixture") : http.createContext();
      context.isGroup = chat === "group";
      context.ctxPayload.ChatType = chat;
      context.ctxPayload.WasMentioned = chat === "group";
      await runTurn(
        async (options) => {
          await options?.onReasoningProgress?.({ progressTokens: 200 });
          await emitPreamble(options, commentary);
          await tool(options, "exec", "inspect-tool");
          if (!denied) {
            await http.waitForContaining(commentary);
            expect(http.texts().join("\n")).toContain(commentary);
          }
        },
        {
          mode: "progress",
          context,
          telegramCfg: {
            streaming: { mode: "progress", progress: { commentary: true, toolProgress: true } },
          },
          cfg: {
            messages: { visibleReplies: ownership, groupChat: { visibleReplies: ownership } },
            ...(denied ? { session: { sendPolicy: { default: "deny" } } } : {}),
          },
          finalReply: { text: finalText },
        },
      );
      if (denied) {
        expect(
          calls.filter((call) =>
            ["sendMessage", "editMessageText", "deleteMessage", "sendChatAction"].includes(
              call.method,
            ),
          ),
        ).toEqual([]);
      } else {
        expect(calls.some((call) => call.method === "deleteMessage")).toBe(true);
      }
      expect(http.texts()).toEqual(!denied && ownership === "automatic" ? [finalText] : []);
    },
  );
});
