import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, raceWithTimeoutResult } from "../../../test/helpers/promise.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { createAcpDispatchDeliveryCoordinator } from "./dispatch-acp-delivery.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import type { ReplyDispatcher } from "./reply-dispatcher.types.js";
import { buildTestCtx } from "./test-ctx.js";
import {
  createAcpTestConfig,
  createAcpTestReplyDispatcher as createDispatcher,
} from "./test-fixtures/acp-runtime.js";

const deliveryMocks = vi.hoisted(() => ({
  routeReply: vi.fn<typeof import("./route-reply.js").routeReply>(),
  legacyVisibility: false,
}));

vi.mock("../../tts/tts.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts.runtime.js")>()),
  maybeApplyTtsToPayload: async ({ payload }: { payload: unknown }) => payload,
}));

vi.mock("./route-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./route-reply.js")>()),
  routeReply: deliveryMocks.routeReply,
}));

vi.mock("../../channels/plugins/index.js", async (importOriginal) => {
  const visibleBlock = ({ kind, text }: { kind: string; text?: string }) =>
    kind === "block" && typeof text === "string" && text.trim().length > 0;
  return {
    ...(await importOriginal<typeof import("../../channels/plugins/index.js")>()),
    normalizeChannelId: (channelId?: string | null) => channelId?.trim().toLowerCase() || null,
    getChannelPlugin: (channelId: string) => {
      if (channelId !== "visiblechat") {
        return undefined;
      }
      return {
        config: { listAccountIds: () => ["default"], resolveAccount: () => ({}) },
        outbound: deliveryMocks.legacyVisibility
          ? { shouldTreatRoutedTextAsVisible: visibleBlock }
          : { shouldTreatDeliveredTextAsVisible: visibleBlock },
      };
    },
  };
});

vi.mock("../../infra/outbound/message-action-runner.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../infra/outbound/message-action-runner.js")>()),
  runMessageAction: async () => ({ ok: true }),
}));

function createCoordinator(
  overrides: Partial<Parameters<typeof createAcpDispatchDeliveryCoordinator>[0]> = {},
) {
  return createAcpDispatchDeliveryCoordinator({
    preparedTtsPreferences: {},
    cfg: createAcpTestConfig(),
    ctx: buildTestCtx({
      Provider: "visiblechat",
      Surface: "visiblechat",
      SessionKey: "agent:codex-acp:session-1",
    }),
    dispatcher: createDispatcher(),
    inboundAudio: false,
    shouldRouteToOriginating: false,
    ...overrides,
  });
}

function createRoutedCoordinator(overrides: Parameters<typeof createCoordinator>[0] = {}) {
  return createCoordinator({
    shouldRouteToOriginating: true,
    originatingChannel: "visiblechat",
    originatingTo: "channel:thread-1",
    ...overrides,
  });
}

