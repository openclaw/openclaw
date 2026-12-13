// @vitest-environment jsdom
import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import { createComponent } from "solid-js";
import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { loadSettings, patchSettings } from "../../app/settings.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { GatewaySpeechPlayback } from "../../lib/speech-playback.ts";
import { cleanupSolid, mountSolid } from "../../test-helpers/mount-solid.ts";
import { waitForFast } from "../../test-helpers/wait-for.ts";
import { renderComposerVoiceButtonSolid } from "./components/chat-composer-controls.tsx";
import { ComposerDictationSession } from "./composer-dictation-session.ts";
import { sessionResult } from "./composer-dictation.test-support.ts";
import { ComposerDictationOwner } from "./composer-dictation.ts";
import { MockDictationAudioContext, type MockAudioProcessor } from "./talk/input.test-support.ts";

type GatewayListener = (event: GatewayEventFrame) => void;
const listeners = new Set<GatewayListener>();
const controllers: ComposerDictationOwner[] = [];
const processors: MockAudioProcessor[] = [];
const audios: MockAudio[] = [];
let speechStarted = createDeferred();
let request: ReturnType<
  typeof vi.fn<(method: string, params: Record<string, unknown>) => Promise<unknown>>
>;
let getUserMedia: ReturnType<typeof vi.fn<() => Promise<ReturnType<typeof microphone>>>>;

class MockAudio extends EventTarget {
  readonly pause = vi.fn();
  readonly load = vi.fn();
  readonly removeAttribute = vi.fn();
  readonly play = vi.fn(async () => {
    if (this.src.startsWith("blob:")) {
      speechStarted.resolve();
    }
  });

  constructor(public src: string) {
    super();
    audios.push(this);
  }
}

const microphone = (stop = vi.fn()) => ({
  getTracks: () => [Object.assign(new EventTarget(), { stop })],
});
class MockAudioContext extends MockDictationAudioContext {
  override createScriptProcessor() {
    const processor = super.createScriptProcessor();
    processors.push(processor);
    return processor;
  }
}

