import { once } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type {
  RealtimeTranscriptionProviderConfig,
  RealtimeTranscriptionSessionCreateRequest,
} from "openclaw/plugin-sdk/realtime-transcription";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { normalizeVoiceCallConfig } from "./config.js";
import { CallManager } from "./manager.js";
import {
  createEventManagerHarness,
  FakeProvider,
  finalizeTestManagerCalls,
} from "./manager.test-harness.js";
import * as callStore from "./manager/store.js";
import { TwilioProvider } from "./providers/twilio.js";
import type { NormalizedEvent, WebhookContext } from "./types.js";
import { VoiceCallWebhookServer } from "./webhook.js";
import { connectWs, waitForClose } from "./websocket-test-support.js";

type ResponseParams = { userMessage: string; onEarlyText?: (text: string) => Promise<boolean> };
type ResponseResult = { text: string | null; deliveredEarly: boolean; error?: string };
const mocks = vi.hoisted(() => ({
  generate: vi.fn<(params: ResponseParams) => Promise<ResponseResult>>(),
  createTranscription: vi.fn<(request: RealtimeTranscriptionSessionCreateRequest) => void>(),
}));
vi.mock("./response-generator.js", () => ({ generateVoiceResponse: mocks.generate }));
vi.mock("./providers/shared/guarded-json-api.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./providers/shared/guarded-json-api.js")>()),
  guardedJsonApiRequest: () => {
    throw new Error("Unexpected carrier REST request during stream playback");
  },
}));
vi.mock("./realtime-transcription.runtime.js", () => {
  const provider = {
    id: "test-transcription",
    label: "Test transcription",
    isConfigured: () => true,
    createSession: (request: RealtimeTranscriptionSessionCreateRequest) => {
      mocks.createTranscription(request);
      return {
        connect: async () => {},
        sendAudio: () => {},
        close: () => {},
        isConnected: () => true,
      };
    },
  };
  return {
    getRealtimeTranscriptionProvider: () => provider,
    listRealtimeTranscriptionProviders: () => [provider],
  };
});

class SpeechProvider extends FakeProvider {
  readonly streamOwner = new TwilioProvider({
    accountSid: "test-account",
    authToken: "test-auth",
  });
  readonly clearTtsQueue = vi.fn();
  override verifyWebhook(ctx: WebhookContext) {
    return { ok: true, verifiedRequestKey: ctx.rawBody };
  }
  override parseWebhookEvent(ctx: WebhookContext) {
    return { events: [JSON.parse(ctx.rawBody) as NormalizedEvent], statusCode: 200 };
  }
  isValidStreamToken() {
    return true;
  }
  registerCallStream = this.streamOwner.registerCallStream.bind(this.streamOwner);
  hasRegisteredStream = this.streamOwner.hasRegisteredStream.bind(this.streamOwner);
  unregisterCallStream = this.streamOwner.unregisterCallStream.bind(this.streamOwner);
}

const state = createEventManagerHarness();
const managers: CallManager[] = [];
const servers: VoiceCallWebhookServer[] = [];
const pendingResponses: ReturnType<typeof createDeferred<ResponseResult>>[] = [];
const responseCompletions: ReturnType<typeof createDeferred<void>>[] = [];
const playbackWaits: Array<{
  entered: ReturnType<typeof createDeferred<void>>;
  settled: boolean;
}> = [];

