import type { RealtimeVoiceBridgeCreateRequest } from "openclaw/plugin-sdk/realtime-voice";
import { describe, expect, it, vi } from "vitest";
import { createAgentCallsRelay } from "./realtime-agent-calls-relay.js";
import { attachAgentCallControl, createAgentCall } from "./realtime-agent-calls.js";

const { createPeer } = vi.hoisted(() => ({ createPeer: vi.fn() }));

vi.mock("./realtime-agent-calls.js", () => ({
  createAgentCall: vi.fn(),
  attachAgentCallControl: vi.fn(),
}));
vi.mock("./realtime-quicksilver-peer.runtime.js", () => ({
  OpenAIQuicksilverAudioPeer: { create: createPeer },
}));

function makeCall() {
  const answer = Promise.withResolvers<void>();
  const applyingAnswer = Promise.withResolvers<void>();
  const peer = {
    createOffer: vi.fn(async () => "audio-only offer"),
    applyAnswer: vi.fn(async () => {
      applyingAnswer.resolve();
      await answer.promise;
    }),
    sendAudio: vi.fn(),
    close: vi.fn(),
  };
  createPeer.mockResolvedValue(peer);
  vi.mocked(createAgentCall).mockResolvedValue({
    controlUrl: "wss://router.example/v1/realtime/calls/opaque/control",
    answerSdp: "audio-only answer",
  });
  const control = { sendUserMessage: vi.fn(), close: vi.fn() };
  vi.mocked(attachAgentCallControl).mockReturnValue(control);
  const request = {
    instructions: "Consult the agent for the test value.",
    providerConfig: {},
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
    onReady: vi.fn(),
    onClose: vi.fn(),
    runAgentConsult: vi.fn(),
  } satisfies RealtimeVoiceBridgeCreateRequest;
  const bridge = createAgentCallsRelay(request, {
    endpoint: "https://router.example/v1/realtime/calls",
    model: "test/voice",
    resolveApiKey: async () => "fixture-token",
  });
  return { bridge, request, peer, control, answer, applyingAnswer };
}

describe("agent WebRTC calls over the Talk gateway relay", () => {
  it.each(["answer-first", "controller-first"])(
    "forwards microphone audio only when both signaling and the agent are ready (%s)",
    async (order) => {
      const { bridge, request, peer, control, answer, applyingAnswer } = makeCall();
      const pcm = Buffer.from([8, 0]);
      const pending = bridge.connect();
      try {
        await applyingAnswer.promise;
        const callbacks = vi.mocked(attachAgentCallControl).mock.lastCall?.[0];
        expect(callbacks).toBeDefined();
        expect(callbacks?.runAgentConsult).toBe(request.runAgentConsult);
        expect(peer.applyAnswer).toHaveBeenCalledWith("audio-only answer");
        expect(createAgentCall).toHaveBeenCalledWith(
          expect.objectContaining({
            sdp: "audio-only offer",
            model: "test/voice",
            instructions: request.instructions,
          }),
        );
        if (order === "answer-first") {
          answer.resolve();
          await Promise.resolve();
        } else {
          callbacks?.onReady();
        }
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).not.toHaveBeenCalled();
        expect(request.onReady).not.toHaveBeenCalled();

        callbacks?.onReady();
        answer.resolve();
        await pending;
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).toHaveBeenCalledExactlyOnceWith(pcm);
        expect(request.onReady).toHaveBeenCalledTimes(1);

        callbacks?.onUnavailable?.();
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).toHaveBeenCalledTimes(1);
        callbacks?.onReady();
        bridge.sendAudio(pcm);
        expect(peer.sendAudio).toHaveBeenCalledTimes(2);
      } finally {
        await bridge.close();
      }
      expect(control.close).toHaveBeenCalledTimes(1);
      expect(peer.close).toHaveBeenCalledTimes(1);
      expect(request.onClose).toHaveBeenCalledExactlyOnceWith("completed");
    },
  );

  it("releases the peer and controller when the client hangs up during negotiation", async () => {
    const { bridge, request, control, peer, applyingAnswer } = makeCall();
    const pending = bridge.connect();
    await applyingAnswer.promise;
    await bridge.close();
    await expect(pending).rejects.toThrow();
    expect(control.close).toHaveBeenCalledTimes(1);
    expect(peer.close).toHaveBeenCalledTimes(1);
    expect(request.onReady).not.toHaveBeenCalled();
    expect(bridge.isConnected()).toBe(false);
  });
});
