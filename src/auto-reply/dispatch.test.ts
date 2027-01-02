import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import { registerReplyDispatcherSettledTask, withReplyDispatcher } from "./dispatch-dispatcher.js";
import { getReplyPayloadMetadata, setReplyPayloadMetadata } from "./reply-payload.js";
import type { ReplyDispatchBeforeDeliver } from "./reply/reply-dispatcher.js";
import type { ReplyDispatcher } from "./reply/reply-dispatcher.types.js";
import { buildTestCtx } from "./reply/test-ctx.js";

type DispatchReplyFromConfigFn =
  typeof import("./reply/dispatch-from-config.js").dispatchReplyFromConfig;
type FinalizeInboundContextFn = typeof import("./reply/inbound-context.js").finalizeInboundContext;
type DeriveInboundMessageHookContextFn =
  typeof import("../hooks/message-hook-mappers.js").deriveInboundMessageHookContext;
type ResolveInboundReplyHookTargetFn =
  typeof import("../hooks/message-hook-mappers.js").resolveInboundReplyHookTarget;
type GetGlobalHookRunnerFn = typeof import("../plugins/hook-runner-global.js").getGlobalHookRunner;
type CreateReplyDispatcherFn = typeof import("./reply/reply-dispatcher.js").createReplyDispatcher;
type CreateReplyDispatcherWithTypingFn =
  typeof import("./reply/reply-dispatcher.js").createReplyDispatcherWithTyping;

const hoisted = vi.hoisted(() => ({
  dispatchReplyFromConfigMock: vi.fn(),
  finalizeInboundContextMock: vi.fn((ctx: unknown, _opts?: unknown) => ctx),
  deriveInboundMessageHookContextMock: vi.fn(),
  getGlobalHookRunnerMock: vi.fn(),
  createReplyDispatcherMock: vi.fn(),
  createReplyDispatcherWithTypingMock: vi.fn(),
}));

vi.mock("./reply/dispatch-from-config.js", () => ({
  dispatchReplyFromConfig: (...args: Parameters<DispatchReplyFromConfigFn>) =>
    hoisted.dispatchReplyFromConfigMock(...args),
}));

vi.mock("./reply/inbound-context.js", () => ({
  finalizeInboundContext: (...args: Parameters<FinalizeInboundContextFn>) =>
    hoisted.finalizeInboundContextMock(...args),
}));

vi.mock("../hooks/message-hook-mappers.js", () => ({
  deriveInboundMessageHookContext: (...args: Parameters<DeriveInboundMessageHookContextFn>) =>
    hoisted.deriveInboundMessageHookContextMock(...args),
  toPluginMessageContext: (canonical: {
    channelId?: string;
    accountId?: string;
    conversationId?: string;
  }) => ({
    channelId: canonical.channelId,
    accountId: canonical.accountId,
    conversationId: canonical.conversationId,
  }),
  resolveInboundReplyHookTarget: (...args: Parameters<ResolveInboundReplyHookTargetFn>) => {
    const [finalized, hookCtx] = args;
    return finalized.OriginatingTo || hookCtx.from || hookCtx.conversationId || hookCtx.to || "";
  },
}));

vi.mock("../plugins/hook-runner-global.js", () => ({
  getGlobalHookRunner: (...args: Parameters<GetGlobalHookRunnerFn>) =>
    hoisted.getGlobalHookRunnerMock(...args),
}));

vi.mock("./reply/reply-dispatcher.js", async () => {
  const actual = await vi.importActual<typeof import("./reply/reply-dispatcher.js")>(
    "./reply/reply-dispatcher.js",
  );
  return {
    ...actual,
    createReplyDispatcher: (...args: Parameters<CreateReplyDispatcherFn>) =>
      hoisted.createReplyDispatcherMock(...args),
    createReplyDispatcherWithTyping: (...args: Parameters<CreateReplyDispatcherWithTypingFn>) =>
      hoisted.createReplyDispatcherWithTypingMock(...args),
  };
});

const {
  dispatchInboundMessage,
  dispatchInboundMessageWithDispatcher,
  dispatchInboundMessageWithBufferedDispatcher,
  dispatchInboundMessageWithProjectedDispatcher,
} = await import("./dispatch.js");
const { recordReplyUsageState } = await import("./reply/reply-usage-state.js");

