import fs from "node:fs/promises";
import path from "node:path";
import { resolveGroupThreadMentionFacts } from "openclaw/plugin-sdk/channel-inbound";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { ModelDefinitionConfig } from "openclaw/plugin-sdk/provider-model-types";
import { markReplyPayloadAsTtsSupplement } from "openclaw/plugin-sdk/reply-payload";
import { setReplyPayloadMetadata } from "openclaw/plugin-sdk/reply-payload-testing";
import { finalizeInboundContext } from "openclaw/plugin-sdk/reply-runtime";
import { describe, expect, it, vi } from "vitest";
import { createTelegramDispatchHttpFixture } from "./bot-message-dispatch.telegram-http.test-support.js";

function row(id: string, compat?: ModelDefinitionConfig["compat"]): ModelDefinitionConfig {
  return {
    id,
    name: id,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128_000,
    maxTokens: 8_192,
    ...(compat ? { compat } : {}),
  };
}

describe("Telegram reasoning-in-content leak cleanup", () => {
  const http = createTelegramDispatchHttpFixture();
  const { dispatchProgressTurn } = http;
  type Scenario = NonNullable<Parameters<typeof dispatchProgressTurn>[1]>;
  type Producer = NonNullable<Scenario["producer"]>;

  const flaggedCfg: OpenClawConfig = {
    models: {
      providers: {
        "local-endpoint": {
          baseUrl: "https://llm.example.test/v1",
          models: [row("leaky", { emitsReasoningInContent: true }), row("well-behaved")],
        },
      },
    },
  };

  function produce(producer: Producer, scenario: Partial<Scenario> = {}) {
    return dispatchProgressTurn(async () => undefined, {
      mode: "partial",
      toolProgress: false,
      cfg: flaggedCfg,
      ...scenario,
      producer,
    });
  }

  const selectModel = (
    replyOptions: Parameters<Producer>[0]["replyOptions"],
    model: "leaky" | "well-behaved",
  ) =>
    replyOptions?.onModelSelected?.({ provider: "local-endpoint", model, thinkLevel: undefined });

  const silentFinal = () => setReplyPayloadMetadata({ text: "NO_REPLY" }, { silentReply: true });

  const messageCalls = () => [...http.callsFor("sendMessage"), ...http.callsFor("editMessageText")];
  const sentAnyContaining = (text: string) =>
    messageCalls().some((call) => String(call.fields.text).includes(text));

  it("leaves no visible artifact when a flagged model's reasoning streams into a silent turn", async () => {
    const leaked = "Leaked chain-of-thought that must never reach Telegram. ";
    await produce(async ({ dispatcher, replyOptions }) => {
      selectModel(replyOptions, "leaky");
      await replyOptions?.onPartialReply?.({ text: leaked });
      dispatcher.sendFinalReply(silentFinal());
      const counts = dispatcher.getQueuedCounts();
      return { queuedFinal: counts.final > 0, counts };
    });
    expect(http.texts()).toEqual([]);
    expect(sentAnyContaining("Leaked chain-of-thought")).toBe(false);
  });

  it.each([
    { model: "leaky", answer: undefined, visible: [] },
    { model: "leaky", answer: "The actual reply.", visible: ["The actual reply."] },
    {
      model: "well-behaved",
      answer: "The actual reply.",
      visible: ["Let me reason through this privately first.", "The actual reply."],
    },
  ] as const)(
    "gates block-streamed text on the model flag ($model, answer: $answer)",
    async ({ model, answer, visible }) => {
      const untagged = "Let me reason through this privately first.";
      let joinsFinalReply: boolean | undefined;
      await produce(
        async ({ dispatcher, replyOptions }) => {
          selectModel(replyOptions, model);
          joinsFinalReply = replyOptions?.blockRepliesJoinFinalReply?.();
          dispatcher.sendBlockReply({ text: untagged });
          await dispatcher.waitForIdle();
          dispatcher.sendFinalReply(answer ? { text: answer } : silentFinal());
          const counts = dispatcher.getQueuedCounts();
          return { queuedFinal: counts.final > 0, counts };
        },
        { telegramCfg: { streaming: { mode: "partial", block: { enabled: true } } } },
      );
      expect(http.texts()).toEqual(visible);
      expect(sentAnyContaining(untagged)).toBe(model === "well-behaved");
      expect(joinsFinalReply).toBe(model === "well-behaved");
    },
  );

  it.each([
    { model: "leaky", kind: "block", text: "Let me reason privately.", visible: [], voices: 0 },
    {
      model: "leaky",
      kind: "final",
      text: "<think>Private.</think>Reply.",
      visible: ["Reply."],
      voices: 0,
    },
    { model: "leaky", kind: "final", text: "<think>Private only.</think>", visible: [], voices: 0 },
    { model: "leaky", kind: "final", text: "", visible: [], voices: 0 },
    {
      model: "well-behaved",
      kind: "block",
      text: "Normal block.",
      visible: ["Normal block."],
      voices: 1,
    },
  ] as const)(
    "drops automatic speech that reads a flagged model's reasoning ($model $kind: $text)",
    async ({ model, kind, text, visible, voices }) => {
      const speech = path.join(http.state.stateDir, "media", "speech.ogg");
      await fs.mkdir(path.dirname(speech), { recursive: true });
      const opus = [
        Buffer.from("OggS"),
        Buffer.alloc(24),
        Buffer.from("OpusHead"),
        Buffer.alloc(11),
      ];
      await fs.writeFile(speech, Buffer.concat(opus));
      const audio = { mediaUrl: speech, audioAsVoice: true, trustedLocalMedia: true };
      const spoken = text
        ? markReplyPayloadAsTtsSupplement({ text, ...audio })
        : markReplyPayloadAsTtsSupplement(audio, "Block text.", {
            visibleTextAlreadyDelivered: true,
          });
      await produce(
        async ({ dispatcher, replyOptions }) => {
          selectModel(replyOptions, model);
          dispatcher[kind === "block" ? "sendBlockReply" : "sendFinalReply"](spoken);
          await dispatcher.waitForIdle();
          if (kind === "block") {
            dispatcher.sendFinalReply(silentFinal());
          }
          const counts = dispatcher.getQueuedCounts();
          return { queuedFinal: counts.final > 0, counts };
        },
        { telegramCfg: { streaming: { mode: "partial", block: { enabled: true } } } },
      );
      expect(http.texts()).toEqual(visible);
      expect(http.callsFor("sendVoice")).toHaveLength(voices);
    },
  );

  it.each([
    { model: "leaky", caption: undefined },
    { model: "well-behaved", caption: "Let me reason through this privately first." },
  ] as const)(
    "keeps a flagged model's block text off its attachment caption ($model)",
    async ({ model, caption }) => {
      const untagged = "Let me reason through this privately first.";
      const attachment = path.join(http.state.stateDir, "media", "notes.txt");
      await fs.mkdir(path.dirname(attachment), { recursive: true });
      await fs.writeFile(attachment, "attachment bytes");
      await produce(
        async ({ dispatcher, replyOptions }) => {
          selectModel(replyOptions, model);
          dispatcher.sendBlockReply({
            text: untagged,
            mediaUrl: attachment,
            trustedLocalMedia: true,
          });
          const receipt = await dispatcher.waitForIdle();
          expect(receipt?.anyVisibleDelivered).toBe(model === "well-behaved");
          dispatcher.sendFinalReply({
            text: "The actual reply.",
            mediaUrl: attachment,
            trustedLocalMedia: true,
          });
          const counts = dispatcher.getQueuedCounts();
          return { queuedFinal: counts.final > 0, counts };
        },
        { telegramCfg: { streaming: { mode: "partial", block: { enabled: true } } } },
      );
      const documents = http.acceptedFor("sendDocument");
      expect(documents).toHaveLength(1);
      expect(documents[0]?.fields.caption || undefined).toBe(caption);
      expect(sentAnyContaining("The actual reply.")).toBe(true);
    },
  );

  it.each([
    { name: "route change", marker: { isFallbackNotice: true }, metadata: {} },
    { name: "host metadata", marker: {}, metadata: { hostNotice: true as const } },
  ])("shows a host notice while a flagged model is selected ($name)", async (testCase) => {
    const notice = "Model fallback: using the local model.";
    await produce(
      async ({ dispatcher, replyOptions }) => {
        selectModel(replyOptions, "leaky");
        dispatcher.sendBlockReply(
          setReplyPayloadMetadata({ text: notice, ...testCase.marker }, testCase.metadata),
        );
        await dispatcher.waitForIdle();
        dispatcher.sendFinalReply({ text: "The actual reply." });
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      { telegramCfg: { streaming: { mode: "partial", block: { enabled: true } } } },
    );
    expect(http.texts()).toEqual([notice, "The actual reply."]);
  });

  function createParticipantTurn() {
    const context = http.createContext();
    const cfg: OpenClawConfig = {
      ...flaggedCfg,
      agents: { ownership: "explicit", entries: { root: {}, alice: {}, bob: {} } },
      bindings: [{ agentId: "root", match: { channel: "telegram", accountId: "default" } }],
      broadcast: { "telegram:123": ["alice", "bob"] },
    };
    context.route = {
      ...context.route,
      agentId: "root",
      sessionKey: "agent:root:telegram:direct:123",
    };
    context.ctxPayload = finalizeInboundContext({
      ...context.ctxPayload,
      AgentId: "root",
      SessionKey: context.route.sessionKey,
      OriginatingChannel: "telegram",
      OriginatingTo: "telegram:123",
      GroupThread: resolveGroupThreadMentionFacts({
        cfg,
        channel: "telegram",
        peerId: "123",
        text: "Both of you, answer.",
        sessionKey: context.route.sessionKey,
      }),
    });
    return { cfg, context };
  }

  it("gates each parallel group participant on its own model's flag", async () => {
    const { cfg, context } = createParticipantTurn();
    const aliceSelected = createDeferred<void>();
    const bobSelected = createDeferred<void>();
    const joinsFinalReply = new Map<string | undefined, boolean | undefined>();
    await produce(
      async ({ ctx, dispatcher, replyOptions }) => {
        if (ctx.AgentId === "alice") {
          selectModel(replyOptions, "leaky");
          aliceSelected.resolve();
          await bobSelected.promise;
        } else {
          await aliceSelected.promise;
          selectModel(replyOptions, "well-behaved");
          bobSelected.resolve();
        }
        joinsFinalReply.set(ctx.AgentId, replyOptions?.blockRepliesJoinFinalReply?.());
        dispatcher.sendBlockReply({ text: `${ctx.AgentId} block text.` });
        await dispatcher.waitForIdle();
        dispatcher.sendFinalReply({ text: `${ctx.AgentId} reply.` });
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      { cfg, context, telegramCfg: { streaming: { mode: "partial", block: { enabled: true } } } },
    );
    expect(sentAnyContaining("alice block text.")).toBe(false);
    expect(sentAnyContaining("bob block text.")).toBe(true);
    expect(Object.fromEntries(joinsFinalReply)).toEqual({ alice: false, bob: true });
    expect(sentAnyContaining("alice reply.")).toBe(true);
  });

  const shortUrl = "https://example.com/short";
  const buttonsOnly = () => ({
    presentation: {
      blocks: [{ type: "buttons" as const, buttons: [{ label: "Short", url: shortUrl }] }],
    },
  });

  it.each([
    { name: "a partial", partials: ["Private plan."], blocks: [] },
    { name: "blocks", partials: [], blocks: ["Private plan.", "Private rest."] },
  ])(
    "never puts a flagged model's unseen text above a buttons-only final ($name)",
    async ({ partials, blocks }) => {
      await produce(
        async ({ dispatcher, replyOptions }) => {
          selectModel(replyOptions, "leaky");
          for (const text of partials) {
            await replyOptions?.onPartialReply?.({ text });
          }
          for (const text of blocks) {
            dispatcher.sendBlockReply(
              setReplyPayloadMetadata({ text }, { assistantMessageIndex: 0 }),
            );
          }
          await dispatcher.waitForIdle();
          dispatcher.sendFinalReply(buttonsOnly());
          const counts = dispatcher.getQueuedCounts();
          return { queuedFinal: counts.final > 0, counts };
        },
        blocks.length > 0
          ? { telegramCfg: { streaming: { mode: "partial", block: { enabled: true } } } }
          : {},
      );
      expect(http.texts()).toEqual(["Choose an option."]);
      expect(JSON.stringify([...http.visibleMarkup.values()])).toContain(shortUrl);
      expect(sentAnyContaining("Private")).toBe(false);
    },
  );

  it("does not keep a failed model's preview above a flagged fallback's buttons", async () => {
    const preview = "Partial answer from the model that failed.";
    await produce(async ({ dispatcher, replyOptions }) => {
      selectModel(replyOptions, "well-behaved");
      await replyOptions?.onPartialReply?.({ text: preview });
      await http.waitForContaining(preview, "sendMessage");
      selectModel(replyOptions, "leaky");
      dispatcher.sendFinalReply(buttonsOnly());
      const counts = dispatcher.getQueuedCounts();
      return { queuedFinal: counts.final > 0, counts };
    });
    expect(http.texts()).toEqual(["Choose an option."]);
  });

  it.each([
    { model: "leaky", mode: "progress" },
    { model: "leaky", mode: "partial" },
    { model: "well-behaved", mode: "progress" },
    { model: "well-behaved", mode: "partial" },
  ] as const)(
    "shows the text before a tool call only for a well-behaved model ($model, $mode)",
    async ({ model, mode }) => {
      const note = "I should look at the private file first.";
      await dispatchProgressTurn(
        async (options) => {
          selectModel(options, model);
          await options?.onItemEvent?.({
            kind: "preamble",
            itemId: "preamble",
            phase: "end",
            progressText: note,
          });
          await http.emitToolStart(options, { name: "exec", toolCallId: "first", phase: "start" });
          await options?.onToolResult?.({ text: "Exec" });
          await vi.advanceTimersByTimeAsync(2_000);
        },
        {
          mode,
          toolProgress: true,
          telegramCfg: { streaming: { mode } },
          cfg: { ...flaggedCfg, agents: { defaults: { verboseDefault: "on" } } },
          finalReply: { text: "Done." },
        },
      );
      expect(http.texts()).toContain("Done.");
      expect(sentAnyContaining(note)).toBe(model === "well-behaved");
    },
  );

  it.each([
    { text: "<think>private</think>", visible: [] },
    { text: "<think>private</think>The reply.", visible: ["[bot] The reply."] },
  ])("sends no configured response prefix on its own ($text)", async ({ text, visible }) => {
    await produce(
      async ({ dispatcher, replyOptions }) => {
        selectModel(replyOptions, "leaky");
        dispatcher.sendFinalReply({ text });
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      { cfg: { ...flaggedCfg, messages: { responsePrefix: "[bot]" } } },
    );
    expect(http.texts()).toEqual(visible);
  });

  it("sends no heading for a participant whose flagged final is only reasoning", async () => {
    const { cfg, context } = createParticipantTurn();
    await produce(
      async ({ ctx, dispatcher, replyOptions }) => {
        const flagged = ctx.AgentId === "alice";
        selectModel(replyOptions, flagged ? "leaky" : "well-behaved");
        dispatcher.sendFinalReply({
          text: flagged ? "<think>private reasoning</think>" : "bob reply.",
        });
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      { cfg, context },
    );
    expect(http.texts().filter((text) => text.includes("alice"))).toEqual([]);
    expect(sentAnyContaining("bob reply.")).toBe(true);
    expect(sentAnyContaining("private reasoning")).toBe(false);
  });

  it("settles a flagged final that strips to nothing as silent and clears its preview", async () => {
    const streamed = "Primary model preview that pages past the limit. ".repeat(3);
    const context = http.createContext();
    const statusReactions = {
      setQueued: vi.fn(),
      setThinking: vi.fn(async () => {}),
      setTool: vi.fn(async () => {}),
      setCompacting: vi.fn(async () => {}),
      cancelPending: vi.fn(),
      setError: vi.fn(async () => {}),
      setDone: vi.fn(async () => {}),
      restoreInitial: vi.fn(async () => {}),
    };
    context.statusReactionController = statusReactions;
    let previewId: number | undefined;
    await produce(
      async ({ dispatcher, replyOptions }) => {
        selectModel(replyOptions, "well-behaved");
        await replyOptions?.onPartialReply?.({ text: streamed });
        await http.waitForContaining("Primary model preview", "sendMessage");
        previewId = [...http.visibleMessages.keys()][0];
        selectModel(replyOptions, "leaky");
        dispatcher.sendFinalReply({ text: "<think>private reasoning</think>" });
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      { textLimit: 80, context },
    );
    expect.soft(http.texts()).toEqual([]);
    expect.soft(sentAnyContaining("private reasoning")).toBe(false);
    expect
      .soft(http.acceptedFor("deleteMessage").map((call) => Number(call.fields.message_id)))
      .toEqual([previewId]);
    expect.soft(statusReactions.setError).not.toHaveBeenCalled();
    expect.soft(statusReactions.setDone).toHaveBeenCalledTimes(1);
  });

  it("still sends the reaction of a flagged final whose text is only reasoning", async () => {
    await produce(async ({ dispatcher, replyOptions }) => {
      selectModel(replyOptions, "leaky");
      dispatcher.sendFinalReply({
        text: "<think>private reasoning</think>",
        channelData: { telegram: { reaction: { emoji: "👍", replyToId: "77" } } },
      });
      const counts = dispatcher.getQueuedCounts();
      return { queuedFinal: counts.final > 0, counts };
    });
    expect(messageCalls()).toEqual([]);
    expect(http.acceptedFor("setMessageReaction").map((call) => call.fields)).toEqual([
      expect.objectContaining({ reaction: [{ type: "emoji", emoji: "👍" }] }),
    ]);
  });

  it("sends only the reaction of a participant whose flagged final is only reasoning", async () => {
    const { cfg, context } = createParticipantTurn();
    await produce(
      async ({ ctx, dispatcher, replyOptions }) => {
        const flagged = ctx.AgentId === "alice";
        selectModel(replyOptions, flagged ? "leaky" : "well-behaved");
        dispatcher.sendFinalReply(
          flagged
            ? {
                text: "<think>private reasoning</think>",
                channelData: { telegram: { reaction: { emoji: "👍", replyToId: "77" } } },
              }
            : { text: "bob reply." },
        );
        const counts = dispatcher.getQueuedCounts();
        return { queuedFinal: counts.final > 0, counts };
      },
      { cfg, context },
    );
    expect(http.acceptedFor("setMessageReaction").map((call) => call.fields)).toContainEqual(
      expect.objectContaining({ reaction: [{ type: "emoji", emoji: "👍" }] }),
    );
    expect(sentAnyContaining("alice")).toBe(false);
    expect(sentAnyContaining("bob reply.")).toBe(true);
  });

  it("keeps normal preview streaming for a well-behaved model", async () => {
    const streamed = "Normal streamed answer that should preview.";
    const final = "The complete normal answer.";
    await produce(async ({ dispatcher, replyOptions }) => {
      selectModel(replyOptions, "well-behaved");
      await replyOptions?.onPartialReply?.({ text: streamed });
      await http.waitForContaining(streamed, "sendMessage");
      dispatcher.sendFinalReply({ text: final });
      const counts = dispatcher.getQueuedCounts();
      return { queuedFinal: counts.final > 0, counts };
    });
    expect(sentAnyContaining("Normal streamed answer")).toBe(true);
    expect(http.texts()).toContain(final);
  });
});
