// @vitest-environment jsdom

import { expectDefined } from "@openclaw/normalization-core/expect";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { GATEWAY_STARTUP_ADMISSION_WAIT_MS } from "../../../../../packages/gateway-protocol/src/startup-unavailable.js";
import { normalizeSpeechText } from "../../../../../src/tts/speech-text.js";
import { createDeferred } from "../../../../../test/helpers/promise.js";
import type { GatewayEventFrame } from "../../../api/gateway.ts";
import { patchSettings } from "../../../app/settings.ts";
import { createRuntimeConfigCapability } from "../../../lib/config/runtime-config-capability.ts";
import { sessionsResult } from "../../../lib/sessions/session-capability.test-support.ts";
import { GatewaySpeechPlayback } from "../../../lib/speech-playback.ts";
import {
  createGatewayRequestMock,
  createTestGatewayClient,
} from "../../../test-helpers/gateway-client.ts";
import { createStorageMock } from "../../../test-helpers/storage.ts";
import { stopChatRealtimeTalk, type ChatRealtimeState } from "../chat-realtime.ts";
import { createChatPageStateContext } from "../chat-state-context.test-support.ts";
import { createPageState } from "../chat-state-page.ts";
import { TalkChimes } from "./chimes.ts";

type AudioProcessor = {
  onaudioprocess: ((event: { inputBuffer: { getChannelData: () => Float32Array } }) => void) | null;
};
const processors: AudioProcessor[] = [];
const tracks: Array<{ stop: ReturnType<typeof vi.fn> }> = [];
const audios: FakeAudio[] = [];
const states: ChatRealtimeState[] = [];
let speechStarted = createDeferred();
const clips = new Map<string, string>();
const createSpeechObjectUrl = vi.fn(
  (blob: Blob | MediaSource) => `blob:${blob instanceof Blob ? blob.type : ""}`,
);
const sessionKey = "agent:local:main";
const transcript = "Tell me something local";
const config = (provider?: string) => ({
  config: { talk: { provider, realtime: { mode: "stt-tts" }, silenceTimeoutMs: 100 } },
});

class FakeAudioContext {
  readonly sampleRate = 8000;
  readonly destination = {};
  close = vi.fn(async () => undefined);
  createMediaStreamSource() {
    return { connect() {}, disconnect() {} };
  }
  createGain() {
    return { gain: { value: 1 }, connect() {}, disconnect() {} };
  }
  createScriptProcessor() {
    const processor = { onaudioprocess: null, connect() {}, disconnect() {} };
    processors.push(processor);
    return processor;
  }
  createAnalyser() {
    return {
      fftSize: 0,
      smoothingTimeConstant: 0,
      getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0),
      disconnect() {},
    };
  }
}

class FakeAudio extends EventTarget {
  readonly played: string[] = [];
  play = vi.fn(async () => {
    if (this.src.startsWith("blob:")) {
      this.played.push(expectDefined(clips.get(this.src), "speech clip"));
      speechStarted.resolve();
    }
  });
  pause = vi.fn();
  removeAttribute = vi.fn();
  load = vi.fn();
  constructor(readonly src: string) {
    super();
    audios.push(this);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  clips.clear();
  createSpeechObjectUrl.mockClear();
  speechStarted = createDeferred();
  processors.length = tracks.length = audios.length = 0;
  vi.stubGlobal("localStorage", createStorageMock());
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("navigator", {
    mediaDevices: {
      getUserMedia: vi.fn(async () => {
        const track = Object.assign(new EventTarget(), {
          stop: vi.fn(),
          getSettings: () => ({ echoCancellation: true }),
        });
        tracks.push(track);
        return { getTracks: () => [track], getAudioTracks: () => [track] };
      }),
    },
  });
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = createSpeechObjectUrl;
      static override revokeObjectURL = vi.fn();
    },
  );
});

