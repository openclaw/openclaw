import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { HistoryEntry } from "openclaw/plugin-sdk/reply-history";
import { describe, expect, it, vi } from "vitest";
import { createRuntimeEnv, setupFeishuBroadcastTestHarness } from "./bot.broadcast.test-support.js";
import { feishuDedupeState } from "./dedup-state.js";
import type { FeishuMessageProcessingClaim } from "./dedup.js";
import type { FeishuIngressLifecycle } from "./feishu-ingress.js";

const failedFinalReceipt = {
  counts: { final: { failedBeforeSend: 1 } },
  anyVisibleDelivered: false,
};

function createIngressLifecycle() {
  return {
    abortSignal: new AbortController().signal,
    onAdopted: vi.fn(async () => {}),
    onDeferred: vi.fn(),
    onDeferredHeartbeat: vi.fn(),
    onAdoptionFinalizing: vi.fn(),
    onAbandoned: vi.fn(async () => {}),
  } satisfies FeishuIngressLifecycle;
}

function createReplayClaim(key: string): FeishuMessageProcessingClaim {
  return {
    keys: [key],
    commit: vi.fn(async () => true),
    release: vi.fn(),
  };
}

function expectClaim(claim: FeishuMessageProcessingClaim, committed: boolean) {
  expect(claim.commit).toHaveBeenCalledTimes(committed ? 1 : 0);
  expect(claim.release).toHaveBeenCalledTimes(committed ? 0 : 1);
}

function mockBroadcastClaims(key: string, redelivery = false) {
  const broadcastClaim = createReplayClaim(key);
  const susanClaim = createReplayClaim(`${key}-susan`);
  const mainClaim = createReplayClaim(`${key}-main`);
  const retryClaim = createReplayClaim(`${key}-retry`);
  const retrySusanClaim = createReplayClaim(`${key}-susan-retry`);
  const claims = new Map([
    ["broadcast", redelivery ? [broadcastClaim, retryClaim] : [broadcastClaim]],
    ["broadcast:susan", redelivery ? [susanClaim, retrySusanClaim] : [susanClaim]],
    ["broadcast:main", [mainClaim]],
  ]);
  vi.spyOn(feishuDedupeState.guard, "claim").mockImplementation(async (_messageId, options) => {
    const attempts = claims.get(options?.namespace ?? "");
    if (!attempts) {
      return { kind: "invalid" };
    }
    const handle = attempts.shift();
    return handle ? { kind: "claimed", handle } : { kind: "duplicate" };
  });
  return { broadcastClaim, susanClaim, mainClaim, retryClaim, retrySusanClaim };
}

