import { once } from "node:events";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { createTestPluginServiceScheduler } from "openclaw/plugin-sdk/plugin-test-api";
import type { RealtimeTranscriptionSessionCreateRequest } from "openclaw/plugin-sdk/realtime-transcription";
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
  private readonly streamOwner = new TwilioProvider({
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

async function startCall(streaming = false) {
  const config = normalizeVoiceCallConfig({
    enabled: true,
    provider: streaming ? "twilio" : "telnyx",
    fromNumber: "+15550000000",
    skipSignatureVerification: true,
    streaming: { enabled: streaming, provider: "test-transcription" },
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
    return {
      ...guard,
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
    return { ws, callbacks, audio };
  };
  const expectPlayback = (...texts: string[]) =>
    expect(provider.playTtsCalls.map((entry) => entry.text)).toEqual(texts);
  return { manager, provider, server, callId: started.callId, speech, openStream, expectPlayback };
}

async function responseAt(index: number) {
  await vi.waitFor(() => expect(pendingResponses.length).toBeGreaterThan(index));
  const response = pendingResponses[index];
  const completion = responseCompletions[index];
  const early = mocks.generate.mock.calls[index]?.[0].onEarlyText;
  expect(responseCompletions).toHaveLength(pendingResponses.length);
  if (!response || !early || !completion) {
    throw new Error("Expected pending response and early delivery callback");
  }
  return {
    early,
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

  it.each(["stream-partial", "stream-speech-partial", "webhook"] as const)(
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
          if (kind === "stream-speech-partial") {
            callbacks.onSpeechStart?.();
          }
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
    { generationPending: false, speechStart: false, partial: true },
    { generationPending: true, speechStart: false, partial: true },
    { generationPending: false, speechStart: true, partial: true },
    { generationPending: false, speechStart: true, partial: false },
  ])(
    "recovers the same answer after quiet input (generation pending=$generationPending, speech-start=$speechStart, partial=$partial)",
    async ({ generationPending, speechStart, partial }) => {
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
    const streamId = "stream-playback-recovery";
    const { callbacks, audio, ws } = await call.openStream(streamId);
    const handler = call.server.getMediaStreamHandler();
    if (!handler) {
      throw new Error("Expected media stream handler");
    }
    const firstMark = createDeferred<void>();
    const interrupted = createDeferred<void>();
    const spoken: string[] = [];
    let mediaFrames = 0;
    ws.on("message", (data) => {
      const message = JSON.parse(rawDataToString(data)) as {
        event: string;
        mark?: { name: string };
      };
      if (message.event === "media") {
        mediaFrames += 1;
      }
      if (message.event === "mark") {
        if (message.mark?.name === "reply-1") {
          firstMark.resolve();
        } else {
          ws.send(JSON.stringify({ event: "mark", streamSid: streamId, mark: message.mark }));
        }
      }
    });
    call.provider.clearTtsQueue.mockImplementation(() => handler.clearTtsQueue(streamId));
    vi.spyOn(call.provider, "playTts").mockImplementation(async ({ text }) => {
      spoken.push(text);
      const attempt = spoken.length;
      await handler.queueTts(streamId, async (signal) => {
        handler.sendAudio(streamId, Buffer.alloc(160, 0x80));
        await handler.sendMarkAndWait(streamId, `reply-${attempt}`, 20, signal);
      });
      if (attempt === 1) {
        interrupted.resolve();
      }
    });
    callbacks.onTranscript?.("first question");
    const completion = (await responseAt(0)).finish("Complete answer.");
    await firstMark.promise;
    callbacks.onPartial?.("uh");
    await interrupted.promise;
    await audio(0x80, 100);
    expect(spoken).toEqual(["Complete answer."]);
    expect(
      call.manager.getCall(call.callId)?.transcript.filter((entry) => entry.speaker === "bot"),
    ).toEqual([]);
    await audio(0xff, 100);
    await completion;
    expect(spoken).toEqual(["Complete answer.", "Complete answer."]);
    expect(mediaFrames).toBe(2);
    expect(
      call.manager
        .getCall(call.callId)
        ?.transcript.filter((entry) => entry.speaker === "bot")
        .map((entry) => entry.text),
    ).toEqual(["Complete answer."]);
    expect(mocks.generate).toHaveBeenCalledOnce();
  });

  it.each(["end", "stop", "disconnect"] as const)("settles a held answer on %s", async (action) => {
    const call = await startCall(true);
    const { callbacks, audio, ws } = await call.openStream("stream-held-shutdown");
    callbacks.onTranscript?.("first question");
    const first = await responseAt(0);
    callbacks.onPartial?.("uh");
    const completion = first.finish("Canceled answer.");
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