function createDispatcher(record: string[]): ReplyDispatcher {
  return {
    sendToolResult: () => true,
    sendBlockReply: () => true,
    sendFinalReply: () => true,
    getQueuedCounts: () => ({ tool: 0, block: 0, final: 0 }),
    getFailedCounts: () => ({ tool: 0, block: 0, final: 0 }),
    markComplete: () => {
      record.push("markComplete");
    },
    waitForIdle: async () => {
      record.push("waitForIdle");
    },
  };
}

function requireReplyDispatcherOptions(): Parameters<CreateReplyDispatcherFn>[0] {
  const call = hoisted.createReplyDispatcherMock.mock.calls[0];
  if (!call) {
    throw new Error("expected createReplyDispatcher call 0");
  }
  return call[0] as Parameters<CreateReplyDispatcherFn>[0];
}

async function installProjectedBeforeDeliver(
  overrides: Partial<Parameters<typeof dispatchInboundMessageWithProjectedDispatcher>[0]> = {},
): Promise<ReplyDispatchBeforeDeliver> {
  hoisted.createReplyDispatcherMock.mockReturnValueOnce(createDispatcher([]));
  hoisted.dispatchReplyFromConfigMock.mockResolvedValueOnce({ text: "ok" });
  await dispatchInboundMessageWithProjectedDispatcher({
    ctx: buildTestCtx({ Surface: "webchat", SessionKey: "agent:test:main" }),
    cfg: {} as OpenClawConfig,
    dispatcherOptions: { deliver: async () => undefined },
    ...overrides,
  });
  const beforeDeliver = requireReplyDispatcherOptions().beforeDeliver;
  if (!beforeDeliver) {
    throw new Error("expected projected beforeDeliver hook");
  }
  return beforeDeliver;
}