afterEach(() => {
  for (const state of states.splice(0)) {
    stopChatRealtimeTalk(state);
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function harness(provider?: string) {
  const listeners = new Set<(event: GatewayEventFrame) => void>();
  const sent = createDeferred();
  const speech = createDeferred();
  const nextCapture = createDeferred();
  let captureCount = 0;
  let runId = "";
  const emit = (event: string, payload: unknown) => {
    for (const listener of listeners) {
      listener({ event, payload } as GatewayEventFrame);
    }
  };
  const request = createGatewayRequestMock(async (method, params) => {
    const payload = asOptionalRecord(params);
    if (method === "talk.config") {
      return config(provider);
    }
    if (method === "talk.session.create") {
      captureCount += 1;
      if (captureCount > 1) {
        nextCapture.resolve();
      }
      return {
        sessionId: `capture-${captureCount}`,
        audio: { inputEncoding: "g711_ulaw", inputSampleRateHz: 8000 },
      };
    }
    if (method === "talk.session.close") {
      emit("talk.event", {
        transcriptionSessionId: payload?.sessionId,
        type: "transcript",
        text: transcript,
        final: true,
      });
      emit("talk.event", { transcriptionSessionId: payload?.sessionId, type: "close" });
      return { ok: true };
    }
    if (method === "chat.send") {
      runId = String(payload?.idempotencyKey);
      sent.resolve();
      return { runId, status: "started" };
    }
    if (method === "talk.speak" || method === "tts.speak") {
      speech.resolve();
      const mimeType = `audio/test-${clips.size}`;
      clips.set(`blob:${mimeType}`, String(payload?.text));
      return { audioBase64: "UklGRg==", mimeType };
    }
    if (method === "talk.session.appendAudio" || method === "chat.abort") {
      return { ok: true };
    }
    if (method === "agent.wait") {
      return { status: "ok" };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
  const client = createTestGatewayClient(request);
  vi.spyOn(client, "connected", "get").mockReturnValue(true);
  client.addEventListener = (listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const baseContext = createChatPageStateContext();
  const context = {
    ...baseContext,
    runtimeConfig: createRuntimeConfigCapability(baseContext.gateway),
  };
  onTestFinished(() => context.runtimeConfig.dispose());
  const state = createPageState(
    context,
    { afterCommit: () => () => {} },
    {
      sessionKey,
      dispatchEvent: () => true,
    },
  );
  state.client = client;
  state.connected = true;
  states.push(state);
  const utterance = () => {
    const processor = processors.at(-1)!;
    const feed = (value: number) =>
      processor.onaudioprocess?.({
        inputBuffer: { getChannelData: () => new Float32Array(800).fill(value) },
      });
    feed(0.2);
    feed(0);
  };
  const answer = (text: string, answerRunId = runId) =>
    emit("chat", {
      runId: answerRunId,
      state: "final",
      message: { role: "assistant", content: [{ type: "text", text }] },
    });
  const called = (method: string) => request.mock.calls.some(([name]) => name === method);
  const intercept = (
    target: string,
    handle: (next: () => ReturnType<typeof request>, params: unknown) => ReturnType<typeof request>,
  ) => {
    const implementation = expectDefined(request.getMockImplementation(), "Gateway fixture");
    request.mockImplementation((method, params) =>
      method === target
        ? handle(() => implementation(method, params), params)
        : implementation(method, params),
    );
  };
  return {
    answer,
    called,
    state,
    request,
    utterance,
    emit,
    sent,
    speech,
    nextCapture,
    getRunId: () => runId,
    intercept,
    spoken: () =>
      request.mock.calls.filter(([method]) => method === "tts.speak").map(([, params]) => params),
    expectSend: (extra = {}) =>
      expect(request).toHaveBeenCalledWith(
        "chat.send",
        expect.objectContaining({ sessionKey, message: transcript, ...extra }),
        {
          timeoutMs: GATEWAY_STARTUP_ADMISSION_WAIT_MS,
          signal: expect.any(AbortSignal),
          onSent: expect.any(Function),
          retainSentResultOnAbort: true,
        },
      ),
    requireReview: () => {
      state.sessionsResult = sessionsResult(
        [
          {
            key: state.sessionKey,
            kind: "direct",
            updatedAt: 1,
            providerReview: { id: "review-one", runId: "reviewed-run", canContinue: true },
          },
        ],
        1,
      );
    },
  };
}

function observeSend(h: ReturnType<typeof harness>) {
  const sent = createDeferred();
  const implementation = expectDefined(h.request.getMockImplementation(), "Gateway fixture");
  h.request.mockImplementation(async (method, params) => {
    const result = await implementation(method, params);
    if (method === "chat.send") {
      sent.resolve();
    }
    return result;
  });
  return sent.promise;
}

it.each([
  { provider: "openai", leaf: "displayed-leaf" },
  { provider: undefined, leaf: null },
])(
  "routes configured split Talk through STT, chat and Gateway speech (provider: $provider)",
  async ({ provider, leaf }) => {
    const h = harness(provider);
    h.state.chatDisplayedLeafEntryId = leaf;
    await h.state.toggleRealtimeTalk();
    expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("listening");
    expect(h.request).toHaveBeenCalledWith("talk.session.create", {
      sessionKey,
      mode: "transcription",
      transport: "gateway-relay",
      brain: "none",
    });
    const sent = observeSend(h);
    h.utterance();
    await sent;
    expect(expectDefined(tracks[0], "captured microphone track").stop).toHaveBeenCalledOnce();
    h.expectSend({ expectedLeafEntryId: leaf, useTalkSettings: true });
    h.answer("Wrong answer", "unrelated");
    h.answer("The local model answered.");
    await h.speech.promise;
    await speechStarted.promise;
    expect(h.request.mock.calls.map(([method, params]) => [method, params])).toContainEqual([
      provider ? "talk.speak" : "tts.speak",
      { text: "The local model answered." },
    ]);
    expect(audios).toHaveLength(1);
    expect(tracks).toHaveLength(1);
    expectDefined(audios[0], "speech playback").dispatchEvent(new Event("ended"));
    await h.nextCapture.promise;
    expect(h.state.realtimeTalk.snapshot.realtimeTalkConversationState.entries).toEqual([]);
    await h.state.toggleRealtimeTalk();
  },
);

it.each([false, true])(
  "only signals reply readiness after playback and while active (stop: %s)",
  async (stop) => {
    patchSettings({ talkChimeReply: true });
    const resumed = vi.spyOn(TalkChimes.prototype, "resumedSplitCapture");
    const h = harness();
    await h.state.toggleRealtimeTalk();
    expect(resumed).not.toHaveBeenCalled();
    const sent = observeSend(h);
    h.utterance();
    await sent;
    h.answer("Reply");
    await speechStarted.promise;
    expect(resumed).not.toHaveBeenCalled();
    if (stop) {
      await h.state.toggleRealtimeTalk();
    }
    audios[0]?.dispatchEvent(new Event("ended"));
    if (stop) {
      await vi.advanceTimersByTimeAsync(0);
      expect(resumed).not.toHaveBeenCalled();
      expect(tracks).toHaveLength(1);
    } else {
      await vi.waitFor(() => expect(resumed).toHaveBeenCalledExactlyOnceWith(true));
      await h.state.toggleRealtimeTalk();
    }
  },
);

async function startStream(h: ReturnType<typeof harness>, text: string) {
  await h.state.toggleRealtimeTalk();
  const sent = observeSend(h);
  h.utterance();
  await sent;
  streamDelta(h, text);
}

function streamDelta(h: ReturnType<typeof harness>, text: string) {
  h.emit("chat", {
    runId: h.getRunId(),
    state: "delta",
    message: { role: "assistant", content: [{ type: "text", text }] },
  });
}

async function finishPlayback(clipCount = 3) {
  await vi.advanceTimersByTimeAsync(0);
  const audio = expectDefined(audios[0], "speech playback");
  for (let i = 0; i < clipCount; i++) {
    audio.dispatchEvent(new Event("ended"));
    await vi.advanceTimersByTimeAsync(0);
  }
  return audio;
}

it("keeps intentional repeats when the final reply drops streamed progress", async () => {
  const h = harness();
  await startStream(h, "Let me check.\n\nTry again. Try again.");
  await speechStarted.promise;
  expectDefined(audios[0], "progress playback").dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  streamDelta(h, "");
  h.answer("Try again. Try again.");
  const audio = await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Let me check." },
    { text: "Try again." },
    { text: "Try again." },
  ]);
  expect(audio.play).toHaveBeenCalledTimes(4);
  await h.nextCapture.promise;
});

it.each(["Checking.", "Checking.\n\nReading the notes."])(
  "keeps cleared paragraphs when the final arrives before playback: %s",
  async (progress) => {
    const h = harness();
    const [first = "", ...rest] = progress.split("\n\n");
    await startStream(h, first);
    streamDelta(h, "");
    for (const line of rest) {
      streamDelta(h, line);
      streamDelta(h, "");
    }
    streamDelta(h, "Try again. Try again.");
    streamDelta(h, "");
    expect(createSpeechObjectUrl).not.toHaveBeenCalled();
    h.answer(`${progress}\n\nTry again. Try again.`);
    const expected = [first, ...rest, "Try again.", "Try again."];
    const audio = await finishPlayback(expected.length);
    expect(h.spoken()).toEqual(expected.map((text) => ({ text })));
    expect(audio.play).toHaveBeenCalledTimes(expected.length + 1);
    await h.nextCapture.promise;
  },
);

it("keeps the playing step when the final drops two cleared updates", async () => {
  const h = harness();
  await startStream(h, "Checking.");
  streamDelta(h, "");
  streamDelta(h, "Reading the notes.");
  streamDelta(h, "");
  const answer = "Step one. Step two. Step three.";
  streamDelta(h, answer);
  await speechStarted.promise;
  const audio = await finishPlayback(2);
  expect(audio.play).toHaveBeenCalledTimes(4);
  h.answer(answer);
  await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Checking." },
    { text: "Reading the notes." },
    { text: "Step one." },
    { text: "Step two." },
    { text: "Step three." },
  ]);
  expect(audio.play).toHaveBeenCalledTimes(6);
  await h.nextCapture.promise;
});

it("keeps the opening clip already playing when a duplicate paragraph disappears", async () => {
  const h = harness();
  await startStream(h, "Try again.\n\nTry again. Keep going.");
  await speechStarted.promise;
  h.answer("Try again. Keep going.");
  const audio = await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Try again." },
    { text: "Try again." },
    { text: "Keep going." },
  ]);
  expect(audio.play).toHaveBeenCalledTimes(3);
  await h.nextCapture.promise;
});

it("keeps later steps when playback has passed the matching opening", async () => {
  const h = harness();
  const answer = "Try again. Step one. Step two. Step three. Step four.";
  await startStream(h, "Try again.");
  streamDelta(h, "");
  streamDelta(h, answer);
  await speechStarted.promise;
  const audio = await finishPlayback(3);
  expect(audio.play).toHaveBeenCalledTimes(5);
  h.answer(answer);
  await finishPlayback(5);
  expect(h.spoken()).toEqual([
    { text: "Try again." },
    { text: "Try again." },
    { text: "Step one." },
    { text: "Step two." },
    { text: "Step three." },
    { text: "Step four." },
  ]);
  expect(audio.play).toHaveBeenCalledTimes(7);
  await h.nextCapture.promise;
});

it.each([false, true])(
  "speaks an unheard committed paragraph (clear before final: %s)",
  async (clear) => {
    const h = harness();
    await startStream(h, "Keep the door open.");
    streamDelta(h, "");
    expect(h.spoken()).toEqual([]);
    streamDelta(h, "Keep the dog inside. Check again.");
    await speechStarted.promise;
    if (clear) {
      streamDelta(h, "");
    }
    h.answer("Keep the door open.\n\nKeep the dog inside. Check again.");
    const audio = await finishPlayback();
    expect(h.spoken()).toEqual([
      { text: "Keep the door open." },
      { text: "Keep the dog inside." },
      { text: "Check again." },
    ]);
    expect(audio.play).toHaveBeenCalledTimes(4);
    await h.nextCapture.promise;
  },
);

it("withdraws pending progress before keeping the streamed answer", async () => {
  const h = harness();
  await startStream(h, "Checking. Still checking.\n\nAll done. See you.");
  await speechStarted.promise;
  h.answer("All done. See you.");
  const audio = await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Checking." },
    { text: "Still checking." },
    { text: "All done." },
    { text: "See you." },
  ]);
  expect(audio.play).toHaveBeenCalledTimes(4);
  await h.nextCapture.promise;
});

