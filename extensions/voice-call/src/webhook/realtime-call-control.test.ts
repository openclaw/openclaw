import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest as BridgeRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import { expect, it, vi } from "vitest";
import type { CallRecord } from "../types.js";
import { waitForClose } from "../websocket-test-support.js";
import { makeBridge, makeCall, makeHandler } from "./realtime-call-control.test-helpers.js";
import { flushCarrier, openCall, sendFrames } from "./realtime-call-playback.test-helpers.js";

async function connectCall(
  providerCallId: string,
  options: Omit<Parameters<typeof makeHandler>[0], "call" | "createBridge"> & {
    call?: CallRecord;
    bridge?: Partial<RealtimeVoiceBridge>;
  } = {},
) {
  const call = options.call ?? makeCall(providerCallId);
  const created = createDeferred<BridgeRequest>();
  const triggerGreeting = vi.fn<(instructions?: string) => void>();
  const createBridge = (request: BridgeRequest) => {
    triggerGreeting.mockImplementation(() => {
      request.onEvent?.({ direction: "client", type: "response.create" });
    });
    created.resolve(request);
    return makeBridge({ triggerGreeting, ...options.bridge });
  };
  const fixture = makeHandler({ ...options, call, createBridge });
  const connection = await openCall(call, fixture.handler);
  const request = await created.promise;
  await flushCarrier(connection.ws);
  vi.useFakeTimers();
  return { ...fixture, ...connection, call, request, triggerGreeting };
}
const opening = "Buenas tardes. ¿A qué hora cierran hoy?";
const outbound = (metadata: CallRecord["metadata"]) =>
  makeCall("CA-outbound", { direction: "outbound", metadata });