async function startCall(streaming = false, providerConfig?: RealtimeTranscriptionProviderConfig) {
  const config = normalizeVoiceCallConfig({
    enabled: true,
    provider: streaming ? "twilio" : "telnyx",
    fromNumber: "+15550000000",
    skipSignatureVerification: true,
    streaming: {
      enabled: streaming,
      provider: "test-transcription",
      ...(providerConfig ? { providers: { "test-transcription": providerConfig } } : {}),
    },
  });
  config.serve.port = 0;
  const provider = new SpeechProvider(streaming ? "twilio" : "telnyx");
  const ctx = state.createContext({ config });
  const manager = new CallManager(config, ctx.storePath);
  managers.push(manager);
  const createGuard = manager.createAutoResponseGuard.bind(manager);
  vi.spyOn(manager, "createAutoResponseGuard").mockImplementation((call) => {
    const guard = createGuard(call);
    const completion = createDeferred<void>();
    responseCompletions.push(completion);
    const playbackWait = { entered: createDeferred<void>(), settled: false };
    playbackWaits.push(playbackWait);
    return {
      ...guard,
      waitForPlayback() {
        const pending = guard.waitForPlayback();
        const settled = () => {
          playbackWait.settled = true;
        };
        void pending.then(settled, settled);
        playbackWait.entered.resolve();
        return pending;
      },
      release() {
        guard.release();
        completion.resolve();
      },
    };
  });
  await manager.initialize(provider, "https://example.test/voice/webhook");
  const started = await manager.initiateCall("+15550000001", undefined, { mode: "conversation" });
  expect(started.success).toBe(true);
  const server = new VoiceCallWebhookServer(
    createTestPluginServiceScheduler(),
    config,
    manager,
    provider,
    {},
    {} as never,
  );
  servers.push(server);
  const url = await server.start();
  let eventId = 0;
  const speech = async (transcript: string, isFinal = true, id?: string, turnToken?: string) => {
    const response = await fetch(url, {
      method: "POST",
      body: JSON.stringify({
        id: id ?? `speech-${++eventId}`,
        type: "call.speech",
        callId: "request-uuid",
        providerCallId: "request-uuid",
        timestamp: Date.now(),
        transcript,
        isFinal,
        ...(turnToken ? { turnToken } : {}),
      }),
    });
    expect(response.status).toBe(200);
    await response.text();
  };
  const openStream = async (streamId: string) => {
    const ws = await connectWs(
      `${url.replace("http:", "ws:").replace(config.serve.path, "")}${config.streaming.streamPath}`,
    );
    ws.send(
      JSON.stringify({ event: "start", streamSid: streamId, start: { callSid: "request-uuid" } }),
    );
    await vi.waitFor(() =>
      expect(provider.hasRegisteredStream("request-uuid", streamId)).toBe(true),
    );
    const callbacks = mocks.createTranscription.mock.calls.at(-1)?.[0];
    if (!callbacks) {
      throw new Error("Expected connected transcription session");
    }
    const audio = async (byte: number, frames: number) => {
      const payload = Buffer.alloc(160, byte).toString("base64");
      for (let index = 0; index < frames; index += 1) {
        ws.send(JSON.stringify({ event: "media", streamSid: streamId, media: { payload } }));
      }
      const pong = once(ws, "pong");
      ws.ping();
      await pong;
    };
    return { ws, callbacks, audio, streamId };
  };
  const expectPlayback = (...texts: string[]) =>
    expect(provider.playTtsCalls.map((entry) => entry.text)).toEqual(texts);
  return { manager, provider, server, callId: started.callId, speech, openStream, expectPlayback };
}

async function responseAt(index: number) {
  await vi.waitFor(() => expect(pendingResponses.length).toBeGreaterThan(index));
  const response = pendingResponses[index];
  const completion = responseCompletions[index];
  const playbackWait = playbackWaits[index];
  const early = mocks.generate.mock.calls[index]?.[0].onEarlyText;
  expect(responseCompletions).toHaveLength(pendingResponses.length);
  if (!response || !early || !completion || !playbackWait) {
    throw new Error("Expected pending response and early delivery callback");
  }
  return {
    early,
    playbackEntered: playbackWait.entered.promise,
    isPlaybackWaiting: () => !playbackWait.settled,
    finish: async (text: string) => {
      response.resolve({ text, deliveredEarly: false });
      await completion.promise;
    },
    fail: async (error: string | Error) => {
      if (typeof error === "string") {
        response.resolve({ text: null, deliveredEarly: false, error });
      } else {
        response.reject(error);
      }
      await completion.promise;
    },
  };
}

async function withPausedPersistence(
  manager: CallManager,
  run: (
    persistence: { entered: Promise<void>; release: () => void },
    processEvent: MockInstance<CallManager["processEvent"]>,
  ) => Promise<void>,
) {
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  const persist = callStore.persistCallRecord;
  const spy = vi.spyOn(callStore, "persistCallRecord").mockImplementationOnce(async (...args) => {
    entered.resolve();
    await release.promise;
    await persist(...args);
  });
  const processEvent = vi.spyOn(manager, "processEvent");
  try {
    await run({ entered: entered.promise, release: () => release.resolve() }, processEvent);
  } finally {
    release.resolve();
    spy.mockRestore();
    processEvent.mockRestore();
  }
}