it.each([
  ["Leave the door", "Leave the door closed."],
  ["Set the timer to 1.", "Set the timer to 1.5 minutes."],
  ["Set it to 1. ", "Set it to 1."],
  ["Meet at 10:", "Meet at 10:30."],
  ["Meet at 3 p.", "Meet at 3 p.m."],
  ["Set it to １．", "Set it to １．５ minutes."],
  ["Meet at １０：", "Meet at １０：３０."],
])("holds an unfinished instruction across a clear: %s", async (partial, complete) => {
  const h = harness();
  await startStream(h, partial);
  streamDelta(h, "");
  streamDelta(h, "Check again.");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spoken()).toEqual([]);
  h.answer(`${complete}\n\nCheck again.`);
  await speechStarted.promise;
  const audio = await finishPlayback();
  expect(audio.played).toEqual([complete, "Check again."]);
  await h.nextCapture.promise;
});

it("keeps the playing opening after a clear and a later correction", async () => {
  const h = harness();
  await startStream(h, "Checking.");
  streamDelta(h, "");
  streamDelta(h, "Opening sentence. The answer is 41. Working");
  await speechStarted.promise;
  const audio = expectDefined(audios[0], "speech playback");
  if (audio.played[0] === "Checking.") {
    await finishPlayback(1);
  }
  expect(audio.played.at(-1)).toBe("Opening sentence.");
  const final = "Opening sentence. The answer is 42. Here is why.";
  streamDelta(h, final);
  h.answer(final);
  await finishPlayback(5);
  expect(audio.played.filter((clip) => clip !== "Checking.")).toEqual([
    "Opening sentence.",
    "The answer is 42.",
    "Here is why.",
  ]);
  await h.nextCapture.promise;
});

