// @vitest-environment jsdom

import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../test-helpers/gateway-client.ts";
import {
  GatewaySpeechPlayback,
  resolveSpeechTextLimit,
  type SpeechSegment,
} from "./speech-playback.ts";

const chunking = vi.hoisted(() => ({ loaded: false }));
vi.mock("../../../packages/markdown-core/src/chunk-text.js", async (importOriginal) => {
  chunking.loaded = true;
  return importOriginal<typeof import("../../../packages/markdown-core/src/chunk-text.js")>();
});
const chunkingLoadedAtBoot = chunking.loaded;

let started = createDeferred();
let primer: { promise: Promise<void> } | undefined;
const audio: FakeAudio[] = [];
const players: GatewaySpeechPlayback[] = [];
const createUrl = vi.fn(() => "blob:synthetic-speech");
const revokeUrl = vi.fn();

class FakeAudio extends EventTarget {
  play = vi.fn(async (): Promise<void> => {
    if (this.src.startsWith("blob:")) {
      started.resolve();
      return;
    }
    if (this.src.startsWith("data:")) {
      await primer?.promise;
    }
  });
  pause = vi.fn();
  load = vi.fn();
  removeAttribute = vi.fn();
  constructor(public src: string) {
    super();
    audio.push(this);
  }
}

beforeEach(() => {
  started = createDeferred();
  primer = undefined;
  audio.length = 0;
  createUrl.mockClear();
  revokeUrl.mockClear();
  vi.stubGlobal("Audio", FakeAudio);
  vi.spyOn(URL, "createObjectURL").mockImplementation(createUrl);
  vi.spyOn(URL, "revokeObjectURL").mockImplementation(revokeUrl);
});

afterEach(() => {
  for (const playback of players.splice(0)) {
    playback.stop();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function player() {
  const value = new GatewaySpeechPlayback();
  players.push(value);
  return value;
}

const speechResult = { audioBase64: "UklGRg==", mimeType: "audio/wav", provider: "openai" };

it.each(["tts.speak", "talk.speak"] as const)(
  "plays a long answer through sequential bounded %s requests",
  async (method) => {
    const request = createGatewayRequestMock(async () => speechResult);
    const client = createTestGatewayClient(request);
    const playback = player();
    expect(chunkingLoadedAtBoot).toBe(false);
    const speaking = playback.speak(client, "a".repeat(5000), method);
    await started.promise;
    expect(chunking.loaded).toBe(true);
    expect(request).toHaveBeenCalledExactlyOnceWith(method, { text: "a".repeat(4096) });
    const element = expectDefined(audio[0], "first speech element");
    started = createDeferred();
    element.dispatchEvent(new Event("ended"));
    await started.promise;
    expect(request).toHaveBeenLastCalledWith(method, { text: "a".repeat(904) });
    expect(audio).toHaveLength(1);
    element.dispatchEvent(new Event("ended"));
    await speaking;
    expect(revokeUrl).toHaveBeenCalledTimes(2);
  },
);

it.each([false, true])(
  "plays speech after a stalled primer (late settlement: %s)",
  async (settleLate) => {
    vi.useFakeTimers();
    const pendingPrimer = createDeferred();
    primer = pendingPrimer;
    const requested = createDeferred();
    const request = createGatewayRequestMock(async () => {
      requested.resolve();
      return speechResult;
    });
    const speaking = player().speak(createTestGatewayClient(request), "Reply", "talk.speak");
    await requested.promise;

    const element = expectDefined(audio[0], "the primed speech element");
    await vi.advanceTimersByTimeAsync(999);
    expect(element.play).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(element.play).toHaveBeenCalledTimes(2);
    expect(element.pause).toHaveBeenCalledOnce();
    expect(element.removeAttribute).toHaveBeenCalledExactlyOnceWith("src");
    expect(element.load).toHaveBeenCalledTimes(2);
    expect(element.load.mock.invocationCallOrder[0]).toBeLessThan(
      element.play.mock.invocationCallOrder[1] ?? 0,
    );

    if (settleLate) {
      pendingPrimer.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(element.pause).toHaveBeenCalledOnce();
    }
    element.dispatchEvent(new Event("ended"));
    await speaking;
  },
);

it("uses the configured speech bound and stops before another chunk is requested", async () => {
  const request = createGatewayRequestMock(async () => speechResult);
  const playback = player();
  const bound = resolveSpeechTextLimit({ tts: { maxTextLength: 6 } });
  const speaking = playback.speak(
    createTestGatewayClient(request),
    "abcdefghi",
    "tts.speak",
    () => true,
    bound,
  );
  await started.promise;
  expect(request).toHaveBeenCalledExactlyOnceWith("tts.speak", { text: "abcdef" });
  playback.stop();
  await speaking;
  expect(request).toHaveBeenCalledTimes(1);
  expect(revokeUrl).toHaveBeenCalledOnce();
});

it("skips a streamed chunk that has nothing to say after the speech bound splits a row", async () => {
  const request = createGatewayRequestMock(async () => speechResult);
  const row = new ReadableStream<SpeechSegment>({
    start(controller) {
      controller.enqueue({ text: "| ---- | Drive |", signal: new AbortController().signal });
      controller.close();
    },
  });
  const speaking = player().speak(
    createTestGatewayClient(request),
    row,
    "talk.speak",
    () => true,
    8,
  );
  await started.promise;
  const spoken = () => request.mock.calls.map(([, params]) => params);
  expect(spoken()).toEqual([{ text: "| Drive" }]);
  expectDefined(audio[0], "speech element").dispatchEvent(new Event("ended"));
  await speaking;
  expect(spoken()).toEqual([{ text: "| Drive" }]);
});

it("releases a cancelled pending synthesis without playing its late result", async () => {
  const pending = createDeferred<typeof speechResult>();
  const requested = createDeferred();
  const request = createGatewayRequestMock(() => {
    requested.resolve();
    return pending.promise;
  });
  const playback = player();
  const speaking = playback.speak(createTestGatewayClient(request), "Pending speech");
  await requested.promise;
  expect(request).toHaveBeenCalledOnce();
  playback.stop();
  await speaking;
  pending.resolve(speechResult);
  await pending.promise;
  expect(createUrl).not.toHaveBeenCalled();
});

it("lets Talk supersede Read aloud and stops Talk before a new Read aloud plays", async () => {
  const request = createGatewayRequestMock(async () => speechResult);
  const client = createTestGatewayClient(request);
  const reading = player();
  const first = reading.speak(client, "First message");
  await started.promise;
  const firstAudio = expectDefined(audio[0], "first Read aloud audio");
  const talk = player();
  const stopTalk = vi.fn();
  talk.prepare(client, stopTalk);
  expect(firstAudio.pause).toHaveBeenCalledTimes(2);
  await first;
  expect(revokeUrl).toHaveBeenCalledOnce();
  started = createDeferred();
  const second = player().speak(client, "Second message");
  await started.promise;
  expect(stopTalk).toHaveBeenCalledOnce();
  reading.stop();
  expectDefined(audio[2], "second Read aloud audio").dispatchEvent(new Event("ended"));
  await second;
  expect(revokeUrl).toHaveBeenCalledTimes(2);
});