type TestCall = Awaited<ReturnType<typeof startCall>>;
function useStreamPlayback(call: TestCall, stream: Awaited<ReturnType<TestCall["openStream"]>>) {
  const handler = call.server.getMediaStreamHandler();
  if (!handler) {
    throw new Error("Expected media stream handler");
  }
  const provider = call.provider.streamOwner;
  provider.setMediaStreamHandler(handler);
  provider.setTTSProvider({
    synthesisTimeoutMs: 1000,
    synthesizeForTelephony: async () => Buffer.alloc(160, 0x80),
  });
  const mark = createDeferred<string>();
  const returned = createDeferred<void>();
  const speech: Buffer[] = [];
  let firstMark: string | undefined;
  stream.ws.on("message", (data) => {
    const message = JSON.parse(rawDataToString(data)) as {
      event: string;
      mark?: { name: string };
      media?: { payload: string };
    };
    if (message.event === "media" && message.media) {
      const frame = Buffer.from(message.media.payload, "base64");
      if (frame.some((byte) => byte !== 0xff)) {
        speech.push(frame);
      }
    }
    if (message.event === "mark" && message.mark) {
      if (!firstMark) {
        firstMark = message.mark.name;
        mark.resolve(firstMark);
      } else {
        stream.ws.send(
          JSON.stringify({ event: "mark", streamSid: stream.streamId, mark: message.mark }),
        );
      }
    }
  });
  call.provider.clearTtsQueue.mockImplementation(() => provider.clearTtsQueue("request-uuid"));
  const playback = vi.spyOn(call.provider, "playTts").mockImplementation(async (input) => {
    expect(provider.hasRegisteredStream(input.providerCallId, stream.streamId)).toBe(true);
    const result = await provider.playTts(input);
    returned.resolve();
    return result;
  });
  return {
    handler,
    playback,
    speech,
    firstMark: mark.promise,
    returned: returned.promise,
    acknowledge: async () => {
      const name = await mark.promise;
      stream.ws.send(JSON.stringify({ event: "mark", streamSid: stream.streamId, mark: { name } }));
    },
  };
}

async function deliverAcrossIgnoredEvent(
  call: TestCall,
  first: Awaited<ReturnType<typeof responseAt>>,
  interrupt: () => Promise<void>,
) {
  await withPausedPersistence(call.manager, async (persistence, processEvent) => {
    const delivery = first.early("current reply");
    await persistence.entered;
    const event = interrupt();
    await vi.waitFor(() => expect(processEvent).toHaveBeenCalledOnce());
    persistence.release();
    await event;
    expect(await delivery).toBe(true);
  });
}

beforeEach(() => {
  state.setup();
  mocks.createTranscription.mockClear();
  mocks.generate.mockReset().mockImplementation(async () => {
    const response = createDeferred<ResponseResult>();
    pendingResponses.push(response);
    return response.promise;
  });
});
afterEach(async () => {
  for (const response of pendingResponses.splice(0)) {
    response.resolve({ text: "", deliveredEarly: false });
  }
  for (const server of servers.splice(0)) {
    await server.stop();
  }
  await Promise.all(responseCompletions.splice(0).map((completion) => completion.promise));
  playbackWaits.length = 0;
  for (const manager of managers.splice(0)) {
    await finalizeTestManagerCalls(manager);
  }
  await state.cleanup();
});