it("keeps both playing and played sentences when the repeated tail is held", async () => {
  const h = harness();
  const answer = "Try again. Keep going.";
  await startStream(h, `${answer}\n\n${answer}`);
  await speechStarted.promise;
  const audio = await finishPlayback(1);
  expect(audio.played).toEqual(["Try again.", "Keep going."]);
  h.answer(answer);
  await finishPlayback();
  expect(audio.played).toEqual(["Try again.", "Keep going."]);
  await h.nextCapture.promise;
});

it.each([
  ["Leave the door", "Leave the door\n\nCheck again.", ["Leave the door", "Check again."]],
  ["Leave the door", "Check again.", ["Check again."]],
  ["Checking.", "Checking.\n\nCheck again.", ["Checking.", "Check again."]],
])("resolves cleared text %s against %s", async (start, final, expected) => {
  const h = harness();
  await startStream(h, start);
  streamDelta(h, "");
  streamDelta(h, "Check again.");
  await vi.advanceTimersByTimeAsync(0);
  h.answer(final);
  const audio = await finishPlayback();
  expect(audio.played).toEqual(expected);
  await h.nextCapture.promise;
});

it("replaces the first pending answer after a progress clear", async () => {
  const h = harness();
  await startStream(h, "Checking.");
  streamDelta(h, "");
  streamDelta(h, "Wrong answer. Working");
  h.answer("Right answer. Done.");
  const audio = await finishPlayback();
  expect(audio.played).toEqual(["Right answer.", "Done."]);
  await h.nextCapture.promise;
});