describe("broadcast dispatch", () => {
  const {
    createBroadcastConfig,
    createBroadcastEvent,
    createReplyDispatcher,
    handleFeishuMessage,
    mockCreateFeishuReplyDispatcher,
    mockDispatchReply,
    mockGetChatInfo,
    mockResolveStorePath,
    resolvedTurnCalls,
    runtimeStub,
  } = setupFeishuBroadcastTestHarness();

  function mockActiveDispatcher(ensureNoVisibleReplyFallback = vi.fn()) {
    const dispatcher = { ...createReplyDispatcher(), ensureNoVisibleReplyFallback };
    mockCreateFeishuReplyDispatcher.mockReturnValueOnce(dispatcher);
    return { ...dispatcher.delivery, ensureNoVisibleReplyFallback };
  }

  function mockAgentReply(agent: "main" | "susan", result: unknown) {
    mockDispatchReply.mockImplementation(async ({ ctx }) =>
      String(ctx.SessionKey).startsWith(`agent:${agent}:`)
        ? result
        : { queuedFinal: false, counts: { final: 1 } },
    );
  }

  function dispatchBroadcast(
    messageId: string,
    options: Partial<Parameters<typeof handleFeishuMessage>[0]> = {},
  ) {
    return handleFeishuMessage({
      cfg: createBroadcastConfig(),
      event: createBroadcastEvent({ messageId, text: "hello @bot", botMentioned: true }),
      botOpenId: "bot-open-id",
      runtime: createRuntimeEnv(),
      ...options,
    });
  }

  it("settles observer commands without dispatching or replaying them", async () => {
    const { broadcastClaim, susanClaim, mainClaim } = mockBroadcastClaims("broadcast-command");
    const turnAdoptionLifecycle = createIngressLifecycle();
    vi.spyOn(runtimeStub.channel.commands, "shouldComputeCommandAuthorized").mockReturnValue(true);
    const cfg = createBroadcastConfig();
    cfg.channels = {
      ...cfg.channels,
      feishu: { ...cfg.channels?.feishu, allowFrom: ["ou_sender"] },
    };
    const event = createBroadcastEvent({
      messageId: "broadcast-command",
      text: "/followup next task",
      botMentioned: true,
    });
    event.sender.sender_id.open_id = "ou_sender";
    await dispatchBroadcast("broadcast-command", { cfg, event, turnAdoptionLifecycle });
    expect(mockDispatchReply).toHaveBeenCalledTimes(1);
    expectClaim(susanClaim, true);
    expectClaim(mainClaim, true);
    expectClaim(broadcastClaim, true);
    await dispatchBroadcast("broadcast-command", { cfg, event, turnAdoptionLifecycle });
    expect(mockDispatchReply).toHaveBeenCalledTimes(1);
    expect(turnAdoptionLifecycle.onAdopted).toHaveBeenCalledTimes(1);
    expect(turnAdoptionLifecycle.onAbandoned).not.toHaveBeenCalled();
  });

  it("sends no-visible-reply fallback for active broadcast failed final delivery", async () => {
    mockAgentReply("main", {
      queuedFinal: true,
      counts: { final: 1 },
      settledReceipt: failedFinalReceipt,
    });
    const { deliver: activeDeliver, ensureNoVisibleReplyFallback } = mockActiveDispatcher();
    await dispatchBroadcast("msg-broadcast-final-failed");

    expect(ensureNoVisibleReplyFallback).toHaveBeenCalledWith(
      "broadcast-dispatch-complete-no-visible-reply",
    );
    const observerDelivery = resolvedTurnCalls.find(
      (turn) => turn.admission?.kind === "observeOnly",
    )?.delivery;
    expect(observerDelivery?.deliver).not.toBe(activeDeliver);
    await expect(observerDelivery?.deliver({}, { kind: "final" })).resolves.toEqual({
      visibleReplySent: false,
    });
    expect(activeDeliver).not.toHaveBeenCalled();
  });

  it("skips no-visible-reply fallback for source-suppressed active broadcast dispatch", async () => {
    mockAgentReply("main", {
      queuedFinal: false,
      counts: { final: 0 },
      sourceReplyDeliveryMode: "message_tool_only",
      noVisibleReplyFallbackEligible: true,
    });
    const { ensureNoVisibleReplyFallback } = mockActiveDispatcher();
    await dispatchBroadcast("msg-broadcast-source-suppressed");

    expect(ensureNoVisibleReplyFallback).not.toHaveBeenCalled();
  });

  it("cross-account broadcast dedup: second account skips dispatch", async () => {
    const cfg = createBroadcastConfig(false);
    const event = createBroadcastEvent({ messageId: "msg-multi-account-dedup", text: "hello" });

    const params = { cfg, event, botOpenId: undefined };
    await dispatchBroadcast("msg-multi-account-dedup", { ...params, accountId: "account-A" });
    expect(mockDispatchReply).toHaveBeenCalledTimes(2);

    mockDispatchReply.mockClear();
    mockGetChatInfo.mockClear();

    await dispatchBroadcast("msg-multi-account-dedup", { ...params, accountId: "account-B" });
    expect(mockDispatchReply).not.toHaveBeenCalled();
    expect(mockGetChatInfo).not.toHaveBeenCalled();
  });

  it("abandons a failed broadcast claim and re-dispatches it on redelivery", async () => {
    const {
      broadcastClaim: firstClaim,
      susanClaim: firstSusanClaim,
      mainClaim,
      retryClaim,
      retrySusanClaim,
    } = mockBroadcastClaims("redelivery", true);
    mockDispatchReply
      .mockRejectedValueOnce(new Error("observer dispatch failed"))
      .mockResolvedValue({ queuedFinal: false, counts: { final: 1 } });
    const firstTransport = createIngressLifecycle();
    const cfg = createBroadcastConfig();
    cfg.broadcast = { ...cfg.broadcast, strategy: "sequential" };

    await expect(
      dispatchBroadcast("redelivery", { cfg, turnAdoptionLifecycle: firstTransport }),
    ).rejects.toThrow("observer dispatch failed");

    expect(mockDispatchReply).toHaveBeenCalledTimes(2);
    expectClaim(firstClaim, false);
    expectClaim(firstSusanClaim, false);
    expectClaim(mainClaim, true);
    expect(firstTransport.onAdopted).not.toHaveBeenCalled();
    expect(firstTransport.onAbandoned).toHaveBeenCalledTimes(1);

    mockDispatchReply.mockClear();
    const retryTransport = createIngressLifecycle();
    await dispatchBroadcast("redelivery", { cfg, turnAdoptionLifecycle: retryTransport });

    expect(mockDispatchReply).toHaveBeenCalledTimes(1);
    expect(retryTransport.onAdopted).toHaveBeenCalledTimes(1);
    expect(retryTransport.onAbandoned).not.toHaveBeenCalled();
    expectClaim(retryClaim, true);
    expectClaim(retrySusanClaim, true);
  });

  it.each([
    ["fallback-failure", "fallback send failed"],
    ["setup-failure", "session path failed"],
    ["undispatched", undefined],
  ] as const)("settles each lane independently after %s", async (failure, error) => {
    const { broadcastClaim, susanClaim, mainClaim } = mockBroadcastClaims(failure);
    const cfg = createBroadcastConfig();
    if (failure === "fallback-failure") {
      mockAgentReply("main", {
        queuedFinal: false,
        counts: { final: 0 },
        noVisibleReplyFallbackEligible: true,
      });
      mockActiveDispatcher(vi.fn().mockRejectedValue(new Error(error)));
    } else if (failure === "setup-failure") {
      cfg.broadcast = { ...cfg.broadcast, strategy: "sequential" };
      mockResolveStorePath.mockImplementation((_store, options?: { agentId?: string }) => {
        if (options?.agentId === "susan") {
          throw new Error(error);
        }
        return "/tmp/feishu-session-store.json";
      });
    } else {
      mockAgentReply("susan", { queuedFinal: false, counts: { final: 0 }, undispatched: true });
    }
    const transport = createIngressLifecycle();
    const handling = dispatchBroadcast(failure, { cfg, turnAdoptionLifecycle: transport });
    if (error) {
      await expect(handling).rejects.toThrow(error);
    } else {
      await handling;
    }
    expectClaim(susanClaim, failure === "fallback-failure");
    expectClaim(mainClaim, true);
    expectClaim(broadcastClaim, false);
    if (failure === "undispatched") {
      expect(transport.onAdopted).not.toHaveBeenCalled();
    }
    expect(transport.onAbandoned).toHaveBeenCalledTimes(1);
  });

  it("commits the shared broadcast claim only after transport adoption", async () => {
    const { broadcastClaim, susanClaim, mainClaim } = mockBroadcastClaims("adoption-order");
    const transport = createIngressLifecycle();
    const adoptionStarted = createDeferred<void>();
    const adoptionGate = createDeferred<void>();
    transport.onAdopted.mockImplementationOnce(async () => {
      adoptionStarted.resolve();
      await adoptionGate.promise;
    });

    const selected = { sender: "Alice", body: "earlier" };
    const fresh = { sender: "Bob", body: "fresh correction" };
    const chatId = createBroadcastEvent({
      messageId: "adoption-order",
      text: "hello @bot",
      botMentioned: true,
    }).message.chat_id;
    const chatHistories = new Map<string, HistoryEntry[]>([[chatId, [selected]]]);
    const handling = dispatchBroadcast("adoption-order", {
      turnAdoptionLifecycle: transport,
      chatHistories,
    });

    await adoptionStarted.promise;
    expect(transport.onAdopted).toHaveBeenCalledTimes(1);
    expect(transport.onAdoptionFinalizing).toHaveBeenCalledTimes(1);
    expect(broadcastClaim.commit).not.toHaveBeenCalled();
    expect(susanClaim.commit).toHaveBeenCalledTimes(1);
    expect(mainClaim.commit).toHaveBeenCalledTimes(1);

    chatHistories.get(chatId)!.push(fresh);
    adoptionGate.resolve();
    await handling;

    expect(broadcastClaim.commit).toHaveBeenCalledTimes(1);
    expect(transport.onAdopted.mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(broadcastClaim.commit).mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
    );
    expect(broadcastClaim.release).not.toHaveBeenCalled();
    expect(chatHistories.get(chatId)).toEqual([fresh]);
  });

  it.each(["adopted", "queue-cap-old", "queue-cap-new", "drop-failed"] as const)(
    "settles independently deferred broadcast lanes after %s",
    async (outcome) => {
      const { broadcastClaim, susanClaim, mainClaim } = mockBroadcastClaims("deferred");
      const chatHistories = new Map([
        ["oc-broadcast-group", [{ sender: "peer", body: "earlier chat", timestamp: 1 }]],
      ]);
      let deferredLifecycle: NonNullable<
        (typeof resolvedTurnCalls)[number]["replyOptions"]
      >["turnAdoptionLifecycle"];
      mockDispatchReply.mockImplementation(async ({ ctx, replyOptions }) => {
        if (String(ctx.SessionKey).startsWith("agent:susan:")) {
          deferredLifecycle = replyOptions?.turnAdoptionLifecycle;
          deferredLifecycle?.onDeferred?.();
          return { queuedFinal: false, counts: { final: 1 }, deferAdoption: true };
        }
        return { queuedFinal: false, counts: { final: 1 } };
      });
      const transport = {
        ...createIngressLifecycle(),
        onDropped: vi.fn(async () => {
          if (outcome === "drop-failed") {
            throw new Error("drop settlement failed");
          }
        }),
      };

      await dispatchBroadcast("deferred", { turnAdoptionLifecycle: transport, chatHistories });

      expect(transport.onDeferred).toHaveBeenCalledTimes(1);
      expect(transport.onAdopted).not.toHaveBeenCalled();
      deferredLifecycle?.onDeferredHeartbeat?.();
      expect(transport.onDeferredHeartbeat).toHaveBeenCalledOnce();
      expect(broadcastClaim.commit).not.toHaveBeenCalled();
      expect(mainClaim.commit).toHaveBeenCalledTimes(1);
      expect(susanClaim.commit).not.toHaveBeenCalled();

      const completion =
        outcome === "adopted"
          ? deferredLifecycle?.onAdopted()
          : deferredLifecycle?.onDropped?.(outcome === "drop-failed" ? "queue-cap-new" : outcome);
      if (outcome === "drop-failed") {
        await expect(completion).rejects.toThrow("drop settlement failed");
        expect(transport.onAbandoned).toHaveBeenCalledOnce();
      } else {
        await completion;
        expect(transport.onAbandoned).not.toHaveBeenCalled();
      }
      if (outcome !== "adopted") {
        expect(transport.onDropped).toHaveBeenCalledExactlyOnceWith(
          outcome === "drop-failed" ? "queue-cap-new" : outcome,
        );
      }
      expect(transport.onAdopted).toHaveBeenCalledTimes(outcome === "adopted" ? 1 : 0);
      expectClaim(susanClaim, outcome !== "drop-failed");
      expectClaim(broadcastClaim, outcome !== "drop-failed");
      if (outcome !== "drop-failed") {
        expect(chatHistories.get("oc-broadcast-group")).toEqual([]);
      }
    },
  );
});
