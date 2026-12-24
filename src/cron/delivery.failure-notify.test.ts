import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as channels from "../channels/plugins/registry-loaded.js";
import * as deliveryQueue from "../infra/delivery-queue-sqlite.js";
import type { InternalDeliverOutboundPayloadsParams as DeliverOutboundPayloadsParams } from "../infra/outbound/deliver-contracts.js";
import {
  OutboundDeliveryError,
  PlatformMessageNotDispatchedError,
  type OutboundDeliveryResult,
} from "../infra/outbound/deliver-types.js";
import { createChannelTestPluginBase } from "../test-utils/channel-plugins.js";
import { restoreMocksAndTimers } from "../test-utils/mock-cleanup.js";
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
  afterEach(restoreMocksAndTimers);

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

  const directRoute = {
    sessionKey: "agent:main:main",
    baseSessionKey: "agent:main:main",
    chatType: "direct",
    peer: { kind: "direct", id: "123" },
    from: "123",
    to: "123",
  } as const;

  it("sends an unrouted alert once without a link or another route lookup", async () => {
    const resolveOutboundSessionRoute = vi.fn().mockResolvedValue(null);
    vi.spyOn(channels, "getLoadedChannelPluginForRead").mockReturnValue({
      ...createChannelTestPluginBase({ id: "slack" }),
      messaging: { resolveOutboundSessionRoute },
    });
    const result = await send({
      target: { channel: "slack", to: "channel:D12345678" },
      inspectionUrl: "https://control.example.test/automations",
    });
    expect(mocks.deliverOutboundPayloads).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ status: "sent", payloads: [{ text: "Automation failed" }] });
    expect(resolveOutboundSessionRoute).not.toHaveBeenCalled();
  });

  it("delivers the report even if owner lookup fails", async () => {
    const result = await send({
      cfg: {
        commands: {
          get ownerAllowFrom(): string[] {
            throw new Error("owner lookup failed");
          },
        },
      },
      target: { channel: "telegram", to: "123" },
      transcriptRoute: directRoute,
      inspectionUrl: "https://control.example.invalid/automations",
    });
    expect(result).toMatchObject({ status: "sent", payloads: [{ text: "Automation failed" }] });
  });

  it("sends the report without a link for a Telegram owner handle guessed to be a DM", async () => {
    const id = "@newsfeed";
    const result = await send({
      cfg: { commands: { ownerAllowFrom: [`telegram:${id}`] } },
      target: { channel: "telegram", to: id },
      transcriptRoute: {
        ...directRoute,
        peer: { kind: "direct", id },
        to: `telegram:${id}`,
        recipientSessionExact: false,
      },
      inspectionUrl: "https://control.example.test/automations",
    });
    expect(result).toMatchObject({ status: "sent", payloads: [{ text: "Automation failed" }] });
  });

  it("links a workspace-qualified Slack DM to the plain user owner", async () => {
    const id = "team:T12345678:user:U12345678";
    const inspectionUrl = "https://control.example.test/automations";
    const result = await send({
      cfg: { commands: { ownerAllowFrom: ["slack:U12345678"] } },
      target: { channel: "slack", to: id },
      transcriptRoute: { ...directRoute, peer: { kind: "direct", id }, to: id },
      inspectionUrl,
    });
    expect(result).toMatchObject({
      payloads: [{ text: `Automation failed\nInspect: ${inspectionUrl}` }],
    });
  });

  it.each(["telegram", "discord", "signal"])(
    "formats the inspection link for %s",
    async (channel) => {
      const inspectionUrl = "https://control.example/chat/main/cron/job-1/run/run-1";
      await send({
        cfg: { commands: { ownerAllowFrom: ["123"] } },
        target: { channel, to: "123" },
        transcriptRoute: directRoute,
        inspectionUrl,
        payload: [{ text: "First update" }, { text: "Automation finished" }],
      });
      expect(mocks.deliverOutboundPayloads).toHaveBeenCalledWith(
        expect.objectContaining({
          payloads: [
            { text: "First update" },
            {
              text: `Automation finished\n${channel === "signal" ? `Inspect: ${inspectionUrl}` : `[Inspect run](${inspectionUrl})`}`,
            },
          ],
        }),
        capturedQueueContext,
        undefined,
      );
    },
  );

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