it("withdraws prefetched speech the final reply corrects", async () => {
  const h = harness();
  await startStream(h, "Opening sentence. The answer is 41. Working");
  await speechStarted.promise;
  h.answer("Opening sentence. The answer is 42. Here is why.");
  const audio = await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Opening sentence." },
    { text: "The answer is 41." },
    { text: "The answer is 42." },
    { text: "Here is why." },
  ]);
  expect(audio.play).toHaveBeenCalledTimes(4);
  await h.nextCapture.promise;
});

it.each([
  ["a changed separator", "Opening sentence.\nSecond sentence. Third sentence."],
  ["a dropped unfinished tail", "Opening sentence. Second sentence."],
])("keeps queued speech when the final reply only has %s", async (_case, final) => {
  const h = harness();
  await startStream(h, "Opening sentence. Second sentence. Working");
  await speechStarted.promise;
  h.answer(final);
  const audio = await finishPlayback();
  const spoken = h.spoken();
  expect(spoken).toEqual(
    final.endsWith("Third sentence.")
      ? [{ text: "Opening sentence." }, { text: "Second sentence." }, { text: "Third sentence." }]
      : [{ text: "Opening sentence." }, { text: "Second sentence." }],
  );
  expect(audio.play).toHaveBeenCalledTimes(spoken.length + 1);
  await h.nextCapture.promise;
});

it("keeps streamed speech when the final event is empty and agent.wait cuts the reply", async () => {
  const h = harness();
  h.intercept("agent.wait", async () => ({
    status: "ok",
    terminalReply: { disposition: "visible", text: "Opening sentence. Sec…" },
  }));
  h.intercept("chat.history", async () => ({
    messages: [
      {
        role: "assistant",
        content: [{ type: "text", text: "Opening sentence. Second sentence. Third sentence." }],
        __openclaw: { id: "answer", runId: h.getRunId() },
      },
    ],
  }));
  await startStream(h, "Opening sentence. Second sentence. Third");
  await speechStarted.promise;
  h.emit("chat", { runId: h.getRunId(), state: "final" });
  await vi.advanceTimersByTimeAsync(500);
  await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Opening sentence." },
    { text: "Second sentence." },
    { text: "Third sentence." },
  ]);
  await h.nextCapture.promise;
});

it("reads a cut reply in a global chat from the agent the question went to", async () => {
  const h = harness();
  h.state.sessionKey = "global";
  h.state.assistantAgentId = "work";
  h.intercept("agent.wait", async () => ({
    status: "ok",
    terminalReply: { disposition: "visible", text: "Opening sentence. Sec…" },
  }));
  h.intercept("chat.history", async (_next, params) => ({
    messages:
      asOptionalRecord(params)?.agentId === "work"
        ? [
            {
              role: "assistant",
              content: [{ type: "text", text: "Opening sentence. Second sentence." }],
              __openclaw: { id: "answer", runId: h.getRunId() },
            },
          ]
        : [],
  }));
  await h.state.toggleRealtimeTalk();
  const sent = observeSend(h);
  h.utterance();
  await sent;
  h.expectSend({ sessionKey: "global", agentId: "work" });
  await vi.advanceTimersByTimeAsync(0);
  h.emit("chat", { runId: h.getRunId(), state: "final" });
  await vi.advanceTimersByTimeAsync(500);
  await finishPlayback();
  expect(h.spoken()).toEqual([{ text: "Opening sentence." }, { text: "Second sentence." }]);
  await h.nextCapture.promise;
});

it.each(["openai", undefined])(
  "only requests a cue for a silent code-only reply on Talk (provider: %s)",
  async (provider) => {
    const h = harness(provider);
    const fence = "```js\n-------------------------\n```";
    await startStream(h, fence);
    h.answer(fence);
    if (provider) {
      await vi.waitFor(() => expect(h.called("talk.speak")).toBe(true));
      await speechStarted.promise;
      const audio = await finishPlayback();
      expect(audio.played).toEqual([fence]);
    }
    await vi.waitFor(() =>
      expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("listening"),
    );
    expect(h.spoken()).toEqual([]);
  },
);

it("keeps a fenced code block in one speech request", async () => {
  const h = harness();
  const fence = '```js\nconsole.log("Hello.");\nconsole.log("World.");\n```';
  await startStream(h, `Here is the code.\n\n${fence}\n\nThat prints`);
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spoken()).toEqual([{ text: "Here is the code." }, { text: fence }]);
  await speechStarted.promise;
  h.answer(`Here is the code.\n\n${fence}\n\nThat prints both lines.`);
  await finishPlayback();
  expect(h.spoken()).toEqual([
    { text: "Here is the code." },
    { text: fence },
    { text: "That prints both lines." },
  ]);
  await h.nextCapture.promise;
});

