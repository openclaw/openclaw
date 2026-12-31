import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createOwnedTestInstance } from "../plugins/plugin-instance.test-support.js";
import {
  getPluginRuntimeGatewayRequestScope,
  withPluginRuntimeGatewayRequestScope,
} from "../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../shared/deferred.js";
import { convertPcmToMulaw8k } from "../talk/audio-codec.js";
import type { MeetingRealtimeAudioFormat } from "./realtime-audio-format.js";
import type { MeetingRealtimeAudioTransport } from "./realtime-audio-transport.js";
import { createBrowserMeetingRealtimeAudioTransport } from "./realtime-browser-audio-transport.js";

async function setup(
  audioFormat: MeetingRealtimeAudioFormat = "pcm16-24khz",
  received = vi.fn<(audio: Buffer) => void>(),
  fatal = vi.fn(),
) {
  const startInput = vi.fn<MeetingRealtimeAudioTransport["startInput"]>();
  const nativeTransport = {
    onFatal: vi.fn(),
    startInput,
    stop: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    writeOutput: vi.fn(async () => {}),
    clearOutput: vi.fn(async () => {}),
  } satisfies MeetingRealtimeAudioTransport;
  const pulls: ReturnType<typeof createDeferredCore<Record<string, unknown>>>[] = [];
  const transport = await createBrowserMeetingRealtimeAudioTransport({
    nativeTransport,
    hasConfiguredInputCommand: false,
    callBrowser: async ({ body: requestBody }) => {
      if (getPluginRuntimeGatewayRequestScope()?.hasCurrentClientAuthority?.() === false) {
        throw new Error("Browser requester is no longer active");
      }
      const body = requestBody as { fn: string };
      const { action, captureId } = JSON.parse(body.fn) as { action: string; captureId: string };
      if (action === "pull") {
        const pending = createDeferredCore<Record<string, unknown>>();
        pulls.push(pending);
        return { result: JSON.stringify({ captureId, ...(await pending.promise) }) };
      }
      const result = { captureId, isolated: action === "start", closed: action === "stop" };
      return { result: JSON.stringify(result) };
    },
    buildCaptureScript: JSON.stringify,
    meetingSessionId: "session-1",
    meetingUrl: "https://meet.google.com/abc-defg-hij",
    targetId: "tab-1",
    audioFormat,
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() },
  });
  transport.onFatal(fatal);
  transport.startInput(received);
  await setImmediate();
  return {
    resolvePull: (result: Record<string, unknown>) => pulls.shift()!.resolve(result),
    rejectPull: (error: Error) => pulls.shift()!.reject(error),
    pendingPulls: () => pulls.length,
    nativeTransport,
    nativeInput: (audio: Buffer) => startInput.mock.calls.at(-1)?.[0](audio),
    transport,
    received,
    fatal,
  };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("feeds remote playback to the provider while native microphone injection stays out", async () => {
  const { transport, received, nativeInput, resolvePull, nativeTransport } = await setup();
  const assistant = Buffer.from([1, 0, 2, 0]);
  const remote = Buffer.from([3, 0, 4, 0]);
  await transport.writeOutput(assistant);
  nativeInput(assistant);
  resolvePull({ isolated: true, base64: remote.toString("base64") });
  await setImmediate();
  expect(received.mock.calls).toEqual([[remote]]);
  expect(nativeTransport.writeOutput).toHaveBeenCalledWith(assistant);
  expect(transport.inputAudioIsolated).toBe(true);
  await transport.stop();
});

