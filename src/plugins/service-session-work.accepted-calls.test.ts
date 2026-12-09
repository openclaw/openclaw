import { expectDefined } from "@openclaw/normalization-core/expect";
import { expect, it } from "vitest";
import { createPluginRuntimeCapabilityLease } from "./capability-lease.js";
import { createEmptyPluginRegistry } from "./registry-empty.js";
import type { VoiceProviderVerification } from "./service-session-work.accepted-call.types.js";
import { createPluginServiceAcceptedCallWork } from "./service-session-work.accepted-calls.js";

type ProviderEvent = {
  callId: string;
  providerCallId: string;
  direction: "inbound";
  from: string;
};
type ProviderRequest = { verification: VoiceProviderVerification; event: ProviderEvent };

function fixture() {
  const lease = createPluginRuntimeCapabilityLease("voice-call");
  const owner = createPluginServiceAcceptedCallWork({
    pluginId: "voice-call",
    serviceId: "voicecall",
    registry: createEmptyPluginRegistry(),
    lease,
    signal: new AbortController().signal,
    isStopping: () => false,
  });
  const binding = owner.bindVoiceProvider({
    providerId: "twilio",
    verifyWebhook: (request: ProviderRequest) => request.verification,
    parseWebhookEvent: (request: ProviderRequest) => ({ events: [request.event] }),
    independentInboundAllowed: () => true,
    captureLiveCall: async () => undefined,
    captureRetainedCall: async () => undefined,
  });
  const request = (verification: VoiceProviderVerification): ProviderRequest => ({
    verification,
    event: {
      callId: "provider-call",
      providerCallId: "CA-test",
      direction: "inbound",
      from: "+15555550123",
    },
  });
  return { lease, binding, request };
}

it("keeps positive provider admission on the exact event and live request", async () => {
  const { lease, binding, request } = fixture();
  const incoming = request({ ok: true, authenticated: true, verifiedRequestKey: "verified" });
  const target = {
    identity: { callId: "actual-call", placementOperationId: "actual-placement" },
    agentId: "main",
    sessionKey: "agent:main:voice",
  };
  try {
    expect(binding.isAuthenticatedEvent(incoming.event)).toBe(false);
    await binding.withRequest(incoming, async (admitted) => {
      const event = expectDefined(admitted.parse().events[0], "parsed provider event");
      expect(binding.isAuthenticatedEvent(event)).toBe(true);
      const copiedEvent = { ...event };
      expect(binding.isAuthenticatedEvent(copiedEvent)).toBe(false);
      await expect(binding.acceptProviderCall(copiedEvent, target)).rejects.toThrow();
    });
    expect(() => binding.isAuthenticatedEvent(incoming.event)).toThrow("request closed");
    await expect(binding.acceptProviderCall(incoming.event, target)).rejects.toThrow(
      "request closed",
    );
    binding.close();
    await expect(binding.withRequest(incoming, async () => undefined)).rejects.toThrow(
      "admission closed",
    );
  } finally {
    binding.close();
    lease.revoke();
  }
});

it.each([
  { ok: true, verifiedRequestKey: "bypassed" },
  { ok: true, authenticated: false, verifiedRequestKey: "bypassed" },
  { ok: true, authenticated: true, isReplay: true, verifiedRequestKey: "replay" },
])(
  "never promotes a bypass or replay into positive provider admission: %j",
  async (verification) => {
    const { lease, binding, request } = fixture();
    try {
      await binding.withRequest(request(verification), async (admitted) => {
        const event = expectDefined(admitted.parse().events[0], "parsed provider event");
        expect(binding.isAuthenticatedEvent(event)).toBe(false);
        await expect(
          binding.acceptProviderCall(event, {
            identity: { callId: "actual-call", placementOperationId: "actual-placement" },
            agentId: "main",
            sessionKey: "agent:main:voice",
          }),
        ).rejects.toThrow();
      });
    } finally {
      binding.close();
      lease.revoke();
    }
  },
);