it("starts speaking before the final chat event and prefetches one clip", async () => {
  const h = harness();
  await startStream(h, "First sentence. Second sentence. Third");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spoken()).toEqual([{ text: "First sentence." }, { text: "Second sentence." }]);
  await speechStarted.promise;
  h.answer("First sentence. Second sentence. Third sentence.");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spoken()).toHaveLength(2);
  const audio = expectDefined(audios[0], "speech playback");
  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(h.spoken()).toEqual([
    { text: "First sentence." },
    { text: "Second sentence." },
    { text: "Third sentence." },
  ]);
  expect(tracks).toHaveLength(1);
  audio.dispatchEvent(new Event("ended"));
  await vi.advanceTimersByTimeAsync(0);
  expect(tracks).toHaveLength(1);
  audio.dispatchEvent(new Event("ended"));
  await h.nextCapture.promise;
});

it("Stop aborts the pending split Talk speech request and discards late audio", async () => {
  const h = harness();
  const release = createDeferred();
  h.intercept("tts.speak", async (next) => {
    await release.promise;
    return next();
  });
  await startStream(h, "First sentence. Second");
  await vi.advanceTimersByTimeAsync(0);
  const request = expectDefined(
    h.request.mock.calls.find(([method]) => method === "tts.speak"),
    "pending speech request",
  );
  const signal = expectDefined(request[2]?.signal, "speech cancellation signal");
  expect(signal.aborted).toBe(false);
  await h.state.toggleRealtimeTalk();
  expect(signal.aborted).toBe(true);
  release.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(createSpeechObjectUrl).not.toHaveBeenCalled();
  expect(tracks).toHaveLength(1);
});

it("stopping during the model response detaches the owned run and ignores late output", async () => {
  const h = harness();
  await h.state.toggleRealtimeTalk();
  const sent = observeSend(h);
  h.utterance();
  await sent;
  const runId = h.getRunId();
  h.emit("chat", { runId, state: "final" });
  await h.state.toggleRealtimeTalk();
  h.answer("Too late", runId);
  await Promise.resolve();
  expect(h.called("chat.abort")).toBe(false);
  expect(h.called("tts.speak")).toBe(false);
  expect(tracks).toHaveLength(1);
});

it("leaves the accepted run running when waiting for its answer times out", async () => {
  const h = harness();
  await h.state.toggleRealtimeTalk();
  h.utterance();
  await h.sent.promise;
  await vi.advanceTimersByTimeAsync(120_000);
  expect(h.state.realtimeTalk.snapshot).toMatchObject({
    realtimeTalkStatus: "error",
    realtimeTalkDetail: "Talk stopped waiting for the reply. Check Chat for a response.",
  });
  await h.state.toggleRealtimeTalk();
  expect(h.called("chat.abort")).toBe(false);
  h.answer("Answered later");
  await vi.advanceTimersByTimeAsync(0);
  expect(h.called("tts.speak")).toBe(false);
});

it.each(["page cleanup", "Read aloud"])(
  "detaches the accepted run when %s supersedes Talk",
  async (reason) => {
    const h = harness();
    await h.state.toggleRealtimeTalk();
    h.utterance();
    await h.sent.promise;
    await vi.advanceTimersByTimeAsync(0);
    const playback = new GatewaySpeechPlayback();
    onTestFinished(() => playback.stop());
    if (reason === "page cleanup") {
      stopChatRealtimeTalk(h.state);
    } else {
      playback.prepare(expectDefined(h.state.client, "current Gateway client"));
    }
    h.answer("Answered later");
    await vi.advanceTimersByTimeAsync(0);
    expect(h.state.realtimeTalk.snapshot).toMatchObject({
      realtimeTalkStatus: "idle",
      realtimeTalkSession: null,
    });
    expect(h.called("chat.abort")).toBe(false);
    expect(h.called("tts.speak")).toBe(false);
  },
);

it.each(["End Talk", "cleanup", "explicit abort"])(
  "preserves the %s disposition when chat admission acknowledges late",
  async (reason) => {
    const h = harness();
    const admitted = createDeferred();
    h.intercept("chat.send", async (next) => {
      await next();
      await admitted.promise;
      return { runId: "accepted-run", status: "started" };
    });
    await h.state.toggleRealtimeTalk();
    h.utterance();
    await h.sent.promise;
    if (reason === "End Talk") {
      await h.state.toggleRealtimeTalk();
    } else if (reason === "explicit abort") {
      stopChatRealtimeTalk(h.state, { disposition: "abort" });
    } else {
      stopChatRealtimeTalk(h.state);
    }
    admitted.resolve();
    await vi.advanceTimersByTimeAsync(0);
    const aborts = h.request.mock.calls.filter(([method]) => method === "chat.abort");
    if (reason === "explicit abort") {
      expect(aborts).toContainEqual(["chat.abort", { sessionKey, runId: "accepted-run" }]);
    } else {
      expect(aborts).toEqual([]);
    }
    expect(h.called("tts.speak")).toBe(false);
  },
);