describe("withReplyDispatcher", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.finalizeInboundContextMock.mockImplementation((ctx: unknown) => ctx);
    hoisted.deriveInboundMessageHookContextMock.mockReturnValue({
      channelId: "threads",
      accountId: "acct-1",
      conversationId: "conv-1",
      isGroup: false,
      to: "thread:1",
    });
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn(() => false),
      runMessageSending: vi.fn(async () => undefined),
      runReplyPayloadSending: vi.fn(async () => undefined),
    });
  });

  it("dispatchInboundMessage owns dispatcher lifecycle", async () => {
    const order: string[] = [];
    const dispatcher = {
      ...createDispatcher(order),
      sendFinalReply: () => {
        order.push("sendFinalReply");
        return true;
      },
    } satisfies ReplyDispatcher;
    hoisted.dispatchReplyFromConfigMock.mockImplementationOnce(
      async ({ dispatcher: dispatcherLocal }) => {
        dispatcherLocal.sendFinalReply({ text: "ok" });
        return { text: "ok" };
      },
    );

    await dispatchInboundMessage({
      ctx: buildTestCtx(),
      cfg: {} as OpenClawConfig,
      dispatcher,
      onSettled: () => {
        order.push("onSettled");
      },
      replyResolver: async () => ({ text: "ok" }),
    });

    expect(order).toEqual(["sendFinalReply", "markComplete", "waitForIdle", "onSettled"]);
  });

  it.each(["run", "waitForIdle"])(
    "runs every cleanup and preserves the original %s failure",
    async (failedStage) => {
      const order: string[] = [];
      const failure = new Error(`${failedStage} failed`);
      const laterFailure = new Error("later cleanup failed");
      const visit = (stage: string) => {
        order.push(stage);
        if (stage === failedStage) {
          throw failure;
        }
      };
      const dispatcher = createDispatcher(order);
      dispatcher.waitForIdle = async () => {
        visit("waitForIdle");
      };
      registerReplyDispatcherSettledTask(dispatcher, () => {
        visit("settledTask");
      });
      registerReplyDispatcherSettledTask(dispatcher, () => {
        order.push("laterTask");
        throw laterFailure;
      });
      registerReplyDispatcherSettledTask(dispatcher, () => {
        order.push("lastTask");
      });

      await expect(
        withReplyDispatcher({
          dispatcher,
          run: async () => {
            visit("run");
          },
          onSettled: () => {
            order.push("onSettled");
            throw laterFailure;
          },
        }),
      ).rejects.toBe(failure);

      expect(order).toEqual([
        "run",
        "markComplete",
        "waitForIdle",
        "settledTask",
        "laterTask",
        "lastTask",
        "onSettled",
      ]);
      dispatcher.waitForIdle = async () => undefined;
      await withReplyDispatcher({
        dispatcher,
        run: async () => undefined,
      });
      expect(order.filter((stage) => stage === "settledTask")).toHaveLength(1);
    },
  );

  it("composes channel and dispatcher typing-controller observers", async () => {
    const dispatcherObserver = vi.fn();
    const channelObserver = vi.fn();
    hoisted.createReplyDispatcherWithTypingMock.mockReturnValueOnce({
      dispatcher: createDispatcher([]),
      replyOptions: { onTypingController: dispatcherObserver },
      markDispatchIdle: vi.fn(),
      markRunComplete: vi.fn(),
    });
    hoisted.dispatchReplyFromConfigMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    });

    await dispatchInboundMessageWithBufferedDispatcher({
      ctx: buildTestCtx(),
      cfg: {} as OpenClawConfig,
      dispatcherOptions: { deliver: async () => undefined },
      replyOptions: { onTypingController: channelObserver },
    });

    const typingController = {} as never;
    const dispatchParams = hoisted.dispatchReplyFromConfigMock.mock.calls[0]?.[0];
    dispatchParams?.replyOptions?.onTypingController?.(typingController);
    expect(dispatcherObserver).toHaveBeenCalledWith(typingController);
    expect(channelObserver).toHaveBeenCalledWith(typingController);
  });

  it("passes runtime toolsAllow from buffered dispatch into reply resolution", async () => {
    hoisted.createReplyDispatcherWithTypingMock.mockReturnValueOnce({
      dispatcher: createDispatcher([]),
      replyOptions: {},
      markDispatchIdle: vi.fn(),
      markRunComplete: vi.fn(),
    });
    hoisted.dispatchReplyFromConfigMock.mockResolvedValueOnce({
      queuedFinal: false,
      counts: { tool: 0, block: 0, final: 0 },
    });

    await dispatchInboundMessageWithBufferedDispatcher({
      ctx: buildTestCtx(),
      cfg: {} as OpenClawConfig,
      toolsAllow: ["message"],
      dispatcherOptions: {
        deliver: async () => undefined,
      },
    });

    const params = hoisted.dispatchReplyFromConfigMock.mock.calls[0]?.[0];
    expect(params?.replyOptions?.toolsAllow).toEqual(["message"]);
  });

  it("correlates reply_payload_sending usageState with the generated run id", async () => {
    const usageState = { provider: "openai", model: "gpt-5.5" };
    const runReplyPayloadSending = vi.fn(async ({ payload }: { payload: { text?: string } }) => ({
      payload,
    }));
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn((hookName?: string) => hookName === "reply_payload_sending"),
      runMessageSending: vi.fn(async () => undefined),
      runReplyPayloadSending,
    });
    hoisted.createReplyDispatcherMock.mockReturnValueOnce(createDispatcher([]));
    hoisted.dispatchReplyFromConfigMock.mockImplementationOnce(async ({ replyOptions }) => {
      replyOptions?.onAgentRunStart?.("generated-run");
      recordReplyUsageState("generated-run", usageState);
      return { text: "ok" };
    });

    await dispatchInboundMessageWithDispatcher({
      ctx: buildTestCtx({ Surface: "telegram", SessionKey: "agent:test:session" }),
      cfg: {} as OpenClawConfig,
      dispatcherOptions: {
        deliver: async () => undefined,
      },
      replyResolver: async () => ({ text: "ok" }),
    });

    const dispatcherOptions = requireReplyDispatcherOptions();
    if (!dispatcherOptions?.beforeDeliver) {
      throw new Error("expected beforeDeliver hook");
    }

    await dispatcherOptions.beforeDeliver({ text: "original reply" }, { kind: "final" });

    expect(runReplyPayloadSending).toHaveBeenCalledWith(
      {
        payload: { text: "original reply" },
        kind: "final",
        channel: "telegram",
        sessionKey: "agent:test:session",
        runId: "generated-run",
        usageState,
      },
      {
        accountId: "acct-1",
        channelId: "threads",
        conversationId: "conv-1",
        runId: "generated-run",
      },
    );
  });

  it("runs media-aware projected modifiers once in order", async () => {
    const order: string[] = [];
    const runReplyPayloadSending = vi.fn(async ({ payload }: { payload: { text?: string } }) => {
      order.push("reply_payload_sending");
      return {
        payload: {
          ...payload,
          text: "reply rewrite",
          mediaUrls: ["media://reply.png"],
        },
      };
    });
    const runMessageSending = vi.fn(async () => {
      order.push("message_sending");
      return { content: "message rewrite" };
    });
    hoisted.deriveInboundMessageHookContextMock.mockReturnValue({
      channelId: "webchat",
      accountId: "acct-web",
      conversationId: "main",
      isGroup: false,
      from: "main",
    });
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn(
        (hookName?: string) =>
          hookName === "reply_payload_sending" || hookName === "message_sending",
      ),
      runMessageSending,
      runReplyPayloadSending,
    });
    const onSessionMetadataChanges = vi.fn();
    const beforeDeliver = await installProjectedBeforeDeliver({
      ctx: buildTestCtx({
        Surface: "webchat",
        SessionKey: "agent:test:main",
        OriginatingTo: "main",
      }),
      cfg: {} as OpenClawConfig,
      dispatcherOptions: { deliver: async () => undefined },
      onSessionMetadataChanges,
      replyOptions: { runId: "run-web" },
      replyResolver: async () => ({ text: "ok" }),
    });
    const payload = await beforeDeliver(
      setReplyPayloadMetadata({ text: "original" }, { assistantMessageIndex: 7 }),
      { kind: "final" },
    );

    expect(order).toEqual(["reply_payload_sending", "message_sending"]);
    expect(runMessageSending).toHaveBeenCalledWith(
      {
        to: "main",
        content: "reply rewrite",
        replyToId: undefined,
        threadId: undefined,
        metadata: {
          channel: "webchat",
          accountId: "acct-web",
          mediaUrls: ["media://reply.png"],
        },
      },
      {
        channelId: "webchat",
        accountId: "acct-web",
        conversationId: "main",
        sessionKey: "agent:test:main",
      },
    );
    expect(payload).toEqual({
      text: "message rewrite",
      mediaUrls: ["media://reply.png"],
    });
    expect(payload ? getReplyPayloadMetadata(payload) : undefined).toMatchObject({
      assistantMessageIndex: 7,
    });
    expect(hoisted.dispatchReplyFromConfigMock.mock.calls[0]?.[0]?.onSessionMetadataChanges).toBe(
      onSessionMetadataChanges,
    );
  });

  it("stops projected delivery before message hooks when reply hooks cancel", async () => {
    const runMessageSending = vi.fn(async () => ({ content: "unreachable" }));
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn(() => true),
      runMessageSending,
      runReplyPayloadSending: vi.fn(async () => ({ cancel: true })),
    });
    const beforeDeliver = await installProjectedBeforeDeliver();
    await expect(beforeDeliver({ text: "original" }, { kind: "final" })).resolves.toBeNull();
    expect(runMessageSending).not.toHaveBeenCalled();
  });

  it("installs reply_payload_sending hooks on prebuilt dispatchers", async () => {
    const runReplyPayloadSending = vi.fn(async ({ payload }: { payload: { text?: string } }) => ({
      payload: {
        ...payload,
        text: `${payload.text ?? ""} + installed`,
      },
    }));
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn((hookName?: string) => hookName === "reply_payload_sending"),
      runMessageSending: vi.fn(async () => undefined),
      runReplyPayloadSending,
    });
    hoisted.dispatchReplyFromConfigMock.mockResolvedValueOnce({ text: "ok" });
    const installedHooks: ReplyDispatchBeforeDeliver[] = [];
    const dispatcher = {
      ...createDispatcher([]),
      appendBeforeDeliver: vi.fn((hook: ReplyDispatchBeforeDeliver) => {
        installedHooks.push(hook);
      }),
    };

    await dispatchInboundMessage({
      ctx: buildTestCtx({ Surface: "discord", SessionKey: "agent:test:session" }),
      cfg: {} as OpenClawConfig,
      dispatcher,
      replyOptions: { runId: "run-456" },
      replyResolver: async () => ({ text: "ok" }),
    });

    expect(dispatcher.appendBeforeDeliver).toHaveBeenCalledTimes(1);
    const installedHook = installedHooks[0];
    if (!installedHook) {
      throw new Error("expected installed beforeDeliver hook");
    }
    const payload = await installedHook({ text: "prebuilt reply" }, { kind: "final" });

    expect(payload).toEqual({ text: "prebuilt reply + installed" });
    expect(runReplyPayloadSending).toHaveBeenCalledWith(
      {
        payload: { text: "prebuilt reply" },
        kind: "final",
        channel: "discord",
        sessionKey: "agent:test:session",
        runId: "run-456",
      },
      {
        accountId: "acct-1",
        channelId: "threads",
        conversationId: "conv-1",
        runId: "run-456",
      },
    );
  });

  it("composes custom beforeDeliver with reply_payload_sending hooks", async () => {
    const customBeforeDeliver = vi.fn(async (payload: { text?: string }) => ({
      text: `${payload.text ?? ""} [custom]`,
    }));
    const runMessageSending = vi.fn(async () => ({ content: "message hook" }));
    const runReplyPayloadSending = vi.fn(async ({ payload }: { payload: { text?: string } }) => ({
      payload: {
        ...payload,
        text: `${payload.text ?? ""} [plugin]`,
      },
    }));
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn(
        (hookName?: string) =>
          hookName === "message_sending" || hookName === "reply_payload_sending",
      ),
      runMessageSending,
      runReplyPayloadSending,
    });
    hoisted.createReplyDispatcherMock.mockReturnValueOnce(createDispatcher([]));
    hoisted.dispatchReplyFromConfigMock.mockResolvedValueOnce({ text: "ok" });

    await dispatchInboundMessageWithDispatcher({
      ctx: buildTestCtx({ Surface: "telegram", SessionKey: "agent:test:session" }),
      cfg: {} as OpenClawConfig,
      dispatcherOptions: {
        deliver: async () => undefined,
        beforeDeliver: customBeforeDeliver,
      },
      replyResolver: async () => ({ text: "ok" }),
    });

    const dispatcherOptions = requireReplyDispatcherOptions();
    if (!dispatcherOptions?.beforeDeliver) {
      throw new Error("expected beforeDeliver hook");
    }

    const payload = await dispatcherOptions.beforeDeliver({ text: "original" }, { kind: "final" });
    const payloadWithMetadata = await dispatcherOptions.beforeDeliver(
      setReplyPayloadMetadata({ text: "original" }, { assistantMessageIndex: 5 }),
      { kind: "block" },
    );

    expect(customBeforeDeliver).toHaveBeenCalledTimes(2);
    expect(customBeforeDeliver).toHaveBeenCalledWith({ text: "original" }, { kind: "final" });
    expect(runMessageSending).not.toHaveBeenCalled();
    expect(runReplyPayloadSending).toHaveBeenCalledTimes(2);
    expect(runReplyPayloadSending).toHaveBeenCalledWith(
      {
        payload: { text: "original [custom]" },
        kind: "final",
        channel: "telegram",
        sessionKey: "agent:test:session",
        runId: undefined,
      },
      {
        accountId: "acct-1",
        channelId: "threads",
        conversationId: "conv-1",
        runId: undefined,
      },
    );
    expect(payload).toEqual({ text: "original [custom] [plugin]" });
    expect(payloadWithMetadata ? getReplyPayloadMetadata(payloadWithMetadata) : undefined).toEqual({
      assistantMessageIndex: 5,
      deliveryHookTextEdited: true,
      deliveryHookTextEdit: {
        originalText: "original [custom]",
        appendedSuffix: " [plugin]",
      },
    });
  });

  it("marks deliveryHookTextEdited when projected message_sending replaces or clears caption text", async () => {
    const { buildProjectedInboundMessageSendingBeforeDeliver } =
      await import("../infra/outbound/deliver-hooks.js");
    const runMessageSending = vi
      .fn<(event: { content: string }) => Promise<{ content?: string } | undefined>>()
      .mockResolvedValueOnce({ content: "Published caption" })
      .mockResolvedValueOnce({ content: "" })
      .mockResolvedValueOnce({ content: "   " })
      .mockResolvedValueOnce({ content: "Draft caption" });
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn((hookName?: string) => hookName === "message_sending"),
      runMessageSending,
      runReplyPayloadSending: vi.fn(async () => undefined),
    });

    const beforeDeliver = buildProjectedInboundMessageSendingBeforeDeliver(
      buildTestCtx({ Surface: "webchat", Provider: "webchat", SessionKey: "agent:test:webchat" }),
    );
    const makeMediaPayload = () =>
      setReplyPayloadMetadata(
        { text: "Draft caption", mediaUrls: ["/tmp/proof.png"] },
        { assistantTranscriptOwned: true, assistantTranscriptIdempotencyKey: "cli:msg-hook" },
      );

    const replaced = await beforeDeliver(makeMediaPayload(), { kind: "final" });
    expect(replaced?.text).toBe("Published caption");
    expect(replaced ? getReplyPayloadMetadata(replaced)?.deliveryHookTextEdited : undefined).toBe(
      true,
    );

    const redacted = await beforeDeliver(makeMediaPayload(), { kind: "final" });
    expect(redacted?.text).toBe("");
    expect(redacted ? getReplyPayloadMetadata(redacted)?.deliveryHookTextEdited : undefined).toBe(
      true,
    );

    const whitespaceRedacted = await beforeDeliver(makeMediaPayload(), { kind: "final" });
    expect(whitespaceRedacted?.text).toBe("");
    expect(
      whitespaceRedacted
        ? getReplyPayloadMetadata(whitespaceRedacted)?.deliveryHookTextEdited
        : undefined,
    ).toBe(true);

    const echoed = await beforeDeliver(makeMediaPayload(), { kind: "final" });
    expect(echoed?.text).toBe("Draft caption");
    expect(echoed ? getReplyPayloadMetadata(echoed)?.deliveryHookTextEdited : undefined).toBe(
      undefined,
    );
  });

  it("ignores blank-to-blank caption transitions in reply_payload_sending and message_sending while honoring explicit clears and overrides", async () => {
    const { runReplyPayloadSendingHook } = await import("./reply/reply-payload-sending-hook.js");
    const { buildProjectedInboundMessageSendingBeforeDeliver } =
      await import("../infra/outbound/deliver-hooks.js");
    const { createHookRunnerWithRegistry } = await import("../plugins/hooks.test-fixtures.js");

    const runReplyCase = async (
      initialText: string | undefined,
      nextText: string | undefined,
      omitText = false,
    ) => {
      const { runner } = createHookRunnerWithRegistry([
        {
          hookName: "reply_payload_sending",
          handler: (event: unknown) => {
            const payload =
              event && typeof event === "object" && "payload" in event
                ? (event as { payload: Record<string, unknown> }).payload
                : undefined;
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
      const result = await runReplyPayloadSendingHook(
        {
          payload: {
            ...(initialText !== undefined ? { text: initialText } : {}),
            mediaUrls: ["/tmp/proof.png"],
          },
          kind: "final",
          channel: "webchat",
          sessionKey: "agent:test:webchat",
          context: { channelId: "webchat", sessionKey: "agent:test:webchat" },
        },
        runner,
      );
      return result ? getReplyPayloadMetadata(result)?.deliveryHookTextEdited : undefined;
    };

    expect(await runReplyCase("", undefined, true)).toBeUndefined();
    expect(await runReplyCase(undefined, "")).toBeUndefined();
    expect(await runReplyCase("   ", undefined, true)).toBeUndefined();
    expect(await runReplyCase("", "   ")).toBeUndefined();

    expect(await runReplyCase("Caption.", "")).toBe(true);
    expect(await runReplyCase("Caption.", undefined, true)).toBe(true);
    expect(await runReplyCase("Caption.", "   ")).toBe(true);
    expect(await runReplyCase("", "Override caption")).toBe(true);
    expect(await runReplyCase(undefined, "Override caption")).toBe(true);

    const runMessageSending = vi
      .fn<(event: { content: string }) => Promise<{ content?: string } | undefined>>()
      .mockResolvedValueOnce({ content: "  " })
      .mockResolvedValueOnce({ content: "Override caption" });
    hoisted.getGlobalHookRunnerMock.mockReturnValue({
      hasHooks: vi.fn((hookName?: string) => hookName === "message_sending"),
      runMessageSending,
      runReplyPayloadSending: vi.fn(async () => undefined),
    });
    const beforeDeliver = buildProjectedInboundMessageSendingBeforeDeliver(
      buildTestCtx({ Surface: "webchat", Provider: "webchat", SessionKey: "agent:test:webchat" }),
    );
    const blankToBlank = await beforeDeliver(
      { text: "   ", mediaUrls: ["/tmp/proof.png"] },
      { kind: "final" },
    );
    expect(
      blankToBlank ? getReplyPayloadMetadata(blankToBlank)?.deliveryHookTextEdited : undefined,
    ).toBeUndefined();

    const blankToOverride = await beforeDeliver(
      { text: "", mediaUrls: ["/tmp/proof.png"] },
      { kind: "final" },
    );
    expect(blankToOverride?.text).toBe("Override caption");
    expect(
      blankToOverride
        ? getReplyPayloadMetadata(blankToOverride)?.deliveryHookTextEdited
        : undefined,
    ).toBe(true);
  });
});
