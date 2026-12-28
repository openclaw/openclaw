import type { GetReplyOptions } from "openclaw/plugin-sdk/reply-runtime";
import { beforeEach, expect, it, vi } from "vitest";
import { mergeTelegramAccountConfig } from "./account-config.js";
import {
  createBot,
  createContext,
  createStatusReactionController as createReactions,
  deliverReplies,
  describeTelegramDispatch,
  dispatchReplyWithBufferedBlockDispatcher as dispatchReplyMock,
  dispatchWithContext,
} from "./bot-message-dispatch.test-harness.js";

type Lifecycle = NonNullable<GetReplyOptions["turnAdoptionLifecycle"]>;
const lifecycle = (): Lifecycle => ({
  onAdopted: vi.fn(),
  onDeferred: vi.fn(),
  onAbandoned: vi.fn(),
});

function setup() {
  const bot = createBot();
  let nextId = 1000;
  const send = deliverReplies.mockImplementation(async () => ({
    delivered: true,
    receipt: { platformMessageIds: [String(++nextId)] },
  }));
  const remove = vi.spyOn(bot.api, "deleteMessage").mockResolvedValue(true);
  const react = vi.spyOn(bot.api, "setMessageReaction").mockResolvedValue(true);
  const defer = async (
    mode: "steer" | "followup",
    context: Parameters<typeof createContext>[0] = {},
    options: {
      beforeResult?: (accepted: Lifecycle) => Promise<void>;
      result?: {
        counts?: { tool: number; block: number; final: number };
        sendPolicyDenied?: boolean;
        sourceReplyDeliveryMode?: "message_tool_only";
      };
      cfg?: Parameters<typeof dispatchWithContext>[0]["cfg"];
      lifecycle?: Lifecycle;
    } = {},
  ) => {
    let accepted: Lifecycle | undefined;
    dispatchReplyMock.mockImplementationOnce(async (params) => {
      accepted = params.replyOptions?.turnAdoptionLifecycle;
      if (accepted) {
        await options.beforeResult?.(accepted);
      }
      return {
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
        deferredToActiveRun: mode,
        ...options.result,
      };
    });
    await dispatchWithContext({
      bot,
      context: createContext(context),
      cfg: options.cfg,
      telegramCfg: mergeTelegramAccountConfig(options.cfg ?? {}, "default"),
      turnAdoptionLifecycle: options.lifecycle ?? lifecycle(),
    });
    if (!accepted) {
      throw new Error("dispatch did not receive the turn lifecycle");
    }
    return accepted;
  };
  return { send, remove, react, defer };
}