it.each(["started", "text before", "empty before", "text after"])(
  "waits for the model answer across ACK/final ordering (%s)",
  async (sequence) => {
    const h = harness();
    const sent = createDeferred();
    h.intercept("chat.send", async (next) => {
      await next();
      if (sequence === "text before" || sequence === "empty before") {
        if (sequence === "text before") {
          h.answer("Already answered.");
        } else {
          h.emit("chat", { runId: h.getRunId(), state: "final" });
        }
      }
      sent.resolve();
      return { runId: h.getRunId(), status: sequence === "started" ? "started" : "ok" };
    });
    await h.state.toggleRealtimeTalk();
    h.utterance();
    await sent.promise;
    if (sequence === "started") {
      h.emit("chat", { runId: h.getRunId(), state: "final" });
    }
    await vi.advanceTimersByTimeAsync(0);
    if (sequence !== "text before") {
      expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("thinking");
      if (sequence === "started") {
        expect(tracks).toHaveLength(1);
        expect(h.request).toHaveBeenCalledWith("agent.wait", {
          runId: h.getRunId(),
          timeoutMs: 120_000,
        });
      }
      h.answer("Already answered.");
      await vi.advanceTimersByTimeAsync(0);
    }
    if (sequence === "started") {
      await h.speech.promise;
      await speechStarted.promise;
      expect(h.request.mock.calls.filter(([method]) => method === "chat.send")).toHaveLength(1);
    }
    expect(h.request.mock.calls.map(([method, params]) => [method, params])).toContainEqual([
      "tts.speak",
      { text: "Already answered." },
    ]);
  },
);

it.each(["finish", "Stop"])(
  "%s handles buffered STT finalization without losing ownership",
  async (action) => {
    const h = harness();
    const closing = createDeferred();
    const release = createDeferred();
    const settled = createDeferred();
    h.intercept("talk.session.close", async (next, params) => {
      if (action === "Stop" && asOptionalRecord(params)?.discard === true) {
        return { ok: true };
      }
      closing.resolve();
      await release.promise;
      const result = await next();
      settled.resolve();
      return result;
    });
    const sent = action === "finish" ? observeSend(h) : undefined;
    await h.state.toggleRealtimeTalk();
    h.utterance();
    await closing.promise;
    if (action === "finish") {
      await vi.advanceTimersByTimeAsync(20_000);
      expect(h.called("chat.send")).toBe(false);
      expect(expectDefined(tracks[0], "captured microphone track").stop).toHaveBeenCalledOnce();
      release.resolve();
      await sent;
      h.expectSend();
      await h.state.toggleRealtimeTalk();
    } else {
      try {
        await h.state.toggleRealtimeTalk();
        await vi.advanceTimersByTimeAsync(0);
        expect(h.request).toHaveBeenCalledWith(
          "talk.session.close",
          { sessionId: "capture-1", discard: true },
          { timeoutMs: null },
        );
      } finally {
        release.resolve();
        await settled.promise;
      }
      expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("idle");
      expect(h.called("chat.send")).toBe(false);
      expect(h.called("tts.speak")).toBe(false);
    }
  },
);

it.each(["stop", "provider review"])(
  "cancels pending configuration on %s without acquiring the microphone",
  async (reason) => {
    const h = harness();
    const configuration = createDeferred<Awaited<ReturnType<typeof h.request>>>();
    h.request.mockImplementationOnce(async () => configuration.promise);
    const starting = h.state.toggleRealtimeTalk();
    if (reason === "stop") {
      await h.state.toggleRealtimeTalk();
    } else {
      h.requireReview();
    }
    configuration.resolve(config());
    await starting;
    expect(tracks).toHaveLength(0);
    expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("idle");
  },
);

it("lets Read aloud supersede Talk while its configuration is pending", async () => {
  const h = harness();
  const configuration = createDeferred<Awaited<ReturnType<typeof h.request>>>();
  const configurationRequested = createDeferred();
  h.intercept("talk.config", async () => {
    configurationRequested.resolve();
    return configuration.promise;
  });
  const starting = h.state.toggleRealtimeTalk();
  await configurationRequested.promise;
  const playback = new GatewaySpeechPlayback();
  const reading = playback.speak(
    expectDefined(h.state.client, "current Gateway client"),
    "Newer Read aloud",
  );
  try {
    await speechStarted.promise;
    expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("idle");
    configuration.resolve(config());
    await starting;
    expect(h.called("talk.session.create")).toBe(false);
    expect(tracks).toHaveLength(0);
    const newerAudio = expectDefined(audios[1], "newer Read aloud clip");
    expect(newerAudio.pause).toHaveBeenCalledOnce();
    newerAudio.dispatchEvent(new Event("ended"));
    await reading;
  } finally {
    configuration.resolve(config());
    await starting;
    playback.stop();
    stopChatRealtimeTalk(h.state);
    await reading;
  }
});

it("surfaces a rejected chat admission instead of waiting forever for a model reply", async () => {
  const h = harness();
  const rejected = createDeferred();
  onTestFinished(
    h.state.realtimeTalk.subscribe(() => {
      if (h.state.realtimeTalk.snapshot.realtimeTalkStatus === "error") {
        rejected.resolve();
      }
    }),
  );
  h.intercept("chat.send", async (next) => {
    await next();
    return { runId: h.getRunId(), status: "error" };
  });
  await h.state.toggleRealtimeTalk();
  h.utterance();
  await rejected.promise;
  expect(h.state.realtimeTalk.snapshot.realtimeTalkDetail).toBe(
    "The voice reply was interrupted. Start Talk again to retry.",
  );
  expect(h.called("chat.send")).toBe(true);
  expect(h.called("tts.speak")).toBe(false);
  expect(tracks).toHaveLength(1);
});