it("abandons a pending realtime admission when carrier voicemail takes ownership", async () => {
  const call = makeCall("CA-pending-playback");
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  const createBridge = vi.fn(() => makeBridge());
  const { handler, manager, endCall } = makeHandler({ call, createBridge });
  manager.updateCallMetadata = vi.fn(async (record, update) => {
    entered.resolve();
    await release.promise;
    record.metadata = update(record.metadata);
  });
  const { ws } = await openCall(call, handler);
  try {
    await entered.promise;
    call.metadata = { ...call.metadata, voicemailStatus: "pending" };
    await handler.prepareCarrierPlayback(call.callId);
    const closed = waitForClose(ws);
    release.resolve();
    await closed;
    expect(createBridge).not.toHaveBeenCalled();
    expect(endCall).not.toHaveBeenCalled();
  } finally {
    release.resolve();
  }
});
it("keeps a native consult running when far-side speech arrives during silent model output", async () => {
  const consultStarted = createDeferred<AbortSignal | undefined>();
  const consultResult = createDeferred<{ text: string }>();
  const handleBargeIn = vi.fn();
  const sendAudioToModel = vi.fn();
  const { handler, ws, request } = await connectCall("CA-silent-consult", {
    nativeConsult: true,
    bridge: { handleBargeIn, sendAudio: sendAudioToModel },
  });
  handler.registerToolHandler("openclaw_agent_consult", (_args, _callId, context) => {
    consultStarted.resolve(context?.abortSignal);
    return consultResult.promise;
  });
  try {
    const pending = request.runAgentConsult?.({ prompt: "Check reservation availability" });
    const signal = await consultStarted.promise;
    request.onAudio?.(Buffer.alloc(160, 0xff));
    await sendFrames(ws, 4);
    expect(sendAudioToModel).toHaveBeenCalledTimes(4);
    expect(handleBargeIn).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(false);
    consultResult.resolve({ text: "Reservations are available" });
    await expect(pending).resolves.toEqual({ text: "Reservations are available" });
  } finally {
    consultResult.resolve({ text: "Finished" });
  }
});
const CHECK_IN = expect.stringContaining("Line: Hello? Are you still there?");
const modelAudio = (ms: number) => Buffer.alloc(8 * ms, Buffer.from([0x00, 0x80]));
it("pauses speech-idle hang-up while an agent consult is in flight", async () => {
  const { handler, endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-idle",
    {
      idleHangupMs: 1_000,
    },
  );
  const consulted = createDeferred<{ text: string }>();
  handler.registerToolHandler("openclaw_agent_consult", () => consulted.promise);
  request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
  request.onToolCall?.({
    itemId: "consult-idle",
    callId: "consult-idle",
    name: "openclaw_agent_consult",
    args: { question: "Check it" },
  });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
  expect(endCall).not.toHaveBeenCalled();
  consulted.resolve({ text: "Done" });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  request.onAudio(modelAudio(100));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_500);
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(1_200);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it("keeps an active consult alive when an inaudible check-in expires", async () => {
  const { handler, ws, endCall, request } = await connectCall("CA-consult-during-check-in", {
    idleHangupMs: 1_000,
  });
  const consulted = createDeferred<{ text: string }>();
  handler.registerToolHandler("openclaw_agent_consult", () => consulted.promise);
  request.onTranscript?.("user", "Please wait", true);
  await vi.advanceTimersByTimeAsync(1_000);
  request.onToolCall?.({
    itemId: "consult-pending",
    callId: "consult-pending",
    name: "openclaw_agent_consult",
    args: { question: "Check it" },
  });
  for (let second = 0; second < 45; second += 1) {
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(endCall).not.toHaveBeenCalled();
  consulted.resolve({ text: "Done" });
  await vi.advanceTimersByTimeAsync(999);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it("keeps the call alive while buffered assistant audio is still playing out", async () => {
  const { endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-playout",
    {
      idleHangupMs: 1_000,
    },
  );
  request.onAudio(modelAudio(3_000));
  await vi.advanceTimersByTimeAsync(2_500);
  expect(endCall).not.toHaveBeenCalled();
  expect(triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  request.onAudio(modelAudio(100));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_500);
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(1_200);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it("gives the caller a full reply window when check-in audio arrives just before its deadline", async () => {
  const { ws, endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-check-in",
    {
      idleHangupMs: 1_000,
    },
  );
  request.onTranscript?.("user", "Please wait", true);
  await vi.advanceTimersByTimeAsync(1_000);
  request.onResponseDone?.({ status: "completed" });
  await acknowledgePlayback();
  for (let second = 0; second < 44; second += 1) {
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  expect(endCall).not.toHaveBeenCalled();
  request.onEvent?.({ direction: "client", type: "response.create" });
  request.onAudio(modelAudio(1_000));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(2_400);
  expect(endCall).not.toHaveBeenCalled();
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(999);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(triggerGreeting).toHaveBeenCalledOnce();
});
it("ends speech-idle calls without a silent check-in wait when prompted speech is unsupported", async () => {
  const { ws, endCall, request, triggerGreeting } = await connectCall("CA-audio-only", {
    idleHangupMs: 8_000,
    capabilities: { supportsPromptedSpeech: false },
  });
  request.onTranscript?.("user", "Hello", true);
  await sendFrames(ws, 1, 0xff);
  await vi.advanceTimersByTimeAsync(7_999);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
});
it("bounds a check-in that never produces audio", async () => {
  const { ws, endCall, request, triggerGreeting } = await connectCall("CA-no-check-in-audio", {
    idleHangupMs: 1_000,
  });
  request.onTranscript?.("user", "Please wait", true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  for (let second = 0; second < 44; second += 1) {
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it.each([false, true])(
  "lets replacement host speech finish without an old check-in deadline (new stream=%s)",
  async (replaceStream) => {
    const call = makeCall("CA-replaced-speech");
    const requests: BridgeRequest[] = [];
    const triggerGreeting = vi.fn();
    const { handler, endCall } = makeHandler({
      call,
      idleHangupMs: 1_000,
      createBridge: (request) => {
        requests.push(request);
        return makeBridge({ triggerGreeting });
      },
    });
    const first = await openCall(call, handler);
    let acknowledgePlayback = first.acknowledgePlayback;
    await flushCarrier(first.ws);
    vi.useFakeTimers();
    expectDefined(requests[0], "first bridge").onTranscript?.("user", "Please wait", true);
    await vi.advanceTimersByTimeAsync(1_000);
    if (replaceStream) {
      const now = Date.now();
      vi.useRealTimers();
      const second = await openCall(call, handler);
      acknowledgePlayback = second.acknowledgePlayback;
      await flushCarrier(second.ws);
      vi.useFakeTimers({ now });
    }
    const request = expectDefined(requests.at(-1), "active bridge");
    const replacement = handler.playVoicemail("call-1", "Leave the requested message");
    request.onAudio(modelAudio(1_000));
    request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(2_400);
    await acknowledgePlayback();
    await expect(replacement).resolves.toBeUndefined();
    expect(endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(900);
    expect(endCall).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).toHaveBeenCalledTimes(2);
  },
);
it("resumes speech idle when ordinary host speech fails without audio", async () => {
  const { handler, ws, request, endCall } = await connectCall("CA-host-speech-timeout", {
    call: outbound({}),
    idleHangupMs: 1_000,
  });
  request.onTranscript?.("assistant", "Connected", true);
  const result = handler.playVoicemail("call-1", "Leave the requested message")?.catch(String);
  for (let second = 0; second < 45; second += 1) {
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(await result).toContain("45 seconds");
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(999);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it.each(["send", "failed", "incomplete"] as const)(
  "ends the call when the check-in fails (%s)",
  async (failure) => {
    const { endCall, request } = await connectCall("CA-check-in-failed", {
      idleHangupMs: 1_000,
      bridge:
        failure === "send"
          ? {
              triggerGreeting: () => {
                throw new Error("No active realtime bridge for call");
              },
            }
          : undefined,
    });
    request.onTranscript?.("user", "Please wait", true);
    await vi.advanceTimersByTimeAsync(1_000);
    if (failure !== "send") {
      request.onAudio(modelAudio(100));
      expect(endCall).not.toHaveBeenCalled();
      request.onResponseDone?.({ status: failure, message: "Provider response did not finish" });
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  },
);
it("keeps an answering caller connected and asks again at every later silence", async () => {
  const sendAudio = vi.fn();
  const { ws, endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-still-here",
    {
      idleHangupMs: 1_000,
      bridge: { sendAudio },
    },
  );
  request.onTranscript?.("user", "Please wait", true);
  for (let round = 0; round < 6; round += 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(triggerGreeting).toHaveBeenCalledTimes(round + 1);
    request.onAudio(modelAudio(100));
    await vi.advanceTimersByTimeAsync(700);
    await sendFrames(ws, 1);
    expect(sendAudio).toHaveBeenCalled();
    request.onResponseDone?.({ status: "cancelled" });
    request.onTranscript?.("user", "Yes, I am still here", true);
    expect(endCall).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(1_000);
  expect(triggerGreeting).toHaveBeenCalledTimes(7);
  expect(endCall).not.toHaveBeenCalled();
  request.onAudio(modelAudio(100));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_500);
  await acknowledgePlayback();
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_100);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(triggerGreeting).toHaveBeenCalledTimes(7);
});
it.each(["outbound", "inbound"] as const)(
  "does not count rejected playback echo as an answer on an %s call",
  async (direction) => {
    let providerClear = () => {};
    const { endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
      "CA-echo",
      {
        call: makeCall("CA-echo", { direction }),
        idleHangupMs: 1_000,
        bridge: { handleBargeIn: () => providerClear() },
      },
    );
    providerClear = () => request.onClearAudio("barge-in");
    request.onTranscript?.("assistant", "Hello", true);
    if (direction === "inbound") {
      await vi.advanceTimersByTimeAsync(1_000);
    }
    request.onAudio(modelAudio(2_000));
    await vi.advanceTimersByTimeAsync(100);
    request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
    request.onTranscript?.("user", "Hello", true);
    request.onResponseDone?.({ status: "completed" });
    if (direction === "inbound") {
      await vi.advanceTimersByTimeAsync(3_400);
      await acknowledgePlayback();
      await vi.advanceTimersByTimeAsync(1_200);
    } else {
      await vi.advanceTimersByTimeAsync(4_600);
    }
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).toHaveBeenCalledTimes(direction === "inbound" ? 1 : 0);
  },
);
it.each([
  "outbound",
  "inbound",
  "undelivered inbound",
  "playing inbound",
  "delivery gap inbound",
] as const)(
  "retains caller presence and unanswered check-ins when an %s call changes streams",
  async (scenario) => {
    const direction = scenario === "outbound" ? "outbound" : "inbound";
    const call = makeCall("CA-replacement", { direction });
    const requests: BridgeRequest[] = [];
    const triggerGreeting = vi.fn();
    const { handler, endCall } = makeHandler({
      call,
      idleHangupMs: 1_000,
      createBridge: (request) => {
        requests.push(request);
        return makeBridge({ triggerGreeting });
      },
    });
    const first = await openCall(call, handler);
    await flushCarrier(first.ws);
    vi.useFakeTimers();
    const firstRequest = expectDefined(requests[0], "first bridge");
    firstRequest.onTranscript?.("user", "Please wait", true);
    if (direction === "inbound") {
      await vi.advanceTimersByTimeAsync(1_000);
      expect(triggerGreeting).toHaveBeenCalledOnce();
      if (scenario === "inbound") {
        firstRequest.onAudio(modelAudio(100));
        firstRequest.onResponseDone?.({ status: "completed" });
        await vi.advanceTimersByTimeAsync(1_700);
        await first.acknowledgePlayback();
      } else if (scenario === "playing inbound") {
        firstRequest.onAudio(modelAudio(3_000));
        await vi.advanceTimersByTimeAsync(500);
      } else if (scenario === "delivery gap inbound") {
        firstRequest.onAudio(modelAudio(100));
        await vi.advanceTimersByTimeAsync(2_000);
        expect(endCall).not.toHaveBeenCalled();
      }
    }
    const now = Date.now();
    vi.useRealTimers();
    const second = await openCall(call, handler);
    await flushCarrier(second.ws);
    vi.useFakeTimers({ now });
    const secondRequest = expectDefined(requests[1], "replacement bridge");
    if (scenario === "undelivered inbound") {
      await vi.advanceTimersByTimeAsync(2_000);
      expect(triggerGreeting).toHaveBeenCalledOnce();
      expect(endCall).not.toHaveBeenCalled();
    }
    secondRequest.onReady?.();
    if (scenario === "undelivered inbound") {
      expect(triggerGreeting).toHaveBeenCalledTimes(2);
    }
    secondRequest.onTranscript?.("assistant", "Connected", true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(triggerGreeting).toHaveBeenCalledTimes(
      scenario === "undelivered inbound" ||
        scenario === "playing inbound" ||
        scenario === "delivery gap inbound"
        ? 2
        : 1,
    );
    if (scenario !== "inbound") {
      expect(endCall).not.toHaveBeenCalled();
      secondRequest.onAudio(modelAudio(3_000));
      secondRequest.onResponseDone?.({ status: "completed" });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(endCall).not.toHaveBeenCalled();
      await second.acknowledgePlayback();
      await vi.advanceTimersByTimeAsync(999);
      expect(endCall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  },
);
it("does not renew the no-audio deadline when replacement precedes a long idle interval", async () => {
  const call = makeCall("CA-pending-deadline");
  const requests: BridgeRequest[] = [];
  const triggerGreeting = vi.fn();
  const { handler, endCall } = makeHandler({
    call,
    idleHangupMs: 30_000,
    createBridge: (request) => {
      requests.push(request);
      return makeBridge({ triggerGreeting });
    },
  });
  const first = await openCall(call, handler);
  await flushCarrier(first.ws);
  vi.useFakeTimers();
  expectDefined(requests[0], "first bridge").onTranscript?.("user", "Please wait", true);
  for (let second = 0; second < 70; second += 1) {
    await sendFrames(first.ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(1_000);
  }
  expect(triggerGreeting).toHaveBeenCalledOnce();
  expect(endCall).not.toHaveBeenCalled();
  const now = Date.now();
  vi.useRealTimers();
  const second = await openCall(call, handler);
  await flushCarrier(second.ws);
  vi.useFakeTimers({ now });
  const replacementRequest = expectDefined(requests[1], "replacement bridge");
  replacementRequest.onReady?.();
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  replacementRequest.onTranscript?.("assistant", "Connected", true);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(endCall).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
});
it("keeps the call alive during sustained caller speech and ends after silence", async () => {
  const { ws, endCall, request, triggerGreeting, acknowledgePlayback } = await connectCall(
    "CA-sustained-speech",
    {
      idleHangupMs: 1_000,
    },
  );
  for (let index = 0; index < 5; index += 1) {
    await sendFrames(ws, 1);
    await vi.advanceTimersByTimeAsync(600);
    expect(endCall).not.toHaveBeenCalled();
  }
  await vi.advanceTimersByTimeAsync(400);
  expect(triggerGreeting).toHaveBeenLastCalledWith(CHECK_IN);
  request.onAudio(modelAudio(100));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1_500);
  await acknowledgePlayback();
  await vi.advanceTimersByTimeAsync(1_200);
  expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
});
it.each([
  ["silence", undefined, 0],
  ["line click", undefined, 1],
  ["playback echo", undefined, 2],
  ["caller speech then silence", undefined, 4],
  ["configured timeout", 1_000, 0],
] as const)(
  "ends an unanswered outbound call despite continuous silent media (%s)",
  async (_scenario, idleHangupMs, loudFrames) => {
    const close = vi.fn();
    const { ws, endCall, request, handler, triggerGreeting } = await connectCall("CA-unanswered", {
      call: outbound({}),
      idleHangupMs,
      bridge: { close },
    });
    request.onTranscript?.("assistant", "Hello, is anyone there?", true);
    request.onAudio(Buffer.alloc(160, 0x00));
    await vi.advanceTimersByTimeAsync(0);
    await sendFrames(ws, loudFrames);
    const timeoutMs = idleHangupMs ?? 30_000;
    for (let elapsed = 0; elapsed < timeoutMs - 1_000; elapsed += 1_000) {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    await sendFrames(ws, 1, 0xff);
    await vi.advanceTimersByTimeAsync(999);
    expect(endCall).not.toHaveBeenCalled();
    const closed = waitForClose(ws);
    await vi.advanceTimersByTimeAsync(1);
    expect(endCall).toHaveBeenCalledExactlyOnceWith("call-1", { reason: "timeout" });
    expect(triggerGreeting).not.toHaveBeenCalledWith(CHECK_IN);
    await closed;
    expect(close).toHaveBeenCalledOnce();
    expect(handler.speak("call-1", "Too late").success).toBe(false);
  },
);
it.each(["extended outbound", "inbound"])(
  "keeps an %s call connected through the default outbound silence window",
  async (kind) => {
    const { ws, request, endCall } = await connectCall("CA-not-unanswered", {
      call: kind === "inbound" ? makeCall("CA-inbound") : outbound({}),
      idleHangupMs: kind === "inbound" ? undefined : 60_000,
    });
    request.onTranscript?.("assistant", "Hello", true);
    for (let elapsed = 0; elapsed < 31_000; elapsed += 1_000) {
      await sendFrames(ws, 1, 0xff);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(endCall).not.toHaveBeenCalled();
  },
);
it.each([false, true])(
  "preserves outbound greeting timing (native consult=%s)",
  async (nativeConsult) => {
    const { request, triggerGreeting } = await connectCall("CA-opening", {
      call: outbound({ initialMessage: opening }),
      nativeConsult,
    });
    request.onReady?.();
    if (nativeConsult) {
      expect(request.instructions).toContain(JSON.stringify(opening));
      expect(triggerGreeting).not.toHaveBeenCalled();
      request.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
      await vi.advanceTimersByTimeAsync(3_000);
      expect(triggerGreeting).not.toHaveBeenCalled();
    } else {
      expect(request.instructions).toBe("Be helpful.");
      expect(triggerGreeting).toHaveBeenCalledOnce();
      const greeting = triggerGreeting.mock.calls[0]?.[0];
      expect(greeting).toMatch(/^Be helpful\.\n\n/);
      expect(greeting).toContain(JSON.stringify(opening));
    }
  },
);
it("acknowledges sustained speech once during AMD while holding the opening", async () => {
  const call = outbound({
    initialMessage: "The opening",
    voicemailManagedByHost: true,
    brief: { language: "Spanish" },
  });
  const forwardAudio = vi.fn();
  const { ws, request, triggerGreeting, acknowledgePlayback } = await connectCall("CA-chatty", {
    call,
    bridge: { sendAudio: forwardAudio },
  });
  request.onReady?.();
  await sendFrames(ws, 200);
  await vi.advanceTimersByTimeAsync(3100);
  expect(triggerGreeting).toHaveBeenCalledTimes(1);
  expect(triggerGreeting.mock.calls[0]?.[0]).toContain("Sí, un momento");
  expect(forwardAudio).not.toHaveBeenCalled();
  request.onAudio(Buffer.alloc(160, 0x00));
  request.onResponseDone?.({ status: "completed" });
  await vi.advanceTimersByTimeAsync(1500);
  await acknowledgePlayback();
  expect(triggerGreeting).toHaveBeenCalledTimes(1);
  call.metadata = { ...call.metadata, answeredBy: "human" };
  await sendFrames(ws, 1, 0xff);
  await vi.advanceTimersByTimeAsync(1);
  expect(triggerGreeting).toHaveBeenCalledTimes(2);
  expect(triggerGreeting.mock.calls[1]?.[0]).toContain("The opening");
});
it("retires realtime playback without ending the call and rejects speech during closure", async () => {
  const closed = createDeferred<void>();
  const close = vi.fn(() => closed.promise);
  const { call, handler, request, processEvent } = await connectCall("CA-closing", {
    bridge: { close },
  });
  try {
    request.onReady?.();
    const interrupted = expect(handler.playVoicemail(call.callId, "Speak")).rejects.toThrow();
    const closing = handler.prepareCarrierPlayback(call.callId);
    const late = expect(handler.playVoicemail(call.callId, "too late")).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([interrupted, late]);
    closed.resolve();
    await closing;
    expect(close).toHaveBeenCalledOnce();
    expect(handler.speak(call.callId, "Too late")).toMatchObject({ success: false });
    expect(processEvent.mock.calls).not.toContainEqual([
      expect.objectContaining({ type: "call.ended" }),
    ]);
  } finally {
    closed.resolve();
  }
});
it.each(["audible", "silent", "continuous"] as const)(
  "settles realtime voicemail after completed playback or bounded failure (%s)",
  async (mode) => {
    const { call, handler, ws, request, triggerGreeting, acknowledgePlayback } = await connectCall(
      "CA-voicemail",
      {
        call: outbound({ voicemailManagedByHost: true, answeredBy: "machine_end_beep" }),
      },
    );
    request.onReady?.();
    const playback = handler.playVoicemail(call.callId, "Speak the voicemail");
    const settled = vi.fn();
    const result = playback?.then(
      () => settled("done"),
      () => settled("failed"),
    );
    expect(triggerGreeting).toHaveBeenCalledWith("Speak the voicemail");
    await vi.advanceTimersByTimeAsync(2000);
    expect(settled).not.toHaveBeenCalled();
    if (mode === "audible") {
      request.onAudio(Buffer.alloc(160, 0x00));
      await vi.advanceTimersByTimeAsync(1400);
      request.onAudio(Buffer.alloc(160, 0x00));
      await vi.advanceTimersByTimeAsync(1400);
      request.onAudio(Buffer.alloc(160, 0xff));
      request.onResponseDone?.({ status: "completed" });
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      await acknowledgePlayback();
    } else {
      for (let i = 0; i < 43; i++) {
        await sendFrames(ws, 1, 0xff);
        request.onAudio(Buffer.alloc(160, mode === "silent" ? 0xff : 0x00));
        await vi.advanceTimersByTimeAsync(1000);
      }
    }
    await result;
    expect(settled).toHaveBeenCalledWith(mode === "audible" ? "done" : "failed");
  },
);
