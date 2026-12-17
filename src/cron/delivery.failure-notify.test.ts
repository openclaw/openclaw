import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.public.js";
import * as deliveryQueue from "../infra/delivery-queue-sqlite.js";
import type { InternalDeliverOutboundPayloadsParams as DeliverOutboundPayloadsParams } from "../infra/outbound/deliver-contracts.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
  type OutboundDeliveryResult,
} from "../infra/outbound/deliver-types.js";
import {
  createGenericTargetTestPlugin,
  createTargetsTestRegistry,
} from "../infra/outbound/targets.test-helpers.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeJob } from "./isolated-agent.test-harness.js";

const mocks = vi.hoisted(() => ({
  deliverOutboundPayloads: vi.fn(),
  resolveAgentOutboundIdentity: vi.fn().mockReturnValue({ kind: "identity" }),
  buildOutboundSessionContext: vi.fn().mockReturnValue({ kind: "session" }),
  createOutboundSendDeps: vi.fn().mockReturnValue({ kind: "deps" }),
}));

vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: mocks.deliverOutboundPayloads,
  deliverOutboundPayloadsInternal: mocks.deliverOutboundPayloads,
}));
vi.mock("../infra/outbound/identity.js", () => ({
  resolveAgentOutboundIdentity: mocks.resolveAgentOutboundIdentity,
}));
vi.mock("../infra/outbound/session-context.js", () => ({
  buildOutboundSessionContext: mocks.buildOutboundSessionContext,
}));
vi.mock("../cli/outbound-send-deps.js", () => ({
  createOutboundSendDeps: mocks.createOutboundSendDeps,
}));

function send(overrides: Partial<Parameters<typeof sendCronAnnouncePayloadStrict>[0]> = {}) {
  return sendCronAnnouncePayloadStrict({
    deps: {},
    cfg: {},
    agentId: "main",
    jobId: "job-1",
    target: { channel: "telegram", to: "123", accountId: "bot-a", threadId: 42 },
    payload: { text: "Automation failed" },
    abortSignal: new AbortController().signal,
    ...overrides,
  });
}