function createClient(): GatewayBrowserClient {
  return {
    connected: true,
    connectionGeneration: 0,
    addEventListener: vi.fn((listener: GatewayListener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    request,
  } as unknown as GatewayBrowserClient;
}

function emit(payload: Record<string, unknown>): void {
  for (const listener of listeners) {
    listener({
      event: "talk.event",
      payload: { transcriptionSessionId: "dictation-1", ...payload },
    } as GatewayEventFrame);
  }
}

function transcript(text: string, transcriptionSessionId = "dictation-1") {
  emit({ transcriptionSessionId, type: "transcript", text, final: true });
}

function recordRequests(create = async () => sessionResult()) {
  const order: string[] = [];
  request.mockImplementation(async (method, params) => {
    order.push(method);
    return method === "talk.session.create" ? create() : params;
  });
  return order;
}

function expectAppended(sessionId = "dictation-1") {
  expect(request).toHaveBeenCalledWith("talk.session.appendAudio", {
    sessionId,
    audioBase64: "/4AA",
  });
}

function expectClosed(sessionId = "dictation-1", discard = false) {
  expect(request).toHaveBeenCalledWith(
    "talk.session.close",
    { sessionId, ...(discard ? { discard: true } : {}) },
    { timeoutMs: null },
  );
}

function captureAudio(samples = new Float32Array([0, 1, -1])) {
  const processor = processors.at(-1);
  assert.isDefined(processor);
  processor.onaudioprocess?.({
    inputBuffer: { getChannelData: () => samples },
  });
}

function click(target: HTMLElement, detail = 1) {
  target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
}

type ControllerOptions = ConstructorParameters<typeof ComposerDictationOwner>[0];
function createHarness(overrides: Omit<Partial<ControllerOptions>, "client"> = {}) {
  const callbacks = { onCommit: vi.fn(), onError: vi.fn() };
  const options = {
    client: createClient(),
    connected: true,
    enabled: true,
    realtimeTalkActive: false,
    ...callbacks,
    ...overrides,
  };
  const controller = new ComposerDictationOwner(options);
  controllers.push(controller);
  return { controller, options, ...callbacks };
}

function createButtonHarness() {
  const container = document.createElement("div");
  document.body.append(container);
  const harness = createHarness();
  const { controller } = harness;
  mountSolid(
    () => {
      const owner = projectOwner(controller, (value) => value);
      return createComponent(renderComposerVoiceButtonSolid, {
        connected: true,
        readDictation: owner.read,
      });
    },
    { container },
  );
  const target = container.querySelector("button");
  assert.isNotNull(target);
  return { ...harness, target };
}

async function startDirect(controller: ComposerDictationOwner) {
  const start = vi.spyOn(ComposerDictationSession.prototype, "start");
  expect(controller.startDirect()).toBe(true);
  await vi.dynamicImportSettled();
  const started = start.mock.results[0];
  assert.isDefined(started);
  await started.value;
}

async function startUntilSessionRequest(controller: ComposerDictationOwner) {
  expect(controller.startDirect()).toBe(true);
  await vi.advanceTimersByTimeAsync(0);
  await waitForFast(() =>
    expect(request).toHaveBeenCalledWith("talk.session.create", expect.anything()),
  );
}

async function startOverlappingRecordings() {
  let created = 0;
  request.mockImplementation(async (method) =>
    method === "talk.session.create" ? sessionResult(`dictation-${++created}`) : { ok: true },
  );
  const harness = createHarness();
  const { controller } = harness;
  await startDirect(controller);
  const first = controller.finishActive();
  await startDirect(controller);
  return { ...harness, first };
}

function captureStop() {
  const stop = vi.fn();
  getUserMedia.mockResolvedValue(microphone(stop));
  return stop;
}
function expectCommit(onCommit: ReturnType<typeof vi.fn>, preview: string) {
  if (preview) {
    expect(onCommit).toHaveBeenCalledExactlyOnceWith(preview, true);
  } else {
    expect(onCommit).not.toHaveBeenCalled();
  }
}
function latestAudio() {
  const audio = audios.at(-1);
  assert.isDefined(audio);
  return audio;
}

beforeEach(() => {
  vi.useFakeTimers();
  listeners.clear();
  processors.length = 0;
  audios.length = 0;
  speechStarted = createDeferred();
  request = vi.fn(async (method: string) => {
    if (method === "tts.speak") {
      return { audioBase64: "UklGRg==", mimeType: "audio/wav", provider: "openai" };
    }
    if (method === "talk.session.create") {
      return sessionResult();
    }
    return { ok: true };
  });
  getUserMedia = vi.fn(async () => microphone());
  Object.defineProperty(globalThis.navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  vi.stubGlobal("AudioContext", MockAudioContext);
  vi.stubGlobal("Audio", MockAudio);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = vi.fn(() => "blob:synthetic-speech");
      static override revokeObjectURL = vi.fn();
    },
  );
});

afterEach(() => {
  for (const controller of controllers.splice(0)) {
    controller.dispose();
  }
  cleanupSolid();
  document.body.replaceChildren();
  listeners.clear();
  processors.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("ComposerDictationOwner", () => {
  it.each(["cancel", "restart", "draft switch"])(
    "does not revive a retired lazy capture after %s",
    async (transition) => {
      const start = vi.spyOn(ComposerDictationSession.prototype, "start");
      const { controller, options, onCommit, onError } = createHarness({ draftKey: "first" });
      expect(controller.startDirect()).toBe(true);
      expect(controller.connecting).toBe(true);
      expect(audios).toHaveLength(1);
      expect(getUserMedia).not.toHaveBeenCalled();

      if (transition === "draft switch") {
        controller.update({ ...options, draftKey: "next" });
      } else {
        controller.cancel();
      }
      if (transition === "restart") {
        expect(controller.startDirect()).toBe(true);
      }
      await vi.dynamicImportSettled();

      if (transition === "restart") {
        expect(start).toHaveBeenCalledOnce();
        const started = start.mock.results[0];
        assert.isDefined(started);
        await started.value;
        expect(getUserMedia).toHaveBeenCalledOnce();
        expect(request).toHaveBeenCalledExactlyOnceWith("talk.session.create", expect.anything());
        expect(controller.active).toBe(true);
      } else {
        expect(start).not.toHaveBeenCalled();
        expect(getUserMedia).not.toHaveBeenCalled();
        expect(request).not.toHaveBeenCalled();
        expect(controller.locksComposer).toBe(false);
      }
      expect(onCommit).not.toHaveBeenCalled();
      expect(onError).not.toHaveBeenCalled();
    },
  );

  it.each(["draft replacement", "Escape"])("discards active capture on %s", async (action) => {
    const { controller, options, onCommit } = createHarness({ draftKey: "first" });
    const stopTrack = captureStop();
    await startDirect(controller);
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(controller.active).toBe(true);
    emit({ type: "partial", text: "discard me" });
    const nextCommit = vi.fn();
    if (action === "draft replacement") {
      controller.update({ ...options, draftKey: "next", onCommit: nextCommit });
    } else {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
    transcript("Old draft final words");
    expect(controller.active).toBe(false);
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
    expect(nextCommit).not.toHaveBeenCalled();
    await waitForFast(() => expectClosed("dictation-1", true));
  });

  it.each(["recording", "finalizing", "retry"])(
    "Read aloud replaces dictation (%s)",
    async (phase) => {
      const stopTrack = captureStop();
      const { controller, onCommit, options } = createHarness();
      const previous = new GatewaySpeechPlayback();
      const next = new GatewaySpeechPlayback();
      const reading = previous.speak(options.client, "First message");
      try {
        await speechStarted.promise;
        const firstAudio = latestAudio();
        await startDirect(controller);
        expect(firstAudio.pause).toHaveBeenCalledTimes(2);
        await reading;
        expect(controller.active).toBe(true);
        captureAudio();
        let finished = phase !== "recording" ? controller.finishActive() : null;
        if (phase === "retry") {
          emit({ type: "error", message: "Provider failed" });
          await finished;
          finished = controller.retry();
          await vi.advanceTimersByTimeAsync(0);
        }
        speechStarted = createDeferred();
        const replacement = next.speak(options.client, "Second message");
        expect(controller.active).toBe(false);
        expect(stopTrack).toHaveBeenCalledOnce();
        await speechStarted.promise;
        await waitForFast(() => expectClosed("dictation-1", true));
        transcript("discard");
        emit({ type: "close", reason: "completed" });
        if (finished) {
          await expect(finished).resolves.toBe(false);
        }
        expect(onCommit).not.toHaveBeenCalled();
        const current = latestAudio();
        expect(current.pause).toHaveBeenCalledOnce();
        current.dispatchEvent(new Event("ended"));
        await replacement;
      } finally {
        previous.stop();
        next.stop();
      }
    },
  );

  it("keeps captured text and releases dictation on microphone loss when error delivery throws", async () => {
    const { controller, onCommit, onError } = createHarness();
    const committed = createDeferred<string>();
    onCommit.mockImplementation((text: string) => committed.resolve(text));
    const track = Object.assign(new EventTarget(), { stop: vi.fn() });
    const addListener = vi.spyOn(track, "addEventListener");
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [track] });

    await startDirect(controller);
    emit({ type: "partial", text: "Keep these words" });
    onError.mockImplementation(() => {
      throw new Error("error display failed");
    });

    const ended = addListener.mock.calls[0]?.[1];
    expect(() => {
      if (typeof ended === "function") {
        ended(new Event("ended"));
      }
    }).toThrow("error display failed");

    expect(onError).toHaveBeenCalledWith(expect.stringContaining("Microphone"), {
      kind: "interrupted",
      preservesText: true,
    });
    await expect(committed.promise).resolves.toBe("Keep these words");
    expect(onCommit).toHaveBeenCalledWith("Keep these words", true);
    expect(controller.active).toBe(false);
    expect(track.stop).toHaveBeenCalledOnce();
    expect(listeners.size).toBe(0);
    expect(processors[0]?.onaudioprocess).toBeNull();
    await waitForFast(() => expectClosed());
  });

  it("Escape discards startup finalization after Stop during session creation", async () => {
    const createStarted = createDeferred();
    const releaseCreate = createDeferred();
    const closeStarted = createDeferred();
    const release = createDeferred();
    const implementation = request.getMockImplementation();
    request.mockImplementation(async (method, params) => {
      if (method === "talk.session.create") {
        createStarted.resolve();
        await releaseCreate.promise;
      }
      if (method === "talk.session.close" && !params.discard) {
        closeStarted.resolve();
        await release.promise;
      }
      return implementation?.(method, params);
    });
    const h = createHarness();
    expect(h.controller.startDirect()).toBe(true);
    await createStarted.promise;
    const finishing = h.controller.finishActive();
    releaseCreate.resolve();
    await closeStarted.promise;
    expect(getUserMedia).not.toHaveBeenCalled();
    try {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await vi.advanceTimersByTimeAsync(0);
      expectClosed("dictation-1", true);
      transcript("discarded words");
      emit({ type: "close", reason: "completed" });
      await expect(finishing).resolves.toBe(false);
      expect(h.onCommit).not.toHaveBeenCalled();
    } finally {
      releaseCreate.resolve();
      release.resolve();
      h.controller.dispose();
    }
  });

  it.each(["draft switch", "session switch", "client switch"])(
    "unlocks immediately and rejects a pending result after %s",
    async (transition) => {
      const { promise: close, resolve: resolveClose } = createDeferred();
      let sessionsCreated = 0;
      request = vi.fn(async (method: string) => {
        if (method === "talk.session.create") {
          const sessionId = `dictation-${++sessionsCreated}`;
          return sessionResult(sessionId);
        }
        if (method === "talk.session.close") {
          return close;
        }
        return { ok: true };
      });
      const { controller, onCommit, onError, options } = createHarness({
        draftKey: "first",
        sessionKey: "first",
      });
      await startUntilSessionRequest(controller);
      emit({ type: "partial", text: "Old draft preview" });

      const committed = controller.finishActive();

      expect(controller).toMatchObject({ active: false, locksComposer: false });
      expect(onCommit).not.toHaveBeenCalled();
      await waitForFast(() => expectClosed());
      try {
        if (transition === "draft switch") {
          controller.update({ ...options, draftKey: "replacement" });
        } else if (transition === "session switch") {
          controller.update({ ...options, sessionKey: "replacement" });
        } else if (transition === "client switch") {
          controller.update({ ...options, client: createClient() });
        }
        controller.update(options);
        const currentPreview = "";
        expect(controller.transcript).toBe(currentPreview);
        emit({ type: "partial", text: "stale preview" });
        expect(controller.transcript).toBe(currentPreview);
        emit({ type: "error", message: "stale failure" });
        expect(onError).not.toHaveBeenCalled();
        transcript("late final");
        expect(controller.transcript).toBe(currentPreview);
        resolveClose();
        await expect(committed).resolves.toBe(false);
        expect(onCommit).not.toHaveBeenCalled();
      } finally {
        resolveClose();
        controller.dispose();
        await Promise.resolve();
      }
    },
  );

  it.each([false, true])(
    "keeps stopped dictation when a newer capture stops first: %s",
    async (stopNewer) => {
      const { controller, onCommit, options, first } = await startOverlappingRecordings();
      emit({ transcriptionSessionId: "dictation-2", type: "partial", text: "new preview" });
      const second = stopNewer ? controller.finishActive() : null;
      if (second) {
        transcript("Second words", "dictation-2");
        emit({ transcriptionSessionId: "dictation-2", type: "close", reason: "completed" });
        await vi.advanceTimersByTimeAsync(0);
        expect(onCommit).not.toHaveBeenCalled();
      }
      transcript("First words");
      emit({ type: "close", reason: "completed" });
      await expect(first).resolves.toBe(true);
      if (second) {
        await expect(second).resolves.toBe(true);
        expect(onCommit.mock.calls.map(([text]) => text)).toEqual(["First words", "Second words"]);
        expect(controller.transcribing).toBe(false);
      } else {
        expect(controller.active).toBe(true);
        expect(controller.transcript).toBe("new preview");
        expect(onCommit).toHaveBeenCalledExactlyOnceWith("First words", true, true);
        const otherVoice = new GatewaySpeechPlayback();
        otherVoice.prepare(options.client);
        expect(controller.active).toBe(false);
        otherVoice.stop();
      }
      expect(request).not.toHaveBeenCalledWith(
        "talk.session.close",
        { sessionId: "dictation-1", discard: true },
        expect.anything(),
      );
    },
  );

  it("keeps stopped text when the next recording cannot open its microphone", async () => {
    const { controller, onCommit } = createHarness();
    await startDirect(controller);
    const first = controller.finishActive();
    getUserMedia.mockRejectedValueOnce(new DOMException("blocked", "NotAllowedError"));
    expect(controller.startDirect()).toBe(true);
    await vi.dynamicImportSettled();
    await vi.advanceTimersByTimeAsync(0);
    transcript("Keep the earlier recording");
    emit({ type: "close", reason: "completed" });
    await expect(first).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("Keep the earlier recording", true);
  });

  it.each(["draft switch", "Escape", "dispose"])(
    "retires all pending recordings on %s",
    async (reason) => {
      const { controller, onCommit, options, first } = await startOverlappingRecordings();
      const second = controller.finishActive();
      if (reason === "draft switch") {
        controller.update({ ...options, draftKey: "next" });
      } else if (reason === "dispose") {
        controller.dispose();
      } else {
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      }
      transcript("Stale first");
      transcript("Stale second", "dictation-2");
      await expect(Promise.all([first, second])).resolves.toEqual([false, false]);
      expect(controller.transcribing).toBe(false);
      expect(onCommit).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      source: "Gateway",
      message: "Dictation can’t use the Gateway’s audio format.",
    },
    {
      source: "browser",
      message: "This browser can’t record the needed audio format.",
    },
  ])(
    "reports the unsupported $source dictation format and cleans up",
    async ({ source, message }) => {
      const gatewayMismatch = source === "Gateway";
      const order = recordRequests(async () => {
        const session = sessionResult();
        return gatewayMismatch
          ? { ...session, audio: { inputEncoding: "pcm16", inputSampleRateHz: 16_000 } }
          : session;
      });
      const stop = captureStop();
      const closeContext = vi.fn(async () => undefined);
      vi.stubGlobal(
        "AudioContext",
        class extends MockAudioContext {
          constructor() {
            super();
            if (!gatewayMismatch) {
              Object.defineProperty(this, "sampleRate", { value: 48_000 });
            }
          }
          override readonly close = closeContext;
        },
      );
      const { controller, onError, onCommit, target } = createButtonHarness();

      click(target);

      await waitForFast(() => expectClosed("dictation-1", true));
      expect(order).toEqual([
        "talk.session.create",
        ...(gatewayMismatch ? ["talk.session.close"] : []),
        "talk.session.close",
      ]);
      expect(onError).toHaveBeenCalledExactlyOnceWith(message, {
        kind: "start",
        preservesText: false,
      });
      expect(controller).toMatchObject({ active: false, locksComposer: false });
      expect(getUserMedia).toHaveBeenCalledTimes(gatewayMismatch ? 0 : 1);
      expect(stop).toHaveBeenCalledTimes(gatewayMismatch ? 0 : 1);
      expect(closeContext).toHaveBeenCalledOnce();
      expect(processors).toHaveLength(0);
      expect(onCommit).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      new DOMException("blocked", "NotAllowedError"),
      "Microphone access is blocked. If this site is blocked in your browser settings, allow microphone access and try again.",
    ],
    [
      Object.assign(new Error("Invalid constraint"), {
        name: "OverconstrainedError",
        constraint: "",
      }),
      "The selected microphone is unavailable. Choose another input or System default.",
    ],
  ])("returns to idle without switching microphones after %s", async (error, message) => {
    const settings = loadSettings();
    const device =
      error instanceof DOMException ? settings.realtimeTalkInputDeviceId : "selected-mic";
    patchSettings({ realtimeTalkInputDeviceId: device });
    getUserMedia.mockRejectedValueOnce(error);
    const { controller, onError } = createHarness();
    try {
      controller.startDirect();
      await waitForFast(() =>
        expect(onError).toHaveBeenCalledWith(message, { kind: "start", preservesText: false }),
      );
      expect(controller).toMatchObject({ active: false, locksComposer: false });
      expect(getUserMedia).toHaveBeenCalledOnce();
      await waitForFast(() => expectClosed("dictation-1", true));
      expect(loadSettings().realtimeTalkInputDeviceId).toBe(device);
    } finally {
      controller.dispose();
      patchSettings({ realtimeTalkInputDeviceId: settings.realtimeTalkInputDeviceId });
    }
  });

  it.each(["allow", "deny"])(
    "waits through a permission prompt that takes window focus (%s)",
    async (answer) => {
      const permission = createDeferred<ReturnType<typeof microphone>>();
      getUserMedia.mockReturnValueOnce(permission.promise);
      const { controller, onError } = createHarness();
      expect(controller.startDirect()).toBe(true);
      await waitForFast(() => expect(getUserMedia).toHaveBeenCalledOnce());

      window.dispatchEvent(new Event("blur"));
      vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      expect(controller.connecting).toBe(true);

      if (answer === "allow") {
        permission.resolve(microphone());
        await waitForFast(() => expect(processors).toHaveLength(1));
        expect(controller.connecting).toBe(true);
        captureAudio();
        await waitForFast(() =>
          expect(controller).toMatchObject({ active: true, connecting: false }),
        );
        expect(onError).not.toHaveBeenCalled();
        window.dispatchEvent(new Event("blur"));
        expect(controller.active).toBe(true);
      } else {
        permission.reject(new DOMException("denied", "NotAllowedError"));
        await waitForFast(() =>
          expect(onError).toHaveBeenCalledWith(
            "Microphone access is blocked. If this site is blocked in your browser settings, allow microphone access and try again.",
            { kind: "start", preservesText: false },
          ),
        );
        expect(controller.active).toBe(false);
      }
    },
  );

  it("keeps dictation capturing in the background until Stop", async () => {
    const order = recordRequests();
    const processor = vi.spyOn(MockAudioContext.prototype, "createScriptProcessor");
    const samplesPerFrame = 256;
    const stopTrack = vi.fn();
    getUserMedia.mockImplementation(async () => {
      order.push("microphone");
      return microphone(stopTrack);
    });
    const { controller, onCommit } = createHarness({
      sessionKey: "agent:researcher:conversation",
    });

    await startDirect(controller);
    expect(processor.mock.calls).toEqual([[samplesPerFrame, 1, 1]]);
    expect(request).toHaveBeenCalledWith("talk.session.create", {
      sessionKey: "agent:researcher:conversation",
      mode: "transcription",
      transport: "gateway-relay",
      brain: "none",
    });
    await waitForFast(() =>
      expect(order.slice(0, 2)).toEqual(["talk.session.create", "microphone"]),
    );
    captureAudio();
    await waitForFast(() => expect(controller).toMatchObject({ active: true, connecting: false }));
    await waitForFast(() => expectAppended());
    emit({ type: "partial", text: "hello wor" });
    expect(controller.transcript).toBe("hello wor");
    transcript("hello world");
    emit({ type: "partial", text: "next wor" });
    window.dispatchEvent(new Event("blur"));
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(controller).toMatchObject({ active: true, transcribing: false });
    expect(stopTrack).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
    request.mockClear();
    const frame = new Float32Array(samplesPerFrame);
    for (let i = 0; i < 4096 / samplesPerFrame; i++) {
      captureAudio(frame.fill(i % 2 ? -1 : 1));
    }
    await waitForFast(() => expect(request).toHaveBeenCalledTimes(1));
    const pair = "\x80".repeat(samplesPerFrame) + "\x00".repeat(samplesPerFrame);
    expect(request.mock.calls[0]?.[1].audioBase64).toBe(
      btoa(pair.repeat(4096 / (2 * samplesPerFrame))),
    );
    request.mockClear();
    captureAudio();
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalled();

    void controller.finishActive();
    window.dispatchEvent(new Event("blur"));
    document.dispatchEvent(new Event("visibilitychange"));
    expect(controller).toMatchObject({ finalizing: false, locksComposer: false });
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(onCommit).not.toHaveBeenCalled();
    transcript("next words");
    emit({ type: "close", reason: "completed" });
    await waitForFast(() => expectClosed());
    expectAppended();
    expect(request.mock.calls.map(([method]) => method)).toEqual([
      "talk.session.appendAudio",
      "talk.session.close",
    ]);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("hello world next words", true);
  });

  it("publishes pending transcription without locking the composer", async () => {
    const { controller, onCommit } = createHarness();
    await startDirect(controller);
    const changed = vi.fn();
    const unsubscribe = controller.subscribe(changed);
    const finished = controller.finishActive();
    expect(controller).toMatchObject({ active: false, locksComposer: false, transcribing: true });
    expect(changed).toHaveBeenCalled();
    changed.mockClear();
    transcript("Final words");
    emit({ type: "close", reason: "completed" });
    await expect(finished).resolves.toBe(true);
    expect(controller).toMatchObject({ transcribing: false });
    expect(changed).toHaveBeenCalled();
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("Final words", true);
    unsubscribe();
  });

  it.each(["completed", "timeout", "disconnect"])(
    "reports an empty %s drain once",
    async (outcome) => {
      const { controller, options, onError, onCommit } = createHarness();
      await startDirect(controller);
      const finished = controller.finishActive();
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "completed") {
        emit({ type: "close", reason: "completed" });
      } else if (outcome === "disconnect") {
        controller.update({ ...options, connected: false });
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
      }
      await expect(finished).resolves.toBe(false);
      expect(onCommit).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        outcome === "disconnect"
          ? "Dictation stopped because the Gateway disconnected."
          : "Couldn’t transcribe your voice.",
        { kind: "interrupted", preservesText: false },
      );
    },
  );

  it.each([
    ["", "error"],
    ["Keep the preview", "error"],
    ["", "timeout"],
    ["Keep the preview", "timeout"],
    ["Keep the preview", "disconnect"],
  ])("preserves %j when the final drain ends through %s", async (preview, outcome) => {
    const { controller, options, onCommit, onError } = createHarness();
    const publishedErrors: unknown[] = [];
    const unsubscribe = controller.subscribe(() => {
      publishedErrors.push(onError.mock.lastCall?.[0]);
    });
    await startDirect(controller);
    emit({ type: "partial", text: preview });
    const finished = controller.finishActive();
    if (outcome === "error") {
      transcript("failed result");
      emit({ type: "error", message: "Local transcription failed" });
      expect(onError).toHaveBeenCalledExactlyOnceWith("Local transcription failed", {
        kind: "interrupted",
        preservesText: Boolean(preview),
      });
    } else {
      await vi.advanceTimersByTimeAsync(0);
      if (outcome === "disconnect") {
        controller.update({ ...options, connected: false });
      } else {
        await vi.advanceTimersByTimeAsync(10_000);
      }
    }
    await expect(finished).resolves.toBe(Boolean(preview));
    expectCommit(onCommit, preview);
    if (outcome === "error") {
      expect(controller.locksComposer).toBe(false);
      expect(listeners.size).toBe(0);
      expect(publishedErrors).toContain("Local transcription failed");
    }
    unsubscribe();
  });

  it.each(["retry", "discard"])(
    "keeps later pending recordings ordered during %s",
    async (action) => {
      let created = 0;
      recordRequests(async () => sessionResult(`recording-${++created}`));
      const { controller, onCommit } = createHarness();
      await startDirect(controller);
      captureAudio();
      const first = controller.finishActive();
      await startDirect(controller);
      captureAudio();
      const second = controller.finishActive();
      emit({ transcriptionSessionId: "recording-1", type: "error", message: "First failed" });
      await expect(first).resolves.toBe(false);
      expect(controller.failedRecording).toBeDefined();
      expect(controller.transcribing).toBe(true);
      let retried: Promise<boolean> | undefined;
      if (action === "retry") {
        retried = controller.retry();
        await vi.advanceTimersByTimeAsync(0);
        expectAppended("recording-3");
        transcript("Recovered first", "recording-3");
        emit({ transcriptionSessionId: "recording-3", type: "close", reason: "completed" });
        await vi.advanceTimersByTimeAsync(0);
        expect(onCommit).not.toHaveBeenCalled();
        expect(controller.failedRecording?.retrying).toBe(true);
        expect(controller.failedRecording?.hasRecording).toBe(true);
        await expect(controller.retry()).resolves.toBe(false);
      } else {
        controller.discardRecovery();
        expect(controller.failedRecording).toBeUndefined();
      }
      transcript("Second words", "recording-2");
      emit({ transcriptionSessionId: "recording-2", type: "close", reason: "completed" });
      await expect(second).resolves.toBe(true);
      if (retried) {
        await expect(retried).resolves.toBe(true);
      }
      expect(onCommit.mock.calls).toEqual(
        action === "retry"
          ? [
              ["Second words", true],
              ["Recovered first", true],
            ]
          : [["Second words", true]],
      );
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(controller.transcribing).toBe(false);
    },
  );

  it("retains the recording when fresh retry admission is busy", async () => {
    const { controller, onCommit, onError } = createHarness();
    await startDirect(controller);
    captureAudio();
    const first = controller.finishActive();
    emit({ type: "error", message: "Provider failed" });
    await first;
    const recording = controller.failedRecording;
    request.mockImplementationOnce(async () => {
      throw new GatewayProtocolRequestError({
        code: "UNAVAILABLE",
        message: "Connection capacity reached",
        details: { code: "TALK_SESSION_CAPACITY" },
      });
    });
    await expect(controller.retry()).resolves.toBe(false);
    expect(controller.failedRecording).toBe(recording);
    expect(getUserMedia).toHaveBeenCalledOnce();
    const retried = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    expectAppended();
    transcript("Recovered words");
    emit({ type: "close", reason: "completed" });
    await expect(retried).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("Recovered words", true);
    expect(controller.failedRecording).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it.each(["escape", "draft", "replacement"])("releases retained audio on %s", async (action) => {
    const { controller, options, onCommit } = createHarness();
    await startDirect(controller);
    captureAudio();
    const finished = controller.finishActive();
    emit({ type: "error", message: "Provider failed" });
    await finished;
    const recording = controller.failedRecording;
    expect(recording?.hasRecording).toBe(true);
    if (action === "escape") {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    } else if (action === "draft") {
      controller.update({ ...options, draftKey: "other" });
    } else {
      await startDirect(controller);
    }
    expect(recording?.hasRecording).toBe(false);
    expect(controller.failedRecording).toBeUndefined();
    expect(onCommit).not.toHaveBeenCalled();
  });

  it("does not start recording after a cold tap is cancelled during the availability check", async () => {
    const ready = createDeferred<boolean>();
    const { controller } = createHarness({ readDictationReady: () => ready.promise });
    controller.startDirect();
    await controller.finishActive();
    ready.resolve(true);
    await vi.dynamicImportSettled();
    expect(request).not.toHaveBeenCalled();
    expect(getUserMedia).not.toHaveBeenCalled();
  });

  it("opens the microphone only after the Gateway admits the session", async () => {
    const created = createDeferred<ReturnType<typeof sessionResult>>();
    recordRequests(() => created.promise);
    const { controller } = createHarness();
    await startUntilSessionRequest(controller);
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(controller.connecting).toBe(true);

    created.resolve(sessionResult());
    await waitForFast(() => expect(processors).toHaveLength(1));
    expect(getUserMedia).toHaveBeenCalledOnce();
    captureAudio();
    expect(controller.connecting).toBe(false);
    await waitForFast(() => expectAppended());
  });

  it("stops startup when the admitted session fails during the permission prompt", async () => {
    const permission = createDeferred<ReturnType<typeof microphone>>();
    getUserMedia.mockReturnValueOnce(permission.promise);
    recordRequests();
    const { controller, onError } = createHarness();
    await startUntilSessionRequest(controller);
    await waitForFast(() => expect(getUserMedia).toHaveBeenCalledOnce());

    emit({ type: "error", message: "Provider connection failed" });
    await waitForFast(() =>
      expect(onError).toHaveBeenCalledWith(
        "Provider connection failed",
        expect.objectContaining({ kind: "interrupted" }),
      ),
    );
    permission.resolve(microphone());
    await vi.advanceTimersByTimeAsync(0);
    expect(processors).toHaveLength(0);
    expect(controller.active).toBe(false);
  });

  it("reports busy without opening the microphone when no Gateway session is free", async () => {
    recordRequests(async () => {
      throw new GatewayProtocolRequestError({
        code: "UNAVAILABLE",
        message: "Too many active transcription Talk sessions for this connection",
        retryable: true,
        details: { code: "TALK_SESSION_CAPACITY" },
      });
    });
    const { controller, onError } = createHarness();
    await startUntilSessionRequest(controller);
    await waitForFast(() =>
      expect(onError).toHaveBeenCalledExactlyOnceWith(
        "Dictation is busy finishing earlier recordings. Try again in a moment.",
        { kind: "busy", preservesText: false },
      ),
    );
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(controller).toMatchObject({ active: false, locksComposer: false });
  });

  it("closes late session creation after the bounded Stop wait", async () => {
    const created = createDeferred<ReturnType<typeof sessionResult>>();
    recordRequests(() => created.promise);
    const { controller } = createHarness();
    await startUntilSessionRequest(controller);
    const finished = controller.finishActive();
    await vi.advanceTimersByTimeAsync(10_000);
    await expect(finished).resolves.toBe(false);
    expect(controller.locksComposer).toBe(false);
    expect(request.mock.calls.map(([method]) => method)).not.toContain("talk.session.close");
    created.resolve(sessionResult("late-session"));
    await waitForFast(() => expectClosed("late-session"));
  });

  it("commits final text promptly when the Gateway disconnects during a partial drain", async () => {
    const harness = createHarness();
    await startUntilSessionRequest(harness.controller);
    transcript("keep this");
    emit({ type: "partial", text: "unfinished" });

    const disconnectedAt = Date.now();
    harness.controller.update({ ...harness.options, connected: false });
    await waitForFast(() => expectClosed());
    await waitForFast(() =>
      expect(harness.onCommit).toHaveBeenCalledWith("keep this unfinished", true),
    );
    expect(Date.now() - disconnectedAt).toBeLessThan(1000);
    expect(harness.onError).toHaveBeenCalledWith(
      "Dictation stopped because the Gateway disconnected.",
      { kind: "interrupted", preservesText: true },
    );
    expect(harness.onError).toHaveBeenCalledTimes(1);
    expect(harness.controller).toMatchObject({ finalizing: false, locksComposer: false });
    expectClosed();
  });

  it("retries a retained failure with the new connection's draft tracking", async () => {
    let created = 0;
    recordRequests(async () => ({
      ...sessionResult(`dictation-${++created}`),
      recoverDraft: true,
    }));
    const pending = new Set<string>();
    const tracked = vi.fn();
    const failure = vi.fn();
    const { controller, options, onCommit } = createHarness({
      sessionKey: "agent:main:dictation",
      onError: failure,
      recovery: {
        sessionId: "session-id",
        scopeIdentity: "scope",
        list: async () => [...pending],
        track: async (id, isCurrent) => {
          const current = isCurrent();
          tracked(id, current);
          if (current) {
            pending.add(id);
          }
          return current;
        },
        discard: async (id) => pending.delete(id),
        commit: async () => "saved",
      },
    });
    controller.update(options);
    await startDirect(controller);
    captureAudio();
    const first = controller.finishActive();
    emit({ transcriptionSessionId: "dictation-1", type: "error", message: "Provider failed" });
    await expect(first).resolves.toBe(false);
    Object.assign(options.client, { connected: false, connectionGeneration: 1 });
    controller.update({ ...options, connected: false });
    expect(failure).not.toHaveBeenCalled();
    expect(controller.failedRecording?.failureMessage).toBe("Provider failed");
    Object.assign(options.client, { connected: true });
    controller.update(options);
    const retried = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracked).toHaveBeenLastCalledWith("dictation-2", true);
    const appended = request.mock.calls.filter(([method]) => method === "talk.session.appendAudio");
    expect(appended).toHaveLength(2);
    expect(appended[1]?.[1].audioBase64).toBe(appended[0]?.[1].audioBase64);
    transcript("Recovered after reconnect", "dictation-2");
    emit({ transcriptionSessionId: "dictation-2", type: "close", reason: "completed" });
    await expect(retried).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("Recovered after reconnect", true, undefined, {
      id: "dictation-2",
      canSave: expect.any(Function),
    });
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(controller.failedRecording).toBeUndefined();
  });

  it.each(["recording", "awaiting Send"])(
    "recovers after disconnect while %s without committing a preview",
    async (phase) => {
      const saved = createDeferred<"saved">();
      const restore = vi.fn<NonNullable<ControllerOptions["recovery"]>["commit"]>(
        () => saved.promise,
      );
      const ready = { recordingId: "dictation-1", text: "Recovered final" };
      const pending = new Set<string>();
      let reads = 0;
      request.mockImplementation(async (method, params) => {
        if (method === "talk.session.create") {
          return { ...sessionResult(), recoverDraft: true };
        }
        if (method === "talk.dictation.recovery" && params.recordingId === ready.recordingId) {
          return reads++ === 0 ? { status: "pending" } : { status: "ready", text: ready.text };
        }
        return {};
      });
      const onRecovered = vi.fn();
      const { controller, options, onCommit } = createHarness({
        sessionKey: "agent:main:dictation",
        recovery: {
          sessionId: "session-id",
          scopeIdentity: "scope",
          list: async () => [...pending],
          track: async (id) => {
            pending.add(id);
            return true;
          },
          discard: async (id) => {
            pending.delete(id);
            return true;
          },
          commit: restore,
        },
        onRecovered,
      });
      controller.update(options);
      await startDirect(controller);
      expect(request).toHaveBeenCalledWith("talk.session.create", {
        mode: "transcription",
        transport: "gateway-relay",
        brain: "none",
        sessionKey: "agent:main:dictation",
        recoverDraft: true,
      });
      captureAudio();
      emit({ type: "partial", text: "Uncommitted preview" });
      expect(controller.transcript).toBe("Uncommitted preview");
      const pendingSend = phase === "awaiting Send" ? controller.finishForSend() : undefined;
      if (pendingSend) {
        await vi.advanceTimersByTimeAsync(0);
        expectClosed();
      }
      Object.assign(options.client, { connected: false, connectionGeneration: 1 });
      controller.update({ ...options, connected: false });
      expect(controller.transcript).toBe("");
      expect(controller.active).toBe(false);
      Object.assign(options.client, { connected: true });
      controller.update(options);
      if (pendingSend) {
        await expect(pendingSend).resolves.toBe(false);
      }
      expect(onCommit).not.toHaveBeenCalled();
      await waitForFast(() => expect(reads).toBe(1));
      await vi.advanceTimersByTimeAsync(2000);
      expect(restore).toHaveBeenCalledExactlyOnceWith(
        ready.recordingId,
        expect.any(Function),
        expect.any(Function),
      );
      expect(restore.mock.calls[0]?.[1]("")).toBe(ready.text);
      pending.delete(ready.recordingId);
      saved.resolve("saved");
      await vi.advanceTimersByTimeAsync(0);
      expect(request).toHaveBeenLastCalledWith("talk.dictation.recovery", {
        sessionKey: "agent:main:dictation",
        recordingId: ready.recordingId,
      });
      expect(onRecovered).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(reads).toBe(2);
    },
  );

  it("preserves the original recording when a tracked retry disconnects", async () => {
    let created = 0;
    recordRequests(async () => ({
      ...sessionResult(`dictation-${++created}`),
      recoverDraft: true,
    }));
    const { controller, options, onCommit } = createHarness({
      sessionKey: "agent:main:dictation",
      recovery: {
        sessionId: "session-id",
        scopeIdentity: "scope",
        list: async () => [],
        track: async () => true,
        discard: async () => true,
        commit: async () => "saved",
      },
    });
    await startDirect(controller);
    captureAudio();
    const first = controller.finishActive();
    emit({ type: "error", message: "Provider failed" });
    await expect(first).resolves.toBe(false);
    const recording = controller.failedRecording;
    assert(recording);
    const retry = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    expectAppended("dictation-2");
    Object.assign(options.client, { connected: false, connectionGeneration: 1 });
    controller.update({ ...options, connected: false });
    await expect(retry).resolves.toBe(false);
    expect(recording.hasRecording).toBe(true);
    expect(controller.failedRecording).toBe(recording);
    Object.assign(options.client, { connected: true });
    controller.update(options);
    const recovered = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    expectAppended("dictation-3");
    transcript("Recovered after retry disconnected", "dictation-3");
    emit({ transcriptionSessionId: "dictation-3", type: "close", reason: "completed" });
    await expect(recovered).resolves.toBe(true);
    expect(onCommit).toHaveBeenCalledOnce();
    expect(recording.hasRecording).toBe(false);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it("observes provider failure before pending draft tracking admits the microphone", async () => {
    const tracking = createDeferred<boolean>();
    const track = vi.fn(() => tracking.promise);
    recordRequests(async () => ({ ...sessionResult(), recoverDraft: true }));
    const { controller } = createHarness({
      sessionKey: "agent:main:dictation",
      recovery: {
        sessionId: "session-id",
        scopeIdentity: "scope",
        list: async () => [],
        track,
        discard: async () => true,
        commit: async () => "saved",
      },
    });
    controller.startDirect();
    await waitForFast(() => expect(track).toHaveBeenCalledOnce());
    emit({ type: "error", message: "Provider ended while tracking" });
    tracking.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(getUserMedia).not.toHaveBeenCalled();
    expect(controller.active).toBe(false);
  });

  it("offers a failed recording without letting its retry overtake earlier pending text", async () => {
    let created = 0;
    recordRequests(async () => sessionResult(`dictation-${++created}`));
    const { controller, onCommit } = createHarness();
    await startDirect(controller);
    captureAudio();
    const first = controller.finishActive();
    await startDirect(controller);
    captureAudio();
    const second = controller.finishActive();
    emit({ transcriptionSessionId: "dictation-2", type: "error", message: "Second failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.failedRecording?.recordingNumber).toBe(2);
    expect(controller.failedRecording?.failureMessage).toBe("Second failed");
    const retry = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    transcript("Second words", "dictation-3");
    emit({ transcriptionSessionId: "dictation-3", type: "close", reason: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommit).not.toHaveBeenCalled();
    expect(controller.failedRecording?.hasRecording).toBe(true);
    transcript("First words", "dictation-1");
    emit({ transcriptionSessionId: "dictation-1", type: "close", reason: "completed" });
    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    await expect(retry).resolves.toBe(true);
    expect(onCommit.mock.calls).toEqual([
      ["First words", true],
      ["Second words", true],
    ]);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("keeps an in-flight retry selected when an earlier recording fails", async () => {
    let created = 0;
    recordRequests(async () => sessionResult(`dictation-${++created}`));
    const { controller, onCommit } = createHarness();
    await startDirect(controller);
    captureAudio();
    const first = controller.finishActive();
    await startDirect(controller);
    captureAudio();
    const second = controller.finishActive();
    emit({ transcriptionSessionId: "dictation-2", type: "error", message: "Second failed" });
    await vi.advanceTimersByTimeAsync(0);
    const selected = controller.failedRecording;
    const retry = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    emit({ transcriptionSessionId: "dictation-1", type: "error", message: "First failed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(controller.failedRecording).toBe(selected);
    expect(controller.failedRecording?.retrying).toBe(true);
    await expect(controller.retry()).resolves.toBe(false);
    expect(created).toBe(3);
    controller.discardRecovery();
    await expect(first).resolves.toBe(false);
    await expect(second).resolves.toBe(false);
    await expect(retry).resolves.toBe(false);
    expect(selected?.hasRecording).toBe(false);
    expect(controller.failedRecording?.recordingNumber).toBe(1);
    expect(controller.failedRecording?.hasRecording).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("retires only the retained recording recovered by the Gateway", async () => {
    let created = 0;
    const pending = new Set<string>();
    let draft = "";
    const restored = vi.fn();
    request.mockImplementation(async (method, params) => {
      if (method === "talk.session.create") {
        return { ...sessionResult(`dictation-${++created}`), recoverDraft: true };
      }
      if (method === "talk.dictation.recovery") {
        return params.recordingId === "dictation-3"
          ? { status: "ready", text: "Recovered first" }
          : { status: "failed" };
      }
      return {};
    });
    const { controller, options, onCommit } = createHarness({
      sessionKey: "agent:main:dictation",
      onRecovered: restored,
      recovery: {
        sessionId: "session-id",
        scopeIdentity: "scope",
        list: async () => [...pending],
        track: async (id, isCurrent) => {
          if (!isCurrent()) {
            return false;
          }
          pending.add(id);
          return true;
        },
        discard: async (id) => pending.delete(id),
        commit: async (id, prepare, isCurrent) => {
          if (!isCurrent()) {
            return undefined;
          }
          const text = prepare(draft);
          if (text === undefined) {
            return undefined;
          }
          draft = text;
          pending.delete(id);
          return "saved";
        },
      },
    });
    controller.update(options);
    await startDirect(controller);
    captureAudio();
    const first = controller.finishActive();
    await startDirect(controller);
    captureAudio();
    const second = controller.finishActive();
    emit({ transcriptionSessionId: "dictation-1", type: "error", message: "Provider failed" });
    emit({ transcriptionSessionId: "dictation-2", type: "error", message: "Provider failed" });
    await first;
    await second;
    const recording = controller.failedRecording;
    assert(recording);
    const retry = controller.retry();
    await vi.advanceTimersByTimeAsync(0);
    Object.assign(options.client, { connected: false, connectionGeneration: 1 });
    controller.update({ ...options, connected: false });
    await expect(retry).resolves.toBe(false);
    expect(recording.hasRecording).toBe(true);
    Object.assign(options.client, { connected: true });
    controller.update(options);
    await waitForFast(() => expect(restored).toHaveBeenCalledOnce());
    expect(draft).toBe("Recovered first");
    expect(recording.hasRecording).toBe(false);
    expect(controller.failedRecording?.recordingNumber).toBe(2);
    expect(controller.failedRecording?.hasRecording).toBe(true);
    expect(controller.failedRecording?.failureMessage).toBe("Provider failed");
    expect(onCommit).not.toHaveBeenCalled();
    expect(getUserMedia).toHaveBeenCalledTimes(2);
  });

  it("drops a pending recovery lookup when the composer switches sessions", async () => {
    const pending = createDeferred<string[]>();
    const recovery = {
      sessionId: "original-session",
      scopeIdentity: "scope",
      list: vi.fn(() => pending.promise),
      track: vi.fn(async () => true),
      discard: vi.fn(async () => true),
      commit: vi.fn(async () => "saved" as const),
    };
    const { controller, options } = createHarness({
      sessionKey: "agent:main:original",
      recovery,
    });
    controller.update(options);
    expect(recovery.list).toHaveBeenCalledOnce();
    controller.update({ ...options, sessionKey: "agent:main:other", recovery: undefined });
    pending.resolve(["original-recording"]);
    await vi.advanceTimersByTimeAsync(0);
    expect(request).not.toHaveBeenCalled();
    expect(recovery.commit).not.toHaveBeenCalled();
    controller.dispose();
  });

  it.each([true, false])(
    "waits for draft tracking before opening the microphone (available: %s)",
    async (persisted) => {
      const tracking = createDeferred<boolean>();
      const track = vi.fn(() => tracking.promise);
      const discard = vi.fn(async () => true);
      request.mockImplementation(async (method) =>
        method === "talk.session.create" ? { ...sessionResult(), recoverDraft: true } : {},
      );
      const { controller, onCommit } = createHarness({
        sessionKey: "agent:main:dictation",
        recovery: {
          sessionId: "session-id",
          scopeIdentity: "scope",
          track,
          discard,
          list: async () => [],
          commit: async () => "handled",
        },
      });
      controller.startDirect();
      await waitForFast(() =>
        expect(track).toHaveBeenCalledExactlyOnceWith("dictation-1", expect.any(Function)),
      );
      expect(getUserMedia).not.toHaveBeenCalled();
      tracking.resolve(persisted);
      await waitForFast(() => expect(getUserMedia).toHaveBeenCalledOnce());
      captureAudio();
      if (persisted) {
        controller.cancel();
        expect(discard).toHaveBeenCalledExactlyOnceWith("dictation-1");
        expect(onCommit).not.toHaveBeenCalled();
      } else {
        const final = controller.finishActive();
        await vi.advanceTimersByTimeAsync(0);
        transcript("Normal dictation");
        emit({ type: "close" });
        await expect(final).resolves.toBe(true);
        expect(onCommit).toHaveBeenCalledExactlyOnceWith("Normal dictation", true);
        expect(discard).not.toHaveBeenCalled();
      }
    },
  );

  it("does not start dictation while Talk owns the microphone or when disabled", () => {
    const talk = createHarness({ realtimeTalkActive: true });
    expect(talk.controller.startDirect()).toBe(false);
    talk.controller.dispose();

    const disabled = createHarness({ enabled: false });
    expect(disabled.controller.startDirect()).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });
});

describe("composer microphone button", () => {
  it("starts dictation on one microphone tap and stops and keeps it on the next", async () => {
    const { controller, onCommit, target } = createButtonHarness();
    click(target);
    await waitForFast(() =>
      expect(request).toHaveBeenCalledWith("talk.session.create", expect.anything()),
    );
    transcript("keep recording");
    expect(controller.active).toBe(true);
    expect(onCommit).not.toHaveBeenCalled();
    click(target);
    await waitForFast(() => expectClosed());
    emit({ type: "close", reason: "completed" });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCommit).toHaveBeenCalledExactlyOnceWith("keep recording", true);
    expect(controller.active).toBe(false);
  });
});

it.each([false, true])(
  "waits for a prepared session before recording (cancel: %s)",
  async (cancel) => {
    const pending = createDeferred<string>();
    const prepareSession = vi.fn(() => pending.promise);
    const { controller } = createHarness({ prepareSession, readDictationReady: () => false });
    expect(controller.startDirect()).toBe(true);
    expect(prepareSession).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalledWith("talk.session.create", expect.anything());
    if (cancel) {
      controller.cancel();
    }
    pending.resolve("agent:main:prepared-draft");
    await vi.dynamicImportSettled();
    if (cancel) {
      expect(request).not.toHaveBeenCalledWith("talk.session.create", expect.anything());
      expect(controller.active).toBe(false);
    } else {
      expect(request).toHaveBeenCalledWith(
        "talk.session.create",
        expect.objectContaining({
          sessionKey: "agent:main:prepared-draft",
        }),
      );
    }
  },
);