describeTelegramDispatch("queued and joined signs", () => {
  beforeEach(() => {
    vi.useRealTimers();
  });

  it("keeps one silent notice until no message in the chat is waiting", async () => {
    const { send, remove, defer } = setup();
    const first = await defer("followup");
    const second = await defer("followup");
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      replies: [{ isStatusNotice: true }],
      replyToMode: "off",
      silent: true,
      thread: { id: 777 },
    });

    await first.onAdopted();
    await first.onSettled?.();
    expect(remove).not.toHaveBeenCalled();

    await second.onSettled?.();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
    expect(remove.mock.calls[0]?.[1]).toBe(1001);

    const third = await defer("followup");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await third.onSettled?.();
  });

  it("sends the next notice only after the old one is deleted", async () => {
    const { send, remove, defer } = setup();
    let finishRemoval = (_removed: true) => {};
    remove.mockImplementationOnce(
      () =>
        new Promise<true>((resolve) => {
          finishRemoval = resolve;
        }),
    );
    const first = await defer("followup");
    await first.onAdopted();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());

    const second = await defer("followup");
    expect(send).toHaveBeenCalledOnce();
    finishRemoval(true);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await second.onAdopted();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledTimes(2));
  });

  it.each([
    ["starts later", (accepted: Lifecycle) => accepted.onAdopted()],
    ["is dropped for good", (accepted: Lifecycle) => accepted.onSettled?.()],
  ])("keeps the notice after a failed start until the message %s", async (_case, finish) => {
    const { remove, defer } = setup();
    const onAdopted = vi.fn().mockRejectedValueOnce(new Error("spool write failed"));
    const accepted = await defer("followup", {}, { lifecycle: { ...lifecycle(), onAdopted } });
    await expect(accepted.onAdopted()).rejects.toThrow("spool write failed");
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(remove).not.toHaveBeenCalled();

    await finish(accepted);
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it("shows no notice for a message that already started", async () => {
    const { send, defer } = setup();
    await defer("followup", {}, { beforeResult: async (accepted) => await accepted.onAdopted() });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ["fails", () => Promise.reject(new Error("Bad Gateway"))],
    ["is blocked by a plugin", () => Promise.resolve({ delivered: false })],
  ])("tries again with the next waiting message when a notice %s", async (_case, attempt) => {
    const { send, remove, defer } = setup();
    send.mockImplementationOnce(attempt);
    const first = await defer("followup");
    const second = await defer("followup");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));

    await first.onAdopted();
    expect(remove).not.toHaveBeenCalled();
    await second.onAdopted();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());
  });

  it("starts the queued turn even when the notice cannot be deleted", async () => {
    const { send, remove, defer } = setup();
    remove.mockRejectedValue(new Error("Bad Request: message can't be deleted"));
    const accepted = await defer("followup");
    await expect(accepted.onAdopted()).resolves.toBeUndefined();
    await vi.waitFor(() => expect(remove).toHaveBeenCalledOnce());

    const next = await defer("followup");
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    await next.onAdopted();
  });

  it("marks a joined message with one reaction and no notice", async () => {
    const { send, react, defer } = setup();
    await defer("steer", {}, { cfg: { messages: { ackReactionScope: "group-mentions" } } });
    await vi.waitFor(() => expect(react).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalled();
    expect(react.mock.calls.map((call) => call[2])).toEqual([[{ type: "emoji", emoji: "👍" }]]);
  });

  it.each([
    ["group-mentions", "all", 1],
    ["all", "group-mentions", 0],
  ] as const)(
    "uses the account's scope for a joined message (%s over %s)",
    async (account, messages, reactions) => {
      const { react, defer } = setup();
      const cfg = {
        messages: { ackReactionScope: messages },
        channels: { telegram: { accounts: { default: { ackReactionScope: account } } } },
      };
      await defer("steer", {}, { cfg });
      await vi.waitFor(() => expect(react).toHaveBeenCalledTimes(reactions));
    },
  );

  it("leaves an acknowledgement or status reaction in place", async () => {
    const { react, defer } = setup();
    const status = createReactions();
    await defer("steer", { ackReactionPromise: Promise.resolve(true) });
    await defer("steer", { statusReactionController: status });
    await vi.waitFor(() => expect(status.restoreInitial).toHaveBeenCalledOnce());
    expect(status.setError).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });

  it("marks a joined message when Telegram refused the acknowledgement", async () => {
    const { react, defer } = setup();
    await defer("steer", { ackReactionPromise: Promise.resolve(false) });
    await vi.waitFor(() => expect(react).toHaveBeenCalledOnce());
  });

  it("shows nothing for group messages the agent only reads along", async () => {
    const { send, react, defer } = setup();
    const ctxPayload = { ...createContext().ctxPayload, InboundEventKind: "room_event" as const };
    await defer("steer", { ctxPayload });
    await defer("followup", { ctxPayload });
    expect(send).not.toHaveBeenCalled();
    expect(react).not.toHaveBeenCalled();
  });

  it("still ends a failed run with the error reaction", async () => {
    const status = createReactions();
    dispatchReplyMock.mockRejectedValueOnce(new Error("model failed"));
    await dispatchWithContext({ context: createContext({ statusReactionController: status }) });
    await vi.waitFor(() => expect(status.setError).toHaveBeenCalledOnce());
  });

  it.each([{ sendPolicyDenied: true }, { sourceReplyDeliveryMode: "message_tool_only" as const }])(
    "shows nothing when the chat gets no automatic replies: %j",
    async (result) => {
      const { send, react, defer } = setup();
      await defer("followup", {}, { result });
      await defer("steer", {}, { result });
      expect(send).not.toHaveBeenCalled();
      expect(react).not.toHaveBeenCalled();
    },
  );

  it("adds no notice when the queued message already got a reply", async () => {
    const { send, defer } = setup();
    await defer("followup", {}, { result: { counts: { tool: 0, block: 0, final: 1 } } });
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    { cfg: { messages: { ackReactionScope: "off" as const } } },
    { cfg: { messages: { ackReactionScope: "group-all" as const } } },
    { cfg: { messages: { ackReactionScope: "direct" as const } }, context: { isGroup: true } },
    { cfg: { messages: { ackReaction: "" } } },
    { cfg: { channels: { telegram: { reactionLevel: "off" as const } } } },
  ])("respects disabled or excluded reactions: %j", async ({ cfg, context }) => {
    const { react, defer } = setup();
    await defer("steer", context, { cfg });
    expect(react).not.toHaveBeenCalled();
  });
});