describe("createAcpDispatchDeliveryCoordinator", () => {
  beforeEach(() => {
    deliveryMocks.routeReply.mockClear();
    deliveryMocks.routeReply.mockResolvedValue({
      ok: true,
      delivered: true,
      messageId: "mock-message",
    });
    deliveryMocks.legacyVisibility = false;
  });

  it("keeps canonical ACP text after an outbound hook rewrites the payload", async () => {
    const delivered: unknown[] = [];
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        delivered.push(payload);
      },
    });
    dispatcher.appendBeforeDeliver?.((payload) => ({ ...payload, text: "transport rewrite" }));
    const coordinator = await createCoordinator({
      dispatcher,
    });

    await expect(
      coordinator.deliver("block", { text: "canonical runtime text" }, { skipTts: true }),
    ).resolves.toBe(true);
    await dispatcher.waitForIdle();

    expect(delivered).toEqual([{ text: "transport rewrite" }]);
    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe(
      "canonical runtime text",
    );
  });

  it("waits for pending direct block delivery before resolving tool delivery", async () => {
    const delivered: unknown[] = [];
    const { resolve: markDeliveryStarted, promise: deliveryStarted } = createDeferred();
    const { resolve: releaseDelivery, promise: deliveryGate } = createDeferred();
    const dispatcher = createReplyDispatcher({
      deliver: async (payload) => {
        delivered.push(payload);
        markDeliveryStarted?.();
        await deliveryGate;
      },
    });
    const coordinator = await createCoordinator({
      dispatcher,
    });

    await expect(coordinator.deliver("block", { text: "hello" }, { skipTts: true })).resolves.toBe(
      true,
    );
    await deliveryStarted;

    let toolDeliverySettled = false;
    const toolDeliveryPromise = coordinator
      .deliver("tool", { text: "tool result" }, { skipTts: true })
      .then((result) => {
        toolDeliverySettled = true;
        return result;
      });

    await Promise.resolve();

    expect(delivered).toEqual([{ text: "hello" }]);
    expect(toolDeliverySettled).toBe(false);

    releaseDelivery?.();
    await expect(toolDeliveryPromise).resolves.toBe(true);
    expect(toolDeliverySettled).toBe(true);
    expect(delivered).toEqual([{ text: "hello" }, { text: "tool result" }]);
  });

  it("strips split TTS directives from visible ACP block delivery", async () => {
    const dispatcher = createReplyDispatcher({ deliver: async () => {} });
    vi.spyOn(dispatcher, "sendBlockReply");
    const coordinator = await createCoordinator({
      cfg: createAcpTestConfig({
        tts: { enabled: true },
      }),
      dispatcher,
    });

    await coordinator.deliver("block", { text: "Intro [[tts:te" }, { skipTts: true });
    await coordinator.deliver(
      "block",
      { text: "xt]]hidden[[/tts:text]] visible" },
      { skipTts: true },
    );

    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(1, { text: "Intro " });
    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(2, { text: " visible" });
    expect(coordinator.getAccumulatedVisibleBlockText()).toBe("Intro  visible");
    expect(coordinator.getAccumulatedBlockTtsText()).toBe(
      "Intro [[tts:text]]hidden[[/tts:text]] visible",
    );
  });

  it.each([
    { chunks: ["~", "\n~~note"], expected: "~\n~~note" },
    { chunks: ["~", "~", "~lang"], expected: "~~~lang" },
    { chunks: ["~", "~", "note"], expected: "~\n~\nnote" },
  ])(
    "preserves fence line boundaries in final ACP speech: $chunks",
    async ({ chunks, expected }) => {
      const coordinator = await createCoordinator({
        cfg: createAcpTestConfig({ tts: { enabled: true } }),
      });
      for (const text of chunks) {
        await coordinator.deliver("block", { text }, { skipTts: true });
      }
      expect(coordinator.getAccumulatedBlockTtsText()).toBe(expected);
    },
  );

  it("keeps status notices out of ACP block TTS accumulation", async () => {
    const dispatcher = createDispatcher();
    const coordinator = await createCoordinator({
      cfg: createAcpTestConfig({
        tts: { enabled: true },
      }),
      dispatcher,
    });

    await coordinator.deliver("block", {
      text: "Model Fallback: openai/gpt-5.5",
      isFallbackNotice: true,
    });
    await coordinator.deliver("block", { text: "Visible answer" });

    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(1, {
      text: "Model Fallback: openai/gpt-5.5",
      isFallbackNotice: true,
    });
    expect(dispatcher.sendBlockReply).toHaveBeenNthCalledWith(2, { text: "Visible answer" });
    expect(coordinator.getAccumulatedTranscriptText()).toBe("Visible answer");
    expect(coordinator.getAccumulatedBlockTtsText()).toBe("Visible answer");
  });

  it("keeps final fallback notices out of ACP transcript accumulation", async () => {
    const dispatcher = createDispatcher();
    const coordinator = await createCoordinator({
      dispatcher,
    });

    const delivered = await coordinator.deliver("final", {
      text: "Model Fallback: openai/gpt-5.5",
      isFallbackNotice: true,
    });

    expect(delivered).toBe(true);
    expect(dispatcher.sendFinalReply).toHaveBeenCalledWith({
      text: "Model Fallback: openai/gpt-5.5",
      isFallbackNotice: true,
    });
    expect(coordinator.getAccumulatedTranscriptText()).toBe("");
  });

  it("honors the legacy routed visibility hook name for plugin compatibility", async () => {
    deliveryMocks.legacyVisibility = true;
    const coordinator = await createCoordinator();

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    await coordinator.settleVisibleText();

    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
  });

  it("tracks failed visible block delivery separately", async () => {
    const dispatcher: ReplyDispatcher = {
      sendToolResult: vi.fn(() => true),
      sendBlockReply: vi.fn(() => false),
      sendFinalReply: vi.fn(() => true),
      waitForIdle: vi.fn(async () => {}),
      getQueuedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
      getFailedCounts: vi.fn(() => ({ tool: 0, block: 0, final: 0 })),
      markComplete: vi.fn(),
    };
    const coordinator = await createCoordinator({
      dispatcher,
    });

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });

    expect(coordinator.hasDeliveredVisibleText()).toBe(false);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(true);
  });

  it("does not block delivery when reply lifecycle startup hangs", async () => {
    const onReplyStart = vi.fn(async () => await new Promise<void>(() => {}));
    const coordinator = await createCoordinator({ onReplyStart });

    const delivered = await raceWithTimeoutResult(
      coordinator.deliver("final", { text: "hello" }).then(() => "delivered"),
      50,
      "timed-out",
    );

    expect(delivered).toBe("delivered");
    expect(onReplyStart).toHaveBeenCalledTimes(1);
  });

  it("does not fire onReplyStart when reply lifecycle is suppressed", async () => {
    const onReplyStart = vi.fn(async () => {});
    const dispatcher = createDispatcher();
    const coordinator = await createCoordinator({
      dispatcher,
      suppressUserDelivery: true,
      suppressReplyLifecycle: true,
      onReplyStart,
    });

    await coordinator.startReplyLifecycle();
    const delivered = await coordinator.deliver("final", { text: "hello" });

    expect(delivered).toBe(false);
    expect(onReplyStart).not.toHaveBeenCalled();
  });

  it("routes ACP replies through the configured default account when AccountId is omitted", async () => {
    const coordinator = await createRoutedCoordinator({
      cfg: createAcpTestConfig({ channels: { visiblechat: { defaultAccount: "work" } } }),
    });
    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });
    expect(deliveryMocks.routeReply).toHaveBeenCalledTimes(1);
    const [routeParams] = expectDefined(deliveryMocks.routeReply.mock.calls[0], "route call");
    expect(routeParams.channel).toBe("visiblechat");
    expect(routeParams.to).toBe("channel:thread-1");
    expect(routeParams.accountId).toBe("work");
  });

  it("mirrors routed ACP replies into the target ACP session", async () => {
    const coordinator = await createRoutedCoordinator({
      ctx: buildTestCtx({
        Provider: "visiblechat",
        Surface: "visiblechat",
        SessionKey: "agent:main:main",
      }),
      sessionKey: "agent:claude:acp:spawned",
    });

    await coordinator.deliver("block", { text: "hello" }, { skipTts: true });

    expect(deliveryMocks.routeReply).toHaveBeenCalledTimes(1);
    const [routeParams] = expectDefined(deliveryMocks.routeReply.mock.calls[0], "route call");
    expect(routeParams.sessionKey).toBe("agent:claude:acp:spawned");
    expect(routeParams.policySessionKey).toBe("agent:main:main");
  });

  it("passes caller cancellation through routed ACP delivery", async () => {
    const controller = new AbortController();
    controller.abort();
    deliveryMocks.routeReply.mockImplementationOnce(async (paramsUnknown: unknown) => {
      const params = paramsUnknown as { abortSignal?: AbortSignal };
      return params.abortSignal?.aborted
        ? {
            ok: false,
            delivered: false,
            error: "Reply routing aborted",
            cause: new PlatformMessageNotDispatchedError("Reply routing aborted", {
              cause: undefined,
            }),
          }
        : { ok: true, delivered: true, messageId: "unexpected" };
    });
    const coordinator = await createRoutedCoordinator({
      abortSignal: controller.signal,
    });

    await expect(coordinator.deliver("final", { text: "late" })).resolves.toBe(false);

    const [routeParams] = expectDefined(deliveryMocks.routeReply.mock.calls[0], "route call");
    expect(routeParams.abortSignal).toBe(controller.signal);
    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe("");
  });

  it("treats hook-suppressed routed ACP block text as handled", async () => {
    deliveryMocks.routeReply.mockResolvedValueOnce({
      ok: true,
      delivered: false,
      suppressed: true,
    });
    const coordinator = await createRoutedCoordinator();

    const delivered = await coordinator.deliver("block", { text: "hello" }, { skipTts: true });

    expect(delivered).toBe(true);
    expect(coordinator.hasDeliveredVisibleText()).toBe(true);
    expect(coordinator.hasFailedVisibleTextDelivery()).toBe(false);
    expect(coordinator.applyRoutedCounts({ tool: 0, block: 0, final: 0 }).block).toBe(0);
    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe("");
  });

  it("keeps the newline join across a marked source boundary", async () => {
    const coordinator = await createCoordinator();
    coordinator.appendSourceText("Let me check.");
    coordinator.markSourceBoundary();
    coordinator.appendSourceText("Done.");

    await coordinator.deliver("block", { text: "Let me check." }, { skipTts: true });
    await coordinator.deliver("block", { text: "Done." }, { skipTts: true });

    expect(coordinator.getAccumulatedTranscriptText()).toBe("Let me check.\nDone.");
  });

  it("does not restore an undelivered block from the runtime stream", async () => {
    deliveryMocks.routeReply
      .mockResolvedValueOnce({ ok: true, delivered: true, messageId: "first" })
      .mockResolvedValueOnce({ ok: true, delivered: false, suppressed: true });
    const coordinator = await createRoutedCoordinator();
    coordinator.appendSourceText("One. Two. Three.");

    for (const text of ["One. ", "Two. ", "Three."]) {
      await coordinator.deliver("block", { text }, { skipTts: true });
    }

    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe(
      "One.\nThree.",
    );
  });

  it("does not take a separator from inside an undelivered block", async () => {
    deliveryMocks.routeReply
      .mockResolvedValueOnce({ ok: true, delivered: true, messageId: "first" })
      .mockResolvedValueOnce({ ok: true, delivered: false, suppressed: true });
    const coordinator = await createRoutedCoordinator();
    coordinator.appendSourceText("One. Three. Four. Three.");

    for (const text of ["One. ", "Three. Four. ", "Three."]) {
      await coordinator.deliver("block", { text }, { skipTts: true });
    }

    await expect(coordinator.resolveAccumulatedDeliveredTranscriptText()).resolves.toBe(
      "One.\nThree.",
    );
  });

  it("does not take a separator from inside a block dropped as a duplicate", async () => {
    const coordinator = await createCoordinator();
    coordinator.appendSourceText("Repeat. Extra. Repeat. Extra. Repeat.");

    await coordinator.deliver("block", { text: "Repeat. Extra. " }, { skipTts: true });
    await coordinator.deliver("block", { text: "Repeat." }, { skipTts: true });

    expect(coordinator.getAccumulatedTranscriptText()).toBe("Repeat. Extra.\nRepeat.");
  });

  it("keeps the position of a block that extends an earlier one", async () => {
    const coordinator = await createCoordinator();
    coordinator.appendSourceText("Check. Next. Check. Done. End.");

    for (const text of ["Check. ", "Next. ", "Check. Done. ", "End."]) {
      await coordinator.deliver("block", { text }, { skipTts: true });
    }

    expect(coordinator.getAccumulatedTranscriptText()).toBe("Check. Next. Check. Done. End.");
  });

  it("locates a block that spans a tool boundary", async () => {
    const coordinator = await createCoordinator();
    coordinator.appendSourceText("Working");
    coordinator.markSourceBoundary();
    coordinator.appendSourceText(" already. Done.");

    await coordinator.deliver("block", { text: "Working already. " }, { skipTts: true });
    await coordinator.deliver("block", { text: "Done." }, { skipTts: true });

    expect(coordinator.getAccumulatedTranscriptText()).toBe("Working already. Done.");
  });

  it("stops capturing the runtime stream at the ACP output limit", async () => {
    const coordinator = await createCoordinator();
    coordinator.appendSourceText("x".repeat(23_999));
    coordinator.appendSourceText("One. Two.");

    await coordinator.deliver("block", { text: "One. " }, { skipTts: true });
    await coordinator.deliver("block", { text: "Two." }, { skipTts: true });

    expect(coordinator.getAccumulatedTranscriptText()).toBe("One.\nTwo.");
  });

  it("does not spend the capture limit on tool boundaries", async () => {
    const coordinator = await createCoordinator();
    coordinator.markSourceBoundary();
    coordinator.appendSourceText("x".repeat(23_988));
    coordinator.appendSourceText("Ready. Done.");

    await coordinator.deliver("block", { text: "Ready. " }, { skipTts: true });
    await coordinator.deliver("block", { text: "Done." }, { skipTts: true });

    expect(coordinator.getAccumulatedTranscriptText()).toBe("Ready. Done.");
  });
});
