import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  calculateMulawRms,
  type RealtimeVoiceBridgeCreateRequest as BridgeRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import { beforeEach, expect, it, vi } from "vitest";
import { buildGoogleRealtimeVoiceProvider } from "../../../google/realtime-voice-provider.js";
import { createGatewayHarness } from "../../../openai/realtime-quicksilver-gateway.test-support.js";
import { emitSideband } from "../../../openai/realtime-quicksilver.test-helpers.js";
import type { CallRecord } from "../types.js";
import { makeCall, makeHandler } from "./realtime-call-control.test-helpers.js";
import { flushCarrier, openCall, sendFrames } from "./realtime-call-playback.test-helpers.js";

type GoogleConnect = {
  callbacks: {
    onopen?: () => void;
    onmessage: (message: {
      setupComplete?: object;
      serverContent?: Record<string, unknown>;
    }) => void;
  };
};
const google = vi.hoisted(() => ({
  connect: vi.fn(async ({ callbacks }: GoogleConnect) => {
    callbacks.onopen?.();
    callbacks.onmessage({ setupComplete: {} });
    return {
      close: vi.fn(),
      sendRealtimeInput: vi.fn(),
      sendClientContent: vi.fn(),
      sendToolResponse: vi.fn(),
    };
  }),
}));
vi.mock("../../../google/google-genai-runtime.js", () => ({
  createGoogleGenAI: () => ({ live: { connect: google.connect } }),
}));
beforeEach(() => {
  google.connect.mockClear();
});

function pcm(ms = 100) {
  const audio = Buffer.alloc(48 * ms);
  for (let offset = 0; offset < audio.length; offset += 2) {
    audio.writeInt16LE(12_000, offset);
  }
  return audio;
}
function makeNativeBridge(request: BridgeRequest) {
  const ready = createDeferred<void>();
  const outcomes = vi.fn<NonNullable<BridgeRequest["onResponseDone"]>>();
  const native: ReturnType<typeof createGatewayHarness> = createGatewayHarness({
    ...request,
    onReady: () => {
      request.onReady?.();
      ready.resolve();
    },
    onResponseDone: (outcome) => {
      outcomes(outcome);
      request.onResponseDone?.(outcome);
    },
    onError: (error) => {
      ready.reject(error);
      request.onError?.(error);
    },
    onSend: (event) => {
      if (event.type === "session.start") {
        queueMicrotask(() =>
          emitSideband(native.getSocket(), { type: "session.started", session: {} }),
        );
      } else if (event.type === "session.close") {
        queueMicrotask(() =>
          emitSideband(native.getSocket(), { type: "session.closed", reason: "close_requested" }),
        );
      }
    },
  });
  return {
    ...native,
    ready: ready.promise,
    outcomes,
    requested: vi.spyOn(native.bridge, "triggerGreeting"),
    audio: () =>
      emitSideband(native.getSocket(), {
        type: "session.output_audio.delta",
        delta: pcm().toString("base64"),
      }),
  };
}
async function nativeCall(call: CallRecord = makeCall("CA-native")) {
  const first = createDeferred<ReturnType<typeof makeNativeBridge>>();
  const replacement = createDeferred<ReturnType<typeof makeNativeBridge>>();
  let created = false;
  const fixture = makeHandler({
    call,
    nativeConsult: true,
    idleHangupMs: 1_000,
    createBridge: (request) => {
      const native = makeNativeBridge(request);
      (created ? replacement : first).resolve(native);
      created = true;
      return native.bridge;
    },
  });
  const carrier = await openCall(call, fixture.handler);
  const native = await first.promise;
  await native.ready;
  await flushCarrier(carrier.ws);
  vi.useFakeTimers();
  await sendFrames(carrier.ws, 1);
  return { ...fixture, ...carrier, call, native, replacement: replacement.promise };
}
async function googleCall() {
  const ready = createDeferred<void>();
  const outcomes = vi.fn<NonNullable<BridgeRequest["onResponseDone"]>>();
  const transcripts = vi.fn<NonNullable<BridgeRequest["onTranscript"]>>();
  const requested = vi.fn<(instructions?: string) => void>();
  const provider = buildGoogleRealtimeVoiceProvider();
  const call = makeCall("CA-google");
  const fixture = makeHandler({
    call,
    idleHangupMs: 1_000,
    createBridge: (request) => {
      const bridge = provider.createBridge({
        ...request,
        providerConfig: { apiKey: "fixture-key", model: "gemini-4-live" },
        onReady: () => {
          request.onReady?.();
          ready.resolve();
        },
        onResponseDone: (outcome) => {
          outcomes(outcome);
          request.onResponseDone?.(outcome);
        },
        onTranscript: (...args) => {
          transcripts(...args);
          request.onTranscript?.(...args);
        },
      });
      requested.mockImplementation(
        expectDefined(bridge.triggerGreeting?.bind(bridge), "Google greeting"),
      );
      bridge.triggerGreeting = requested;
      return bridge;
    },
  });
  const carrier = await openCall(call, fixture.handler);
  await ready.promise;
  await flushCarrier(carrier.ws);
  const connection = expectDefined(google.connect.mock.calls.at(-1)?.[0], "Google SDK connection");
  const receive = (serverContent: Record<string, unknown>) =>
    connection.callbacks.onmessage({ serverContent });
  vi.useFakeTimers();
  await sendFrames(carrier.ws, 1);
  return {
    ...fixture,
    ...carrier,
    receive,
    outcomes,
    transcripts,
    requested,
    audio: () =>
      receive({
        modelTurn: {
          parts: [
            { inlineData: { data: pcm().toString("base64"), mimeType: "audio/pcm;rate=24000" } },
          ],
        },
      }),
  };
}