describe("automatic phone reply ownership", () => {
  it.each(["reported", "thrown"])(
    "speaks once for a %s generation failure and accepts the next turn",
    async (kind) => {
      const call = await startCall();
      await call.speech("first question");
      const first = await responseAt(0);
      const detail = "provider failed: synthetic-private-detail";
      await first.fail(kind === "reported" ? detail : new Error(detail));
      call.expectPlayback("Sorry, I hit a problem working out a response. Please try again.");
      expect(call.provider.playTtsCalls[0]?.listenAfterPlayback).toBe(true);
      await call.speech("next question");
      await (await responseAt(1)).finish("Here is your answer.");
      call.expectPlayback(
        "Sorry, I hit a problem working out a response. Please try again.",
        "Here is your answer.",
      );
    },
  );

  it.each(["delivered", "superseded"])("keeps a failed %s turn silent", async (kind) => {
    const call = await startCall();
    await call.speech("first question");
    const first = await responseAt(0);
    if (kind === "delivered") {
      expect(await first.early("Already answered.")).toBe(true);
    } else {
      await call.speech("replacement question");
    }
    await first.fail(new Error("generation timed out"));
    call.expectPlayback(...(kind === "delivered" ? ["Already answered."] : []));
    if (kind === "superseded") {
      await (await responseAt(1)).finish("Replacement answer.");
      call.expectPlayback("Replacement answer.");
    }
  });

  it("does not retry a failed fallback playback and keeps the call usable", async () => {
    const call = await startCall();
    const playback = vi
      .spyOn(call.provider, "playTts")
      .mockRejectedValueOnce(new Error("TTS unavailable"));
    await call.speech("first question");
    await (await responseAt(0)).fail("generation failed");
    expect(playback).toHaveBeenCalledOnce();
    expect(call.manager.getCall(call.callId)?.state).toBe("listening");
    await call.speech("next question");
    await (await responseAt(1)).finish("Recovered.");
    call.expectPlayback("Recovered.");
  });

  it.each(["stream-partial", "webhook"] as const)(
    "orders pending playback behind caller speech (%s)",
    async (kind) => {
      const streaming = kind !== "webhook";
      const call = await startCall(streaming);
      const callbacks = streaming
        ? (await call.openStream("stream-pending-write")).callbacks
        : undefined;
      const question = async (text: string) =>
        callbacks ? callbacks.onTranscript?.(text) : call.speech(text);
      await question("first question");
      const first = await responseAt(0);
      await withPausedPersistence(call.manager, async (persistence, processEvent) => {
        const delivery = first.early("obsolete early reply");
        await persistence.entered;
        call.expectPlayback();
        const speech = callbacks ? undefined : call.speech("replacement question", false);
        if (callbacks) {
          callbacks.onPartial?.("wait");
          expect(call.provider.clearTtsQueue).toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(processEvent).toHaveBeenCalledOnce());
          call.expectPlayback();
        }
        persistence.release();
        await speech;
        call.expectPlayback();
        await question("replacement question");
        expect(await delivery).toBe(false);
        await first.finish(streaming ? "obsolete final reply" : "");
        const second = await responseAt(1);
        await second.finish("current reply");
        call.expectPlayback("current reply");
      });
    },
  );

  it.each([
    { generationPending: false, speechStart: false, partial: true, blankFinal: false },
    { generationPending: true, speechStart: false, partial: true, blankFinal: false },
    { generationPending: false, speechStart: true, partial: true, blankFinal: false },
    { generationPending: false, speechStart: true, partial: false, blankFinal: false },
    { generationPending: false, speechStart: false, partial: true, blankFinal: true },
  ])(
    "recovers the same answer after quiet input (generation pending=$generationPending, speech-start=$speechStart, partial=$partial, blank-final=$blankFinal)",
    async ({ generationPending, speechStart, partial, blankFinal }) => {
      const call = await startCall(true);
      const { callbacks, audio } = await call.openStream("stream-quiet-recovery");
      callbacks.onTranscript?.("first question");
      const first = await responseAt(0);
      const interrupt = () => {
        if (speechStart) {
          callbacks.onSpeechStart?.();
        }
        if (partial) {
          callbacks.onPartial?.("uh");
        }
      };
      interrupt();
      const completion = generationPending ? undefined : first.finish("Here is your answer.");
      await audio(0x80, 200);
      await audio(0xff, 99);
      await audio(0x80, 1);
      await audio(0xff, 99);
      interrupt();
      await audio(0xff, 99);
      call.expectPlayback();
      if (blankFinal) {
        callbacks.onTranscript?.(" \t\n");
      }
      await audio(0xff, 1);
      await (completion ?? first.finish("Here is your answer."));
      call.expectPlayback("Here is your answer.");
      await audio(0xff, 100);
      call.expectPlayback("Here is your answer.");
      expect(mocks.generate).toHaveBeenCalledOnce();
      expect(
        call.manager
          .getCall(call.callId)
          ?.transcript.filter((entry) => entry.speaker === "bot")
          .map((entry) => entry.text),
      ).toEqual(["Here is your answer."]);
    },
  );

  it("keeps a configured endpointing pause within the caller turn", async () => {
    const call = await startCall(true, { endpointingMs: 3_000 });
    const { callbacks, audio } = await call.openStream("stream-configured-pause");
    expect(mocks.createTranscription.mock.calls.at(-1)?.[0].providerConfig.endpointingMs).toBe(
      3_000,
    );
    callbacks.onTranscript?.("Explain the first route.");
    const first = await responseAt(0);
    callbacks.onPartial?.("I want");
    const completion = first.finish("Take the original route.");
    await first.playbackEntered;
    expect(first.isPlaybackWaiting()).toBe(true);
    await audio(0xff, 125);
    expect(first.isPlaybackWaiting()).toBe(true);
    call.expectPlayback();
    await audio(0x80, 1);
    callbacks.onPartial?.("I want another route");
    await audio(0xff, 175);
    expect(first.isPlaybackWaiting()).toBe(true);
    call.expectPlayback();
    callbacks.onTranscript?.("I want another route.");
    await completion;
    await (await responseAt(1)).finish("Take the alternate route.");
    call.expectPlayback("Take the alternate route.");
    expect(mocks.generate).toHaveBeenCalledTimes(2);
  });

  it("holds playback interrupted during persistence until quiet input", async () => {
    const call = await startCall(true);
    const { callbacks, audio } = await call.openStream("stream-persist-recovery");
    callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    await withPausedPersistence(call.manager, async (persistence) => {
      const delivery = first.early("Held answer.");
      await persistence.entered;
      callbacks.onPartial?.("uh");
      persistence.release();
      await audio(0x80, 100);
      call.expectPlayback();
      await audio(0xff, 100);
      expect(await delivery).toBe(true);
      await first.finish("");
      call.expectPlayback("Held answer.");
    });
  });

  it("restarts interrupted stream playback without recording it twice", async () => {
    const call = await startCall(true);
    const stream = await call.openStream("stream-playback-recovery");
    const playback = useStreamPlayback(call, stream);
    stream.callbacks.onTranscript?.("first question");
    const completion = (await responseAt(0)).finish("Complete answer.");
    await playback.firstMark;
    stream.callbacks.onPartial?.("uh");
    await playback.returned;
    await stream.audio(0x80, 100);
    expect(playback.speech).toHaveLength(1);
    expect(
      call.manager.getCall(call.callId)?.transcript.filter((entry) => entry.speaker === "bot"),
    ).toEqual([]);
    await stream.audio(0xff, 100);
    await completion;
    expect(playback.playback.mock.calls.map(([input]) => input.text)).toEqual([
      "Complete answer.",
      "Complete answer.",
    ]);
    expect(playback.speech).toHaveLength(2);
    expect(
      call.manager
        .getCall(call.callId)
        ?.transcript.filter((entry) => entry.speaker === "bot")
        .map((entry) => entry.text),
    ).toEqual(["Complete answer."]);
    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it.each(["partial", "final"] as const)(
    "keeps completed stream playback while a later %s precedes its queued history write",
    async (laterSpeech) => {
      const call = await startCall(true);
      const stream = await call.openStream("stream-completed-history");
      const playback = useStreamPlayback(call, stream);
      const acknowledged = createDeferred<void>();
      const releaseMark = createDeferred<void>();
      const sendMarkAndWait = playback.handler.sendMarkAndWait.bind(playback.handler);
      vi.spyOn(playback.handler, "sendMarkAndWait").mockImplementationOnce(async (...args) => {
        await sendMarkAndWait(...args);
        acknowledged.resolve();
        await releaseMark.promise;
      });
      stream.callbacks.onTranscript?.("first question");
      const first = await responseAt(0);
      const completion = first.finish("Completed answer.");
      try {
        await playback.firstMark;
        await playback.acknowledge();
        await acknowledged.promise;
        await withPausedPersistence(call.manager, async (persistence) => {
          const active = call.manager.getCall(call.callId);
          if (!active) {
            throw new Error("Expected active call");
          }
          const mutation = call.manager.updateCallMetadata(active, (metadata) => metadata, {
            persist: true,
          });
          await persistence.entered;
          if (laterSpeech === "partial") {
            stream.callbacks.onPartial?.("uh");
          } else {
            stream.callbacks.onTranscript?.("replacement question");
          }
          releaseMark.resolve();
          await playback.returned;
          persistence.release();
          await mutation;
          if (laterSpeech === "partial") {
            await stream.audio(0xff, 100);
          }
          await completion;
          if (laterSpeech === "final") {
            await (await responseAt(1)).finish("Replacement answer.");
          }
        });
        const expected =
          laterSpeech === "partial"
            ? ["Completed answer."]
            : ["Completed answer.", "Replacement answer."];
        expect(playback.playback.mock.calls.map(([input]) => input.text)).toEqual(expected);
        expect(playback.speech).toHaveLength(expected.length);
        expect(
          call.manager
            .getCall(call.callId)
            ?.transcript.filter((entry) => entry.speaker === "bot")
            .map((entry) => entry.text),
        ).toEqual(expected);
      } finally {
        releaseMark.resolve();
      }
    },
  );

  it("records native carrier acceptance even when a new turn arrives before its response", async () => {
    const call = await startCall();
    const accepted = createDeferred<void>();
    const release = createDeferred<void>();
    const playTts = call.provider.playTts.bind(call.provider);
    vi.spyOn(call.provider, "playTts").mockImplementationOnce(async (input) => {
      await playTts(input);
      accepted.resolve();
      await release.promise;
    });
    await call.speech("first question");
    const completion = (await responseAt(0)).finish("Accepted answer.");
    try {
      await accepted.promise;
      await call.speech("replacement question");
      release.resolve();
      await completion;
      await (await responseAt(1)).finish("Replacement answer.");
      call.expectPlayback("Accepted answer.", "Replacement answer.");
      expect(
        call.manager
          .getCall(call.callId)
          ?.transcript.filter((entry) => entry.speaker === "bot")
          .map((entry) => entry.text),
      ).toEqual(["Accepted answer.", "Replacement answer."]);
    } finally {
      release.resolve();
    }
  });

  it.each([
    { kind: "same final", text: "Early answer.", expected: ["Early answer."] },
    { kind: "different final", text: "Final answer.", expected: ["Final answer."] },
    {
      kind: "generation failure",
      text: "",
      expected: ["Sorry, I hit a problem working out a response. Please try again."],
    },
    { kind: "intentional silence", text: "", expected: [] },
  ])("settles overlapping early delivery and $kind once", async ({ kind, text, expected }) => {
    const call = await startCall(true);
    const stream = await call.openStream("stream-overlapping-delivery");
    stream.callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    stream.callbacks.onPartial?.("uh");
    const early = first.early("Early answer.");
    await first.playbackEntered;
    expect(first.isPlaybackWaiting()).toBe(true);
    const completion =
      kind === "generation failure" ? first.fail("generation failed") : first.finish(text);
    await stream.audio(0x80, 100);
    call.expectPlayback();
    await stream.audio(0xff, 100);
    await Promise.all([early, completion]);
    call.expectPlayback(...expected);
    expect(mocks.generate).toHaveBeenCalledOnce();
    expect(
      call.manager
        .getCall(call.callId)
        ?.transcript.filter((entry) => entry.speaker === "bot")
        .map((entry) => entry.text),
    ).toEqual(expected);
  });

  it("joins a different final with early stream playback already in progress", async () => {
    const call = await startCall(true);
    const stream = await call.openStream("stream-early-playing");
    const playback = useStreamPlayback(call, stream);
    stream.callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    const early = first.early("Early answer.");
    await playback.firstMark;
    const completion = first.finish("Final answer.");
    await stream.audio(0x80, 100);
    await playback.acknowledge();
    await Promise.all([early, completion]);
    expect(playback.playback.mock.calls.map(([input]) => input.text)).toEqual(["Early answer."]);
    expect(playback.speech).toHaveLength(1);
    expect(
      call.manager
        .getCall(call.callId)
        ?.transcript.filter((entry) => entry.speaker === "bot")
        .map((entry) => entry.text),
    ).toEqual(["Early answer."]);
  });

  it("delivers the final offer after an in-flight early playback fails", async () => {
    const call = await startCall(true);
    const stream = await call.openStream("stream-early-failure");
    const entered = createDeferred<void>();
    const release = createDeferred<void>();
    vi.spyOn(call.provider, "playTts").mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      throw new Error("TTS unavailable");
    });
    stream.callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    const early = first.early("Early answer.");
    try {
      await entered.promise;
      const completion = first.finish("Final answer.");
      await stream.audio(0x80, 100);
      release.resolve();
      await Promise.all([early, completion]);
      call.expectPlayback("Final answer.");
    } finally {
      release.resolve();
    }
  });

  it.each(["interrupted stream", "completed stream", "native carrier"] as const)(
    "continues an explicit prompt after %s playback",
    async (kind) => {
      const call = await startCall(kind !== "native carrier");
      const stream =
        kind === "native carrier" ? undefined : await call.openStream("stream-explicit-prompt");
      const playback = stream ? useStreamPlayback(call, stream) : undefined;
      await call.speech("A question before the explicit prompt.");
      const first = await responseAt(0);
      const listening = vi.spyOn(call.provider, "startListening");
      const prompt = `Please answer the ${kind} prompt.`;
      let settled: Awaited<ReturnType<CallManager["continueCall"]>> | undefined;
      const continuation = call.manager.continueCall(call.callId, prompt).then((result) => {
        settled = result;
        return result;
      });
      try {
        if (playback && stream) {
          await playback.firstMark;
          if (kind === "interrupted stream") {
            stream.callbacks.onPartial?.("wait");
          } else {
            await playback.acknowledge();
          }
          await playback.returned;
        }
        await vi.waitFor(() =>
          expect(listening.mock.calls.length > 0 || settled !== undefined).toBe(true),
        );
        expect({
          listening: listening.mock.calls.length,
          state: call.manager.getCall(call.callId)?.state,
          settled,
        }).toEqual({ listening: 1, state: "listening", settled: undefined });
        const listeningResult = listening.mock.results[0];
        if (!listeningResult || listeningResult.type !== "return") {
          throw new Error("Expected listening to start");
        }
        await listeningResult.value;
        expect(settled).toBeUndefined();
        expect(call.manager.getCall(call.callId)?.state).toBe("listening");
        const turnToken = call.provider.startListeningCalls[0]?.turnToken;
        if (stream) {
          expect(turnToken).toBeTypeOf("string");
          await call.speech("Uncorrelated answer.", true, "missing-token");
          await call.speech("Wrong turn answer.", true, "wrong-token", "wrong-turn");
          expect(settled).toBeUndefined();
          expect(
            call.manager
              .getCall(call.callId)
              ?.transcript.some((entry) => entry.text.endsWith("answer.")),
          ).toBe(false);
        } else {
          expect(turnToken).toBeUndefined();
        }
        await call.speech("Accepted caller answer.", true, "accepted-answer", turnToken);
        expect(await continuation).toEqual({
          success: true,
          transcript: "Accepted caller answer.",
        });
        await first.finish("Obsolete automatic answer.");
        expect(call.provider.stopListeningCalls).toHaveLength(1);
        expect(call.manager.getCall(call.callId)?.state).toBe("listening");
        expect(
          call.manager
            .getCall(call.callId)
            ?.transcript.filter((entry) => entry.speaker === "bot")
            .map((entry) => entry.text),
        ).toEqual(kind === "interrupted stream" ? [] : [prompt]);
        if (playback) {
          expect(playback.playback.mock.calls.map(([input]) => input.text)).toEqual([prompt]);
        } else {
          call.expectPlayback(prompt);
        }
        expect(mocks.generate).toHaveBeenCalledOnce();
      } finally {
        await call.manager.endCall(call.callId);
        await continuation;
      }
    },
  );

  it.each(["end", "stop", "disconnect"] as const)("settles a held answer on %s", async (action) => {
    const call = await startCall(true);
    const { callbacks, audio, ws } = await call.openStream("stream-held-shutdown");
    callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    callbacks.onPartial?.("uh");
    const completion = first.finish("Canceled answer.");
    await first.playbackEntered;
    expect(first.isPlaybackWaiting()).toBe(true);
    if (action === "end") {
      expect((await call.manager.endCall(call.callId)).success).toBe(true);
    } else if (action === "stop") {
      await call.manager.stop();
      managers.splice(managers.indexOf(call.manager), 1);
    } else {
      const closed = waitForClose(ws);
      ws.close();
      await closed;
    }
    await completion;
    if (action !== "disconnect") {
      await audio(0xff, 100);
    }
    call.expectPlayback();
  });

  it.each([false, true])(
    "recovers a final transcript interrupted during persistence (quiet before commit=%s)",
    async (quietBeforeCommit) => {
      const call = await startCall(true);
      const { callbacks, audio } = await call.openStream("stream-transcript-recovery");
      await withPausedPersistence(call.manager, async (persistence, processEvent) => {
        callbacks.onTranscript?.("first question");
        await persistence.entered;
        callbacks.onPartial?.("uh");
        const event = processEvent.mock.results.at(0);
        if (!event || event.type !== "return") {
          throw new Error("Expected admitted transcript persistence");
        }
        if (quietBeforeCommit) {
          await audio(0xff, 100);
        }
        persistence.release();
        await event.value;
        const first = await responseAt(0);
        const completion = first.finish("Held transcript answer.");
        if (!quietBeforeCommit) {
          await audio(0x80, 100);
          call.expectPlayback();
          await audio(0xff, 100);
        }
        await completion;
        call.expectPlayback("Held transcript answer.");
        expect(mocks.generate).toHaveBeenCalledOnce();
      });
    },
  );

  it("settles paused delivery when call records are reinitialized", async () => {
    const call = await startCall(true);
    const { callbacks } = await call.openStream("stream-reinitialize");
    callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    const original = call.manager.getCall(call.callId);
    if (!original) {
      throw new Error("Expected active call");
    }
    callbacks.onPartial?.("uh");
    const settled = vi.fn();
    const completion = first.finish("Retired reply.").then(settled);
    try {
      await call.manager.initialize(call.provider, "https://example.test/voice/webhook");
      expect(call.manager.getCall(call.callId)).not.toBe(original);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      expect(settled).toHaveBeenCalledOnce();
      call.expectPlayback();
    } finally {
      call.manager.invalidateAutoResponse(original);
      await completion;
    }
  });

  it("discards a paused pending-transcript reply when a newer final arrives", async () => {
    const call = await startCall(true);
    const { callbacks } = await call.openStream("stream-pending-transcript");
    const timestamp = Date.now();
    const transcript = (text: string) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(timestamp);
      try {
        callbacks.onTranscript?.(text);
      } finally {
        clock.mockRestore();
      }
    };
    await withPausedPersistence(call.manager, async (persistence, processEvent) => {
      transcript("obsolete question");
      await persistence.entered;
      const firstEvent = processEvent.mock.results.at(0);
      if (!firstEvent || firstEvent.type !== "return") {
        throw new Error("Expected admitted transcript persistence");
      }
      callbacks.onSpeechStart?.();
      callbacks.onPartial?.("wait");
      transcript("replacement question");
      persistence.release();
      await firstEvent.value;
      const current = await responseAt(0);
      expect(mocks.generate.mock.calls[0]?.[0].userMessage).toBe("replacement question");
      expect(call.manager.getCall(call.callId)?.transcript.map((entry) => entry.text)).toEqual([
        "obsolete question",
        "replacement question",
      ]);
      await current.finish("current reply");
      call.expectPlayback("current reply");
    });
  });

  it("keeps explicit speech available after a speech-start with no final transcript", async () => {
    const call = await startCall(true);
    const { callbacks } = await call.openStream("stream-1");
    callbacks.onSpeechStart?.();
    callbacks.onError?.(new Error("transcription failed"));
    expect(await call.manager.speak(call.callId, "Please try again")).toEqual({ success: true });
    call.expectPlayback("Please try again");
  });

  it("binds delivery to the exact live call rather than a restored copy of its ID", async () => {
    const call = await startCall();
    await call.speech("first question");
    const first = await responseAt(0);
    const original = call.manager.getCall(call.callId);
    await call.manager.initialize(call.provider, "https://example.test/voice/webhook");
    expect(call.manager.getCall(call.callId)).not.toBe(original);
    expect(await first.early("obsolete early reply")).toBe(false);
    await first.finish("obsolete final reply");
    call.expectPlayback();
  });

  it("keeps a reply for rejected turn tokens and revokes it when the waiting turn completes", async () => {
    const call = await startCall(true);
    await call.speech("first question");
    const first = await responseAt(0);
    const waiting = call.manager.continueCall(call.callId, "explicit prompt");
    await vi.waitFor(() => expect(call.provider.startListeningCalls).toHaveLength(1));
    const turnToken = call.provider.startListeningCalls.at(0)?.turnToken;
    if (!turnToken) {
      throw new Error("Expected explicit turn token");
    }
    await deliverAcrossIgnoredEvent(call, first, () =>
      call.speech("obsolete input", true, "mismatched-event", "old-token"),
    );
    call.expectPlayback("explicit prompt", "current reply");
    await call.speech("accepted input", true, "accepted-event", turnToken);
    expect(await waiting).toMatchObject({ success: true, transcript: "accepted input" });
    await first.finish("obsolete final reply");
    call.expectPlayback("explicit prompt", "current reply");
  });

  it("does not invalidate on a replayed transcript", async () => {
    const call = await startCall();
    await call.speech("first question", true, "same-event");
    const first = await responseAt(0);
    await deliverAcrossIgnoredEvent(call, first, () =>
      call.speech("first question", true, "same-event"),
    );
    await first.finish("");
    expect(await first.early("late callback after completion")).toBe(false);
    call.expectPlayback("current reply");
    expect(mocks.generate).toHaveBeenCalledTimes(1);
  });

  it("ignores a late final transcript from a predecessor stream", async () => {
    const call = await startCall(true);
    const old = await call.openStream("stream-old");
    old.callbacks.onTranscript?.("old question");
    await responseAt(0);
    const replacement = await call.openStream("stream-new");
    replacement.callbacks.onTranscript?.("new question");
    const current = await responseAt(1);
    call.provider.clearTtsQueue.mockClear();
    old.callbacks.onTranscript?.("late old transcript");
    expect(await current.early("current reply")).toBe(true);
    await current.finish("");
    expect(mocks.generate).toHaveBeenCalledTimes(2);
    expect(call.provider.clearTtsQueue).not.toHaveBeenCalled();
    call.expectPlayback("current reply");
  });

  it("fences a disconnected stream's generation without disrupting its replacement", async () => {
    const call = await startCall(true);
    const old = await call.openStream("stream-old");
    old.callbacks.onTranscript?.("old question");
    const first = await responseAt(0);
    old.callbacks.onPartial?.("uh");
    const replacement = await call.openStream("stream-new");
    replacement.callbacks.onTranscript?.("new question");
    const second = await responseAt(1);
    const closed = waitForClose(old.ws);
    old.ws.close();
    await closed;
    await first.finish("obsolete reply");
    await second.finish("replacement reply");
    call.expectPlayback("replacement reply");
    const disconnected = waitForClose(replacement.ws);
    replacement.callbacks.onTranscript?.("last question");
    const third = await responseAt(2);
    replacement.ws.close();
    await disconnected;
    await vi.waitFor(() => expect(call.provider.hasRegisteredStream("request-uuid")).toBe(false));
    await third.finish("disconnected reply");
    call.expectPlayback("replacement reply");
  });
});
