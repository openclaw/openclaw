import { describe, expect, it, vi } from "vitest";
import { normalizeVoiceCallConfig } from "../config.js";
import type { NormalizedEvent, WebhookContext } from "../types.js";
import { acceptRealtimeInboundRequest } from "./realtime-inbound-admission.js";

describe("acceptRealtimeInboundRequest", () => {
  it("admits an outsider only after callback event processing registers its provider call", async () => {
    const form = new URLSearchParams(
      "CallSid=CA-callback&Direction=inbound&CallStatus=ringing&From=%2B15550003333",
    );
    const request = {
      headers: {},
      rawBody: form.toString(),
      url: "https://voice.example.test/webhook",
      method: "POST",
    } satisfies WebhookContext;
    const event = {
      id: "evt-CA-callback",
      type: "call.initiated",
      callId: "CA-callback",
      providerCallId: "CA-callback",
      direction: "inbound",
      from: "+15550003333",
      to: "+15550009999",
      timestamp: Date.now(),
    } satisfies NormalizedEvent;
    const provider = {
      parseWebhookEvent: () => ({ events: [event] }),
    };
    const registered = new Set<string>();
    const manager = {
      getCallByProviderCallId: (providerCallId: string) =>
        registered.has(providerCallId) ? { callId: providerCallId } : undefined,
      admitInboundCall: () => true,
      recordInboundCapacityRejection: vi.fn(async () => {}),
    };
    const processEvents = vi.fn(async (events: NormalizedEvent[]) => {
      registered.add(events[0]?.providerCallId ?? "");
    });

    await expect(
      acceptRealtimeInboundRequest({
        request,
        form,
        verifiedRequestKey: "twilio:req:test",
        config: normalizeVoiceCallConfig({
          provider: "twilio",
          inboundPolicy: "allowlist",
          allowFrom: ["+15550001111"],
          realtime: { enabled: true },
          callbacks: { enabled: true, windowMinutes: 60 },
        }),
        manager,
        provider,
        processEvents,
      }),
    ).resolves.toBe(true);
    expect(processEvents).toHaveBeenCalledWith([event]);
  });

  it("rejects inbound requests when the manager reports no remaining call capacity", async () => {
    const form = new URLSearchParams(
      "CallSid=CA-limit&Direction=inbound&CallStatus=ringing&From=%2B15550003333",
    );
    const request = {
      headers: {},
      rawBody: form.toString(),
      url: "https://voice.example.test/webhook",
      method: "POST",
    } satisfies WebhookContext;
    const processEvents = vi.fn(async () => {});
    const recordRejection = vi.fn(async () => {});

    await expect(
      acceptRealtimeInboundRequest({
        request,
        form,
        verifiedRequestKey: "twilio:req:test",
        config: normalizeVoiceCallConfig({
          provider: "twilio",
          inboundPolicy: "open",
          realtime: { enabled: true },
        }),
        manager: {
          getCallByProviderCallId: () => undefined,
          admitInboundCall: () => false,
          recordInboundCapacityRejection: recordRejection,
        },
        provider: { parseWebhookEvent: () => ({ events: [] }) },
        processEvents,
      }),
    ).resolves.toBe(false);
    expect(processEvents).not.toHaveBeenCalled();
    expect(recordRejection).toHaveBeenCalledWith(
      expect.objectContaining({
        providerCallId: "CA-limit",
        from: "+15550003333",
      }),
    );
  });
});