it.each(["check-in", "voicemail"] as const)(
  "settles native GPT-Live %s without fabricating response completion",
  async (purpose) => {
    const call = makeCall("CA-native", {
      direction: purpose === "voicemail" ? "outbound" : "inbound",
      metadata:
        purpose === "voicemail"
          ? { voicemailManagedByHost: true, answeredBy: "machine_end_beep" }
          : {},
    });
    const fixture = await nativeCall(call);
    const settled = vi.fn();
    if (purpose === "voicemail") {
      void fixture.handler.playVoicemail(call.callId, "Leave the requested message")?.then(
        () => settled("done"),
        () => settled("failed"),
      );
    } else {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(fixture.native.requested).toHaveBeenCalledOnce();
    fixture.native.audio();
    await vi.advanceTimersByTimeAsync(1_700);
    await flushCarrier(fixture.ws);
    expect(calculateMulawRms(Buffer.concat(fixture.receivedAudio))).toBeGreaterThan(0.035);
    expect(fixture.native.outcomes).not.toHaveBeenCalled();
    if (purpose === "voicemail") {
      expect(settled).toHaveBeenCalledExactlyOnceWith("done");
    } else {
      await fixture.acknowledgePlayback();
      await vi.advanceTimersByTimeAsync(999);
      expect(fixture.endCall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(fixture.endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
      expect(fixture.native.requested).toHaveBeenCalledOnce();
    }
  },
);
it("conservatively replays native check-ins after quiet and carrier acknowledgement", async () => {
  const fixture = await nativeCall();
  await vi.advanceTimersByTimeAsync(1_000);
  fixture.native.audio();
  await vi.advanceTimersByTimeAsync(1_700);
  await fixture.acknowledgePlayback();
  expect(fixture.native.outcomes).not.toHaveBeenCalled();
  const now = Date.now();
  vi.useRealTimers();
  const next = await openCall(fixture.call, fixture.handler);
  const replacement = await fixture.replacement;
  await replacement.ready;
  await flushCarrier(next.ws);
  vi.useFakeTimers({ now });
  expect(replacement.requested).toHaveBeenCalledOnce();
  replacement.audio();
  await vi.advanceTimersByTimeAsync(1_700);
  await next.acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(999);
  expect(fixture.endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(replacement.outcomes).not.toHaveBeenCalled();
});
it("invalidates a native quiet mark when more audible output arrives before its acknowledgement", async () => {
  const fixture = await nativeCall();
  await vi.advanceTimersByTimeAsync(1_000);
  fixture.native.audio();
  await vi.advanceTimersByTimeAsync(1_700);
  fixture.native.audio();
  await fixture.acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(700);
  await fixture.acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(999);
  expect(fixture.endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(fixture.native.requested).toHaveBeenCalledOnce();
});
it("settles Google interruption without a caller transcript or another unanswered question", async () => {
  const fixture = await googleCall();
  await vi.advanceTimersByTimeAsync(1_000);
  fixture.audio();
  await vi.advanceTimersByTimeAsync(100);
  await flushCarrier(fixture.ws);
  expect(calculateMulawRms(Buffer.concat(fixture.receivedAudio))).toBeGreaterThan(0.035);
  fixture.receive({ interrupted: true });
  fixture.receive({ turnComplete: true });
  expect(fixture.outcomes).toHaveBeenCalledWith({ status: "cancelled" });
  expect(fixture.transcripts).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(999);
  expect(fixture.endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(fixture.requested).toHaveBeenCalledOnce();
});
it("keeps Google's original no-audio deadline when a silent check-in is interrupted", async () => {
  const fixture = await googleCall();
  await vi.advanceTimersByTimeAsync(1_000);
  for (let second = 0; second < 30; second += 1) {
    await sendFrames(fixture.ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  fixture.receive({ interrupted: true });
  fixture.receive({ turnComplete: true });
  for (let second = 0; second < 14; second += 1) {
    await sendFrames(fixture.ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  await vi.advanceTimersByTimeAsync(999);
  expect(fixture.endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(fixture.requested).toHaveBeenCalledOnce();
});
it("keeps new Google speech alive through an old cancelled turn and accepts the caller's answer", async () => {
  const fixture = await googleCall();
  await vi.advanceTimersByTimeAsync(1_000);
  fixture.audio();
  await vi.advanceTimersByTimeAsync(100);
  fixture.receive({ interrupted: true });
  fixture.receive({ inputTranscription: { text: "I am here", finished: true } });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.requested).toHaveBeenCalledTimes(2);
  fixture.receive({ turnComplete: true });
  expect(fixture.outcomes).toHaveBeenCalledWith({ status: "cancelled" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(fixture.endCall).not.toHaveBeenCalled();
  fixture.audio();
  fixture.receive({ generationComplete: true, turnComplete: true });
  await vi.advanceTimersByTimeAsync(1_700);
  await fixture.acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(999);
  expect(fixture.endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(fixture.endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(fixture.requested).toHaveBeenCalledTimes(2);
});