describe("sendCronAnnouncePayloadStrict", () => {
  let capturedQueueContext: ReturnType<typeof deliveryQueue.captureDeliveryQueueStateContext>;
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    capturedQueueContext = deliveryQueue.captureDeliveryQueueStateContext();
    vi.spyOn(deliveryQueue, "captureDeliveryQueueStateContext").mockReturnValue(
      capturedQueueContext,
    );
    vi.spyOn(deliveryQueue, "inspectDeliveryQueueReceipt").mockResolvedValue({
      status: undefined,
      pendingEntry: null,
    });
    mocks.deliverOutboundPayloads
      .mockReset()
      .mockImplementation(
        async (params: DeliverOutboundPayloadsParams): Promise<OutboundDeliveryResult[]> => {
          const results = params.payloads.map((payload, index) => {
            params.onDeliveredPayload?.({
              text: payload.text ?? "",
              mediaUrls: payload.mediaUrls ?? (payload.mediaUrl ? [payload.mediaUrl] : []),
            });
            const result = { channel: params.channel, messageId: `notification-${index + 1}` };
            params.onPayloadDeliveryOutcome?.({ index, status: "sent", results: [result] });
            return result;
          });
          params.onDeliveryBatch?.(true);
          return results;
        },
      );
  });

  it("sends all prepared payloads under one destination-scoped intent", async () => {
    const job = makeJob({ kind: "command", argv: ["/bin/echo", "Readiness 65 today"] });
    const payloads = [
      { text: "Readiness 65 today" },
      { mediaUrl: "https://example.test/chart.png" },
    ];
    const result = await send({
      jobId: job.id,
      payload: payloads,
      completion: { job, runStartedAt: 1000, deliveryAttemptFence: null },
    });
    expect(result).toEqual({
      status: "sent",
      payloads: [
        { text: "Readiness 65 today", mediaUrls: [] },
        { text: "", mediaUrls: ["https://example.test/chart.png"] },
      ],
    });
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        channel: "telegram",
        to: "123",
        accountId: "bot-a",
        threadId: 42,
        payloads: [{ text: "Readiness 65 today" }, payloads[1]],
        bestEffort: false,
        deliveryIntentId: "cron-direct-delivery:v1:cron:job-1:1000:telegram:bot-a:123:42",
      }),
      capturedQueueContext,
      undefined,
    );
  });

  const ownerRoute = {
    sessionKey: "agent:main:fixture:direct:123",
    baseSessionKey: "agent:main:fixture:direct:123",
    peer: { kind: "direct", id: "123" },
    chatType: "direct",
    from: "fixture:123",
    to: "123",
  } as const;
  const jobId = "00000000-0000-4000-8000-000000000002";
  const publicOrigin = "https://control.example.invalid";
  const url = `${publicOrigin}/automations?job=${jobId}&run=cron%3A${jobId}%3A1000`;
  function usePlugin(plugin: ChannelPlugin) {
    const snapshot = captureActivePluginRegistrySnapshot();
    onTestFinished(() => restoreActivePluginRegistrySnapshot(snapshot));
    setActivePluginRegistry(createTargetsTestRegistry([plugin]));
  }

  it.each([
    ["telegram", "123", "123", true],
    ["telegram", "telegram:123", " telegram:123 ", true],
    ["telegram", "123", "123:topic:42", false],
    ["telegram", "123", "123:direct-topic:42", false],
    ["telegram", "123", "123:42", false],
    ["telegram", "@fixture", "@fixture:42", false],
    ["discord", "123", "user:123", true],
    ["discord", "discord:123", "user:123", true],
    ["discord", "discord:123", " <@123> ", true],
    ["discord", "discord:123", "channel:123", false],
    ["discord", "discord:123", "123", false],
  ] as const)("matches %s owner %s to destination %s: %s", async (channel, owner, to, linked) => {
    const plugins = await loadBundledPluginFacade<Record<string, ChannelPlugin>>({
      pluginId: channel,
      artifactBasename: "channel-plugin-api.js",
    });
    usePlugin(plugins[`${channel}Plugin`]!);
    await send({
      jobId,
      jobName: "Status",
      cfg: { gateway: { publicOrigin }, commands: { ownerAllowFrom: [owner] } },
      target: { channel, to },
      recordedRunAtMs: 1000,
      payload: [{ text: "First update" }, { text: "Automation finished" }],
    });
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(
      expect.objectContaining({
        payloads: [
          { text: "First update" },
          { text: `Automation finished${linked ? `\n[Inspect run](${url})` : ""}` },
        ],
      }),
      capturedQueueContext,
      undefined,
    );
  });

  it.each([
    ["user:U012345678", true],
    ["team:T987654321:user:U012345678", false],
  ] as const)("matches a Slack owner in the selected workspace: %s", async (to, linked) => {
    const { slackPlugin } = await loadBundledPluginFacade<{ slackPlugin: ChannelPlugin }>({
      pluginId: "slack",
      artifactBasename: "channel-plugin-api.js",
    });
    const messaging = slackPlugin.messaging;
    usePlugin({
      ...slackPlugin,
      messaging: {
        ...messaging,
        resolveDirectTarget: (params) => {
          const dm = messaging?.resolveDirectTarget?.(params);
          return params.accountId === "work" && dm?.kind === "direct" && !dm.to.startsWith("team:")
            ? { ...dm, to: "team:T012345678:" + dm.to }
            : dm;
        },
      },
    });
    const result = await send({
      jobId,
      cfg: { gateway: { publicOrigin }, commands: { ownerAllowFrom: ["slack:U012345678"] } },
      target: { channel: "slack", accountId: "work", to },
      recordedRunAtMs: 1000,
      payload: { text: "Report" },
    });
    expect(result).toMatchObject({
      status: "sent",
      payloads: [{ text: linked ? "Report\nInspect: " + url : "Report" }],
    });
  });

  it.each([
    "owner",
    "wrong account",
    "wildcard",
    "thread",
    "transcript thread",
    "unknown",
    "classification error",
    "missing direct resolver",
    "named thread",
    "NaN",
    "Infinity",
  ] as const)("checks inspection eligibility without suppressing delivery: %s", async (reason) => {
    const plugin = createGenericTargetTestPlugin("fixture");
    const owner = reason === "missing direct resolver" ? "123" : "person:12:34";
    const to = reason === "named thread" ? "spaces/fixture/threads/review" : owner;
    plugin.messaging = {
      inferTargetChatType: () => {
        if (reason === "classification error") {
          throw new Error("unknown recipient");
        }
        return reason === "unknown" ? undefined : "direct";
      },
      normalizeTarget: () => owner,
      resolveDirectTarget:
        reason === "missing direct resolver"
          ? undefined
          : ({ senderId }) => ({ kind: "direct", to: senderId }),
      resolveOutboundSessionRoute: ({ target }) => ({
        ...ownerRoute,
        threadId: target === "spaces/fixture/threads/review" ? "review" : undefined,
      }),
    };
    usePlugin(plugin);
    const result = await send({
      jobId,
      jobName: "Status",
      cfg: {
        gateway: { publicOrigin },
        commands: {
          ownerAllowFrom: [reason === "wildcard" ? "*" : `account:fixture:bot-a:${owner}`],
        },
      },
      target: {
        channel: "fixture",
        to,
        accountId: reason === "wrong account" ? "bot-b" : "bot-a",
        threadId: reason === "thread" ? 42 : undefined,
      },
      transcriptRoute: {
        ...ownerRoute,
        threadId: reason === "transcript thread" ? 42 : undefined,
      },
      recordedRunAtMs: reason === "NaN" ? Number.NaN : reason === "Infinity" ? Infinity : 1000,
    });
    expect(result).toMatchObject({
      status: "sent",
      payloads: [{ text: `Automation failed${reason === "owner" ? `\nInspect: ${url}` : ""}` }],
    });
  });

  it("retries a proven not-dispatched failure through the notification sender", async () => {
    vi.useFakeTimers();
    const signal = new AbortController().signal;
    const rejected = new PlatformMessageNotDispatchedError("connect ECONNREFUSED", {
      cause: Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
        syscall: "connect",
      }),
    });
    mocks.deliverOutboundPayloads.mockRejectedValueOnce(rejected);
    const result = send({ abortSignal: signal });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({
      status: "sent",
      payloads: [{ text: "Automation failed", mediaUrls: [] }],
    });
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledTimes(2);
    for (const [request] of mocks.deliverOutboundPayloads.mock.calls) {
      expect(request.abortSignal).toBe(signal);
    }
  });

  it("does not retry an uncertain platform send", async () => {
    const uncertain = Object.assign(new Error("read ECONNRESET after send"), {
      code: "ECONNRESET",
    });
    mocks.deliverOutboundPayloads.mockRejectedValueOnce(uncertain);
    await expect(send()).rejects.toThrow("read ECONNRESET after send");
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledOnce();
  });

  it("does not begin delivery after cancellation", async () => {
    await expect(
      send({ abortSignal: AbortSignal.abort(new Error("delivery deadline exceeded")) }),
    ).rejects.toThrow("delivery deadline exceeded");
    expect(mocks.deliverOutboundPayloads).not.toHaveBeenCalled();
  });

  it("reports the first recipient result before later delivery work settles", async () => {
    let releaseDelivery = () => {};
    const pendingDelivery = new Promise<void>((resolve) => {
      releaseDelivery = resolve;
    });
    let reportFirstResult = () => {};
    const firstResult = new Promise<void>((resolve) => {
      reportFirstResult = resolve;
    });
    const delivered = { channel: "telegram" as const, messageId: "delivered-first" };
    mocks.deliverOutboundPayloads.mockImplementationOnce(
      async (params: { onDeliveryResult?: (result: typeof delivered) => Promise<void> | void }) => {
        await params.onDeliveryResult?.(delivered);
        reportFirstResult();
        await pendingDelivery;
        return [delivered];
      },
    );
    const onDeliveryState = vi.fn();
    const delivery = send({
      onDeliveryState,
    });

    await firstResult;
    try {
      expect(onDeliveryState).toHaveBeenLastCalledWith("unknown");
    } finally {
      releaseDelivery();
      await expect(delivery).rejects.toThrow("could not be confirmed as delivered");
    }
    expect(onDeliveryState).toHaveBeenLastCalledWith("unknown");
  });

  it.each([
    { reason: "no_visible_result", recipientReached: false },
    { reason: "cancelled_by_message_sending_hook", recipientReached: false },
    { reason: "adapter_returned_no_identity", recipientReached: true },
  ] as const)(
    "preserves terminal $reason suppression and authoritative recipient reach",
    async ({ reason, recipientReached }) => {
      mocks.deliverOutboundPayloads.mockImplementationOnce(
        async (params: { onPayloadDeliveryOutcome?: (outcome: unknown) => void }) => {
          if (reason !== "no_visible_result") {
            params.onPayloadDeliveryOutcome?.({ index: 0, status: "suppressed", reason });
          }
          return [];
        },
      );
      const onDeliveryState = vi.fn();

      const result = await send({
        payload: { text: "Scheduled result" },
        onDeliveryState,
      });

      expect(result).toEqual({ status: "suppressed", reason });
      expect(onDeliveryState).toHaveBeenCalledExactlyOnceWith(
        recipientReached ? "unknown" : "not-delivered",
      );
      expect(mocks.deliverOutboundPayloads).toHaveBeenCalledOnce();
    },
  );

  it.each(["raw-partial", "wrapped-partial", "failed-after-send"] as const)(
    "preserves recipient-reached evidence across a %s failure",
    async (failureKind) => {
      const rejectedChunk = new PlatformMessageNotDispatchedError(
        "second chunk was never dispatched",
        {
          cause: Object.assign(new Error("connect ECONNREFUSED"), {
            code: "ECONNREFUSED",
            syscall: "connect",
          }),
        },
      );
      const firstChunk = { channel: "telegram" as const, messageId: "already-delivered" };
      const deliveryError =
        failureKind === "wrapped-partial"
          ? new OutboundDeliveryError("delivery failed after the first chunk", {
              cause: rejectedChunk,
              results: [firstChunk],
              stage: "platform_send",
            })
          : rejectedChunk;
      mocks.deliverOutboundPayloads.mockImplementationOnce(
        async (params: { onPayloadDeliveryOutcome?: (outcome: unknown) => void }) => {
          if (failureKind === "wrapped-partial") {
            throw deliveryError;
          }
          params.onPayloadDeliveryOutcome?.({
            index: 0,
            status: "failed",
            error: deliveryError,
            sentBeforeError: true,
            stage: "platform_send",
          });
          return failureKind === "raw-partial" ? [firstChunk] : [];
        },
      );
      const onDeliveryState = vi.fn();

      await expect(
        send({
          onDeliveryState,
        }),
      ).rejects.toThrow(deliveryError.message);

      expect(onDeliveryState).toHaveBeenLastCalledWith("unknown");
      expect(mocks.deliverOutboundPayloads).toHaveBeenCalledOnce();
    },
  );
});