it("keeps split Talk listening after a successfully completed empty utterance", async () => {
  const h = harness();
  h.intercept("talk.session.close", async (_next, params) => {
    const captureId = asOptionalRecord(params)?.sessionId;
    h.emit("talk.event", {
      transcriptionSessionId: captureId,
      type: "transcript",
      text: "",
      final: true,
    });
    h.emit("talk.event", { transcriptionSessionId: captureId, type: "close", reason: "completed" });
    return { ok: true };
  });
  await h.state.toggleRealtimeTalk();
  h.utterance();
  await vi.advanceTimersByTimeAsync(0);
  expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("listening");
  expect(tracks).toHaveLength(2);
  expect(h.called("chat.send")).toBe(false);
});

it.each<[string, string[], boolean]>([
  ["Checking now! 🔍", ["Checking now!"], false],
  ["Done! 👍🏽", ["Done!"], true],
  ["Done! 👩‍💻", ["Done!"], true],
  ["Done! ❤️", ["Done!"], true],
  ["Done! 🇺🇸", ["Done!"], true],
])("reads all steps and listens again after %s", async (progress, opening, keepProgress) => {
  const h = harness("openai");
  h.intercept("talk.speak", async (next, params) => {
    const text = asOptionalRecord(params)?.text;
    if (typeof text !== "string" || !normalizeSpeechText(text)) {
      throw new Error("Empty speech input");
    }
    return next();
  });
  const steps = ["Step one.", "Step two.", "Step three."];
  await startStream(h, progress);
  streamDelta(h, "");
  streamDelta(h, "Step one. Old answer. Working");
  await speechStarted.promise;
  const audio = await finishPlayback(opening.length);
  expect(audio.played).toEqual([...opening, steps[0]]);
  h.answer(keepProgress ? `${progress}\n\n${steps.join(" ")}` : steps.join(" "));
  await finishPlayback();
  expect(audio.played).toEqual([...opening, ...steps]);
  expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("listening");
});

it("resumes listening without a reply chime for an emoji-only answer", async () => {
  patchSettings({ talkChimeReply: true });
  const resumed = vi.spyOn(TalkChimes.prototype, "resumedSplitCapture");
  const h = harness();
  await startStream(h, "👍🏽");
  h.answer("👍🏽");
  await vi.waitFor(() =>
    expect(h.state.realtimeTalk.snapshot.realtimeTalkStatus).toBe("listening"),
  );
  expect(h.spoken()).toEqual([]);
  expect(resumed).not.toHaveBeenCalled();
});

it.each<[string, boolean]>([
  ["Let me check:", true],
  ["Meet at 10:”", true],
  ["**Checking.**", true],
  ["Let me check", false],
  ["Step 1", false],
  ["Hi 🇺🇸", false],
  ["Done! 👍🏽 and", false],
  ["Done! 1️⃣", false],
])("after clearing %s, streams step one before the final: %s", async (progress, streams) => {
  const h = harness();
  await startStream(h, progress);
  streamDelta(h, "");
  streamDelta(h, "Step one. Step two. Step three.");
  await vi.advanceTimersByTimeAsync(0);
  if (streams) {
    await vi.waitFor(() => expect(audios[0]?.played.length).toBeGreaterThan(0));
  }
  if (audios[0]) {
    await finishPlayback(2);
  }
  expect(audios[0]?.played.includes("Step one.") ?? false).toBe(streams);
  h.answer("Step one. Step two. Step three.");
  await finishPlayback(4);
  await h.nextCapture.promise;
});

it("keeps two matching openings and withdraws just the third", async () => {
  const h = harness();
  await startStream(h, "Try again.\n\nTry again.\n\nTry again. Done. Tail");
  await speechStarted.promise;
  const audio = await finishPlayback(1);
  expect(audio.played).toEqual(["Try again.", "Try again."]);
  h.answer("Try again. Try again. Done. Tail.");
  await finishPlayback(5);
  expect(audio.played).toEqual(["Try again.", "Try again.", "Done.", "Tail."]);
  await h.nextCapture.promise;
});

it("does not count a sentence inside progress as the opening of the answer", async () => {
  const h = harness();
  await startStream(h, "Checking. Ready. Still checking.\n\nReady. Go.");
  await speechStarted.promise;
  const audio = await finishPlayback(2);
  expect(audio.played).toEqual(["Checking.", "Ready.", "Still checking."]);
  h.answer("Ready. Go.");
  await finishPlayback();
  expect(audio.played).toEqual(["Checking.", "Ready.", "Still checking.", "Ready.", "Go."]);
  await h.nextCapture.promise;
});