it("preserves G.711 audio across browser pulls including the final filter samples", async () => {
  const { transport, received, resolvePull } = await setup("g711-ulaw-8khz");
  const frame = Buffer.alloc(512 * 2);
  for (let i = 0; i < 512; i++) {
    frame.writeInt16LE(((i % 29) - 14) * 700, i * 2);
  }
  const pull = { isolated: true, base64: frame.toString("base64") };
  try {
    resolvePull(pull);
    await setImmediate();
    await vi.advanceTimersByTimeAsync(50);
    resolvePull(pull);
    await setImmediate();
    const chunks = received.mock.calls.map(([audio]) => audio);
    const tail = transport.drainInput?.();
    if (tail?.length) {
      chunks.push(tail);
    }
    expect(Buffer.concat(chunks)).toEqual(
      convertPcmToMulaw8k(Buffer.concat([frame, frame]), 24_000),
    );
    expect(transport.drainInput?.()?.length ?? 0).toBe(0);
  } finally {
    await transport.stop();
  }
});

it("discards a pull after stop and rejects an expired browser capture", async () => {
  const { transport, received, fatal, resolvePull } = await setup();
  const stopping = transport.stop();
  resolvePull({ isolated: true, base64: Buffer.from([9, 0]).toString("base64") });
  await stopping;
  expect(received).not.toHaveBeenCalled();
  expect(fatal).not.toHaveBeenCalled();

  const next = await setup("pcm16-24khz", received, fatal);
  next.resolvePull({ closed: true });
  await setImmediate();
  expect(fatal).toHaveBeenCalledOnce();
  expect(received).not.toHaveBeenCalled();
  expect(next.nativeTransport.stop).toHaveBeenCalledOnce();
  await next.transport.stop();
});

it("keeps the call through one stalled pull and ends it on a second in a row", async () => {
  const { transport, received, fatal, resolvePull, rejectPull, nativeTransport } = await setup();
  const stalled = new Error("browser request timed out");
  rejectPull(stalled);
  await vi.advanceTimersByTimeAsync(50);
  const remote = Buffer.from([3, 0, 4, 0]);
  resolvePull({ isolated: true, base64: remote.toString("base64") });
  await vi.advanceTimersByTimeAsync(50);
  expect(received.mock.calls).toEqual([[remote]]);
  expect(fatal).not.toHaveBeenCalled();

  // A success resets the count; two failures in a row mean the browser capture is gone.
  rejectPull(stalled);
  await vi.advanceTimersByTimeAsync(50);
  rejectPull(stalled);
  await setImmediate();
  expect(fatal).toHaveBeenCalledOnce();
  expect(nativeTransport.stop).toHaveBeenCalledOnce();
  await transport.stop();
});

it("ends the call when pulled audio keeps failing to reach the model", async () => {
  const { transport, fatal, resolvePull } = await setup();
  // A browser request that succeeds is not enough: unusable audio still counts as a failure.
  const incomplete = { isolated: true, base64: Buffer.from([1]).toString("base64") };
  resolvePull(incomplete);
  await vi.advanceTimersByTimeAsync(50);
  resolvePull(incomplete);
  await setImmediate();
  expect(fatal).toHaveBeenCalledOnce();
  await transport.stop();

  const next = await setup(
    vi.fn(() => {
      throw new Error("model input rejected");
    }),
  );
  const audio = { isolated: true, base64: Buffer.from([3, 0]).toString("base64") };
  next.resolvePull(audio);
  await vi.advanceTimersByTimeAsync(50);
  next.resolvePull(audio);
  await setImmediate();
  expect(next.fatal).toHaveBeenCalledOnce();
  await next.transport.stop();
});

it("keeps pulling after the joining request has responded", async () => {
  vi.useRealTimers();
  let responded = false;
  const join = {
    isWebchatConnect: () => false,
    signal: new AbortController().signal,
    hasCurrentClientAuthority: () => !responded,
  };
  const owner = createOwnedTestInstance("meeting-owner");
  const fixture = await withPluginRuntimeGatewayRequestScope(join, () => owner.run(() => setup()));
  await vi.waitFor(() => expect(fixture.pendingPulls()).toBe(1));
  responded = true;
  fixture.resolvePull({ isolated: true });
  await vi.waitFor(() => expect(fixture.pendingPulls()).toBe(1));
  expect(fixture.fatal).not.toHaveBeenCalled();
  const stopping = fixture.transport.stop();
  fixture.resolvePull({ isolated: true });
  await stopping;
});
