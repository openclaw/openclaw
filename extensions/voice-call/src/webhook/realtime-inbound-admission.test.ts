import { describe, expect, it, vi } from "vitest";
import { normalizeVoiceCallConfig } from "../config.js";
import type { NormalizedEvent, WebhookContext } from "../types.js";
import {
  acceptRealtimeInboundRequest,
  getRealtimePlivoParams,
} from "./realtime-inbound-admission.js";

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
});

describe("getRealtimePlivoParams", () => {
  const ctx = (query: Record<string, string>, rawBody: string): WebhookContext => ({
    headers: {},
    rawBody,
    url: "https://example.com/voice/webhook",
    method: "POST",
    query,
  });

  it("returns the form for a live answer fetch", () => {
    const form = getRealtimePlivoParams(
      ctx(
        { provider: "plivo", flow: "answer" },
        "CallUUID=uuid-1&CallStatus=in-progress&Direction=inbound",
      ),
    );
    expect(form?.get("CallUUID")).toBe("uuid-1");
  });

  it("skips status callbacks, transfer flows, and finished calls", () => {
    expect(getRealtimePlivoParams(ctx({ flow: "hangup" }, "CallUUID=uuid-1"))).toBeNull();
    expect(getRealtimePlivoParams(ctx({ flow: "xml-speak" }, "CallUUID=uuid-1"))).toBeNull();
    expect(
      getRealtimePlivoParams(ctx({ flow: "answer" }, "CallUUID=uuid-1&CallStatus=completed")),
    ).toBeNull();
  });

  it("accepts an inbound answer request sent to the plain webhook URL", () => {
    const form = getRealtimePlivoParams(
      ctx({}, "CallUUID=uuid-2&CallStatus=ringing&Direction=inbound&Event=StartApp"),
    );
    expect(form?.get("CallUUID")).toBe("uuid-2");
  });

  it("keeps flow-less hangup, outbound and digit requests on the classic path", () => {
    expect(
      getRealtimePlivoParams(
        ctx({}, "CallUUID=uuid-2&CallStatus=completed&Direction=inbound&Event=Hangup"),
      ),
    ).toBeNull();
    expect(
      getRealtimePlivoParams(
        ctx({}, "CallUUID=uuid-2&CallStatus=in-progress&Direction=outbound&Event=StartApp"),
      ),
    ).toBeNull();
    expect(
      getRealtimePlivoParams(ctx({}, "CallUUID=uuid-2&Direction=inbound&Event=StartApp&Digits=1")),
    ).toBeNull();
    expect(
      getRealtimePlivoParams(
        ctx({}, "CallUUID=uuid-2&CallStatus=completed&Direction=inbound&Event=StartApp"),
      ),
    ).toBeNull();
  });
});
