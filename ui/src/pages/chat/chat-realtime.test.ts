// @vitest-environment jsdom
import { createEffect, createRoot, flush } from "solid-js";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayEventFrame } from "../../api/gateway.ts";
import { loadSettings, saveSettings } from "../../app/settings.ts";
import { t } from "../../i18n/index.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { GatewaySpeechPlayback, resolveSpeechTextLimit } from "../../lib/speech-playback.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  attachChatRealtimePageActions,
  createInitialChatRealtimeState,
  dismissRealtimeTalkError,
  stopChatRealtimeTalk,
  type ChatRealtimeState,
} from "./chat-realtime.ts";
import { RealtimeTalkConversation } from "./components/chat-realtime-row.ts";
import { RealtimeTalkSelectedMicrophoneError } from "./talk/capture.ts";
import { endedTalkPlacements } from "./talk/conversation-state.ts";
import type { RealtimeTalkCameraDevice } from "./talk/input.ts";
import { RealtimeTalkSession } from "./talk/session.ts";
import { submitRealtimeTalkConsult, type RealtimeTalkCallbacks } from "./talk/shared.ts";

type InspectableRealtimeTalkSession = {
  callbacks: RealtimeTalkCallbacks;
  options: { provider?: string; transport?: string };
  localOptions: { inputDeviceId?: string; videoDeviceId?: string };
};

let state: Parameters<typeof attachChatRealtimePageActions>[0];

function inspectSession(): InspectableRealtimeTalkSession {
  const session = read().realtimeTalkSession;
  if (!session) {
    throw new Error("expected realtime session");
  }
  return session as unknown as InspectableRealtimeTalkSession;
}

async function start() {
  await state.toggleRealtimeTalk();
  return inspectSession();
}

function mockVideo() {
  return vi.spyOn(RealtimeTalkSession.prototype, "setVideoEnabled").mockResolvedValue(undefined);
}

async function startVideo() {
  const session = await start();
  session.callbacks.onVideoCapability?.(true);
  return session;
}

function configure(settings: Partial<ReturnType<typeof loadSettings>>) {
  saveSettings({ ...loadSettings(), ...settings });
}

function transcript(callbacks: RealtimeTalkCallbacks, text: string) {
  callbacks.onTranscript?.({ role: "user", text, final: true, itemId: "same", order: 0 });
}

function read() {
  return state.realtimeTalk.snapshot;
}

function entries() {
  return read().realtimeTalkConversationState.entries;
}

function videoInputs(devices: RealtimeTalkCameraDevice[]) {
  return devices.map(({ deviceId, label }) => ({ deviceId, label, kind: "videoinput" }));
}

function preview(nextDeviceId: string, label: string) {
  const stream = {
    getVideoTracks: () => [{ getSettings: () => ({ deviceId: "front" }) } as MediaStreamTrack],
  } as unknown as MediaStream;
  state.realtimeTalk.update({
    realtimeTalkVideoStream: stream,
    realtimeTalkCameraDevices: [
      { deviceId: "front", label: "Front Camera" },
      { deviceId: nextDeviceId, label },
    ],
  });
  return stream;
}

let stopSpy: MockInstance<RealtimeTalkSession["stop"]>;
let startSpy: MockInstance<RealtimeTalkSession["start"]>;
let prepareSpy: MockInstance<GatewaySpeechPlayback["prepare"]>;

beforeEach(() => {
  vi.stubGlobal("localStorage", createStorageMock());
  prepareSpy = vi
    .spyOn(GatewaySpeechPlayback.prototype, "prepare")
    .mockImplementation(() => document.createElement("audio"));
  startSpy = vi.spyOn(RealtimeTalkSession.prototype, "start").mockResolvedValue(undefined);
  stopSpy = vi.spyOn(RealtimeTalkSession.prototype, "stop").mockResolvedValue(undefined);
  vi.spyOn(RealtimeTalkSession.prototype, "switchCamera").mockResolvedValue(undefined);
  const realtimeState = {
    client: {
      request: vi.fn(async () => ({ config: {} })),
      addEventListener: vi.fn(() => () => undefined),
    },
    connected: true,
    sessionKey: "main",
    chatMessages: [],
    ...createInitialChatRealtimeState(),
  } as unknown as ChatRealtimeState;
  state = {
    ...realtimeState,
    toolStreamById: new Map(),
    toolStreamOrder: [],
    chatToolMessages: [],
    chatStreamSegments: [],
  };
  attachChatRealtimePageActions(
    state,
    () => true,
    async () => {
      throw new Error("Unexpected split Talk send in realtime fixture");
    },
    () => resolveSpeechTextLimit(undefined),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  saveSettings(loadSettings());
  localStorage.clear();
  vi.unstubAllGlobals();
});

it.each([false, true])(
  "changes only audio while retaining captions and effective microphone (default recovery: %s)",
  async (useSystemDefault) => {
    configure({ realtimeTalkInputDeviceId: "usb-mic" });
    const listeners = new Set<(event: GatewayEventFrame) => void>();
    const request = vi.fn(async () => ({ ok: true }));
    state.client = {
      request,
      addEventListener: (listener: (event: GatewayEventFrame) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    } as unknown as ChatRealtimeState["client"];
    let creates = 0;
    const ids = new WeakMap<RealtimeTalkSession, string>();
    startSpy.mockImplementation(async function (this: RealtimeTalkSession) {
      ids.set(this, `voice-${++creates}`);
    });
    vi.spyOn(RealtimeTalkSession.prototype, "getVoiceSessionId").mockImplementation(function (
      this: RealtimeTalkSession,
    ) {
      return ids.get(this);
    });
    vi.spyOn(RealtimeTalkSession.prototype, "getTransport").mockReturnValue("webrtc");
    if (useSystemDefault) {
      startSpy.mockRejectedValueOnce(new RealtimeTalkSelectedMicrophoneError());
    }
    await state.toggleRealtimeTalk();
    if (useSystemDefault) {
      await read().realtimeTalkUseSystemDefault!();
    }
    const oldSession = read().realtimeTalkSession!;
    const old = inspectSession();
    old.callbacks.onTalkEvent?.({
      type: "tool.call",
      name: "openclaw_agent_consult",
      runId: "old-consult",
    });
    old.callbacks.onTranscript?.({ role: "user", text: "Old speech", final: true, itemId: "same" });
    stopSpy.mockImplementationOnce(async () => {
      old.callbacks.onTranscriptOrder?.([
        { itemId: "same", order: 1, transcriptId: "voice:voice-1:1" },
      ]);
    });
    old.callbacks.onTranscript?.({ role: "assistant", text: "Still speaking", final: false });
    state.realtimeTalk.update({ realtimeTalkVideoStream: {} as MediaStream });
    state.realtimeTalk.update({
      realtimeTalkCameraDevices: [{ deviceId: "old-camera", label: "Old camera" }],
    });
    for (const listener of listeners) {
      listener(
        gatewayEventFrame("talk.voice.change", {
          sessionKey: "main",
          voiceSessionId: "voice-1",
          voice: "spruce",
          changeId: "change-1",
          phase: "requested",
        }),
      );
    }
    await vi.waitFor(() => expect(creates).toBe(2));
    expect(state.sessionKey).toBe("main");
    expect(read().realtimeTalkSession).not.toBe(oldSession);
    expect(read().realtimeTalkConsultRunId).toBeNull();
    expect(read()).toMatchObject({
      realtimeTalkVideoStream: null,
      realtimeTalkCameraDevices: [],
    });
    expect(inspectSession().options).toMatchObject({
      voice: "spruce",
      voiceChangeId: "change-1",
      transport: "webrtc",
    });
    const replacement = inspectSession();
    expect(replacement.localOptions.inputDeviceId).toBe(useSystemDefault ? undefined : "usb-mic");
    transcript(replacement.callbacks, "New speech");
    replacement.callbacks.onTranscriptOrder?.([{ itemId: "same", order: 0 }]);
    transcript(old.callbacks, "Late old speech");
    old.callbacks.onTranscriptOrder?.([{ itemId: "same", order: 2, transcriptId: "stale" }]);
    expect(entries().map(({ transcriptId }) => transcriptId)).toEqual([
      "voice:voice-1:1",
      undefined,
      undefined,
    ]);
    expect(entries().map(({ text }) => text)).toEqual([
      "Old speech",
      "Still speaking",
      "New speech",
    ]);
    expect(new Set(entries().map(({ id }) => id)).size).toBe(3);
    expect(entries().every(({ isStreaming }) => !isStreaming)).toBe(true);
    expect(request.mock.calls).toEqual(
      Array.from({ length: useSystemDefault ? 2 : 1 }, () => ["talk.config", {}]),
    );
    replacement.callbacks.onTalkEvent?.({
      type: "session.ready",
    });
    await vi.waitFor(() =>
      expect(request).toHaveBeenCalledWith(
        "talk.voice.complete",
        { changeId: "change-1", voiceSessionId: "voice-2", outcome: "ready" },
        { timeoutMs: 70_000 },
      ),
    );
    await state.toggleRealtimeTalk();
    expect(entries()).toEqual([]);
    expect(listeners.size).toBe(0);
  },
);

it.each(["retained", "end", "navigation"])(
  "scopes close-time transcript IDs to %s",
  async (mode) => {
    const { callbacks } = await start();
    callbacks.onTranscript?.({ role: "assistant", text: "Answer", final: true, itemId: "answer" });
    stopSpy.mockImplementationOnce(async () => {
      callbacks.onTranscriptOrder?.([{ itemId: "answer", order: 1, transcriptId: "voice:call:1" }]);
    });
    if (mode === "end") {
      await state.toggleRealtimeTalk();
    } else {
      stopChatRealtimeTalk(state, { preserveConversation: mode === "retained" });
    }
    callbacks.onTranscriptOrder?.([{ itemId: "answer", order: 2, transcriptId: "stale" }]);
    expect(read().realtimeTalkSession).toBeNull();
    expect(entries().map(({ transcriptId }) => transcriptId)).toEqual(
      mode === "retained" ? ["voice:call:1"] : [],
    );
    expect(endedTalkPlacements(entries(), state.sessionKey)).toEqual(
      mode === "end"
        ? [expect.objectContaining({ transcriptId: "voice:call:1", afterMessageId: null })]
        : undefined,
    );
  },
);

it.each([false, true])("launches with persisted devices (blocked storage: %s)", async (blocked) => {
  if (blocked) {
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("blocked", "SecurityError");
    });
  }
  configure({ realtimeTalkInputDeviceId: "usb-mic", realtimeTalkVideoDeviceId: "desk-camera" });
  await start();
  expect(inspectSession().localOptions).toMatchObject({
    inputDeviceId: "usb-mic",
    videoDeviceId: "desk-camera",
  });
  expect(startSpy).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "keeps abort separate from the end chime (user stop: %s)",
  async (userStopped) => {
    await start();
    if (userStopped) {
      await state.toggleRealtimeTalk();
    } else {
      stopChatRealtimeTalk(state, { disposition: "abort" });
    }
    expect(stopSpy).toHaveBeenCalledExactlyOnceWith(
      { disposition: userStopped ? "detach" : "abort" },
      userStopped,
    );
  },
);

it.each([false, true])(
  "shows a failed End Talk only while the retired session owns the view (replacement: %s)",
  async (replacement) => {
    await start();
    const ending = createDeferred();
    stopSpy.mockReturnValueOnce(ending.promise);
    await state.toggleRealtimeTalk();
    if (replacement) {
      await state.toggleRealtimeTalk();
    }
    ending.reject(new Error("Provider did not acknowledge completion"));
    await Promise.resolve();
    expect(read().realtimeTalkDetail).toBe(
      replacement ? null : "Provider did not acknowledge completion",
    );
    expect(read().realtimeTalkStatus === "error").toBe(!replacement);
  },
);

it("retires the completed provider call and accepts a new Talk start on the next tap", async () => {
  const first = await start();
  first.callbacks.onStatus?.("listening");
  transcript(first.callbacks, "Keep this caption");
  first.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
  expect(read()).toMatchObject({
    realtimeTalkSession: null,
    realtimeTalkActive: false,
    realtimeTalkStatus: "idle",
    realtimeTalkDetail: "The remote Talk session ended.",
  });
  expect(entries().map((entry) => entry.text)).toEqual(["Keep this caption"]);
  await state.toggleRealtimeTalk();
  expect(startSpy).toHaveBeenCalledTimes(2);
  expect(read().realtimeTalkSession).not.toBeNull();
});

it("shows a late transcript error from the completed call without reactivating it", async () => {
  const first = await start();
  transcript(first.callbacks, "Saved locally");
  first.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
  first.callbacks.onStatus?.("error", "Voice transcript could not be saved");
  expect(read()).toMatchObject({
    realtimeTalkStatus: "error",
    realtimeTalkDetail: "Voice transcript could not be saved",
    realtimeTalkActive: false,
    realtimeTalkSession: null,
  });
  expect(entries().map((entry) => entry.text)).toEqual(["Saved locally"]);
  dismissRealtimeTalkError(state);
  expect(read()).toMatchObject({ realtimeTalkStatus: "idle", realtimeTalkDetail: null });
  expect(entries().map((entry) => entry.text)).toEqual(["Saved locally"]);
});

it("ignores an earlier call's save error after another call completes", async () => {
  const first = await start();
  first.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
  const second = await start();
  second.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
  first.callbacks.onStatus?.("error", "Stale transcript failure");
  expect(read()).toMatchObject({
    realtimeTalkStatus: "idle",
    realtimeTalkDetail: "The remote Talk session ended.",
    realtimeTalkSession: null,
  });
});

it.each(
  ["same", "replacement", "replacement-ended", "navigation", "disconnect"].flatMap((owner) =>
    [false, true].map((failed) => ({ owner, failed })),
  ),
)(
  "scopes late status to the ended conversation ($owner, failed: $failed)",
  async ({ owner, failed }) => {
    const first = await start();
    first.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
    if (owner === "replacement" || owner === "replacement-ended") {
      const second = await start();
      if (owner === "replacement-ended") {
        second.callbacks.onTalkEvent?.({ type: "session.closed", outcome: "completed" });
      }
    } else if (owner === "navigation") {
      state.sessionKey = "other";
    } else if (owner === "disconnect") {
      state.connected = false;
    }
    const previous = read();
    first.callbacks.onStatus?.(failed ? "error" : "idle", failed ? "Save failed" : undefined);
    if (owner === "same" && failed) {
      expect(read()).toMatchObject({
        realtimeTalkDetail: "Save failed",
        realtimeTalkActive: false,
      });
    } else {
      expect(read()).toBe(previous);
    }
  },
);

it.each(["microphone", "preparation"] as const)(
  "keeps an earlier question's placement after a failed Talk restart (%s)",
  async (failure) => {
    configure({ realtimeTalkInputDeviceId: "usb-mic" });
    state.chatMessages = [
      { role: "assistant", content: "Headlines.", __openclaw: { id: "reply" } },
    ];
    const { callbacks } = await start();
    callbacks.onTranscript?.({
      role: "user",
      text: "Which story?",
      final: true,
      itemId: "question",
      transcriptId: "voice:call:1",
    });
    state.chatMessages = [
      ...state.chatMessages,
      { role: "user", content: "Summarize it.", __openclaw: { id: "typed" } },
    ];
    await state.toggleRealtimeTalk();
    if (failure === "microphone") {
      startSpy.mockRejectedValueOnce(new RealtimeTalkSelectedMicrophoneError());
    } else {
      prepareSpy.mockImplementationOnce(() => {
        throw new Error("Playback unavailable");
      });
    }
    await state.toggleRealtimeTalk();
    expect(read().realtimeTalkStatus).toBe("error");
    expect(entries()).toEqual([]);
    if (failure === "microphone") {
      await read().realtimeTalkUseSystemDefault!();
      expect(inspectSession().localOptions.inputDeviceId).toBeUndefined();
    }
    expect(endedTalkPlacements(entries(), state.sessionKey)).toEqual([
      expect.objectContaining({ transcriptId: "voice:call:1", afterMessageId: "reply" }),
    ]);
  },
);

it("requires explicit one-shot consent and preserves the saved microphone for later calls", async () => {
  configure({ realtimeTalkInputDeviceId: "usb-mic" });
  startSpy.mockRejectedValueOnce(new RealtimeTalkSelectedMicrophoneError());
  await state.toggleRealtimeTalk();
  const retry = read().realtimeTalkUseSystemDefault;
  expect(retry).toBeTypeOf("function");
  expect(startSpy).toHaveBeenCalledOnce();
  expect(read().realtimeTalkActive).toBe(false);
  await Promise.all([retry!(), retry!()]);
  expect(startSpy).toHaveBeenCalledTimes(2);
  expect(inspectSession().localOptions.inputDeviceId).toBeUndefined();
  expect(read().realtimeTalkUseSystemDefault).toBeNull();
  expect(loadSettings().realtimeTalkInputDeviceId).toBe("usb-mic");
  await state.toggleRealtimeTalk();
  await state.toggleRealtimeTalk();
  expect(inspectSession().localOptions.inputDeviceId).toBe("usb-mic");
});

it.each(["dismiss", "route", "disconnect", "reconnect", "replacement"] as const)(
  "revokes retained microphone recovery after %s",
  async (event) => {
    startSpy.mockRejectedValueOnce(new RealtimeTalkSelectedMicrophoneError());
    await state.toggleRealtimeTalk();
    const retry = read().realtimeTalkUseSystemDefault!;
    if (event === "dismiss") {
      dismissRealtimeTalkError(state);
    } else if (event === "route") {
      state.sessionKey = "another-session";
    } else if (event === "disconnect") {
      state.connected = false;
    } else if (event === "reconnect") {
      stopChatRealtimeTalk(state);
      state.connected = true;
    } else {
      await state.toggleRealtimeTalk();
    }
    const calls = startSpy.mock.calls.length;
    await retry();
    state.connected = true;
    state.sessionKey = "main";
    await retry();
    expect(startSpy).toHaveBeenCalledTimes(calls);
  },
);

it.each(["failed", "cancelled", "succeeded"] as const)(
  "does not overwrite a newer preference when explicit recovery %s",
  async (outcome) => {
    configure({ realtimeTalkInputDeviceId: "usb-mic" });
    startSpy.mockRejectedValueOnce(new RealtimeTalkSelectedMicrophoneError());
    await state.toggleRealtimeTalk();
    let finish!: () => void;
    startSpy.mockImplementationOnce(
      () =>
        new Promise<void>((resolve, reject) => {
          finish = () =>
            outcome === "failed" ? reject(new Error("Microphone access is blocked")) : resolve();
        }),
    );
    const retry = read().realtimeTalkUseSystemDefault!();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    expect(inspectSession().localOptions.inputDeviceId).toBeUndefined();
    configure({ realtimeTalkInputDeviceId: "newer-mic" });
    if (outcome === "cancelled") {
      stopChatRealtimeTalk(state);
    }
    finish();
    await retry;
    expect(loadSettings().realtimeTalkInputDeviceId).toBe("newer-mic");
    expect(read().realtimeTalkUseSystemDefault).toBeNull();
    if (outcome === "failed") {
      expect(read().realtimeTalkDetail).toBe("Microphone access is blocked");
    }
  },
);

it("does not infer microphone recovery from error text", async () => {
  startSpy.mockRejectedValueOnce(new Error(new RealtimeTalkSelectedMicrophoneError().message));
  await state.toggleRealtimeTalk();
  expect(read()).toMatchObject({
    realtimeTalkStatus: "error",
    realtimeTalkUseSystemDefault: null,
  });
});

it.each([
  ["enables camera only after a video-capable voice session starts", false],
  ["does not change the remembered preference when the camera track ends", true],
] as const)("%s", async (_name, trackEnds) => {
  const setVideoEnabled = mockVideo();
  const session = await startVideo();
  const stream = {} as MediaStream;
  await state.toggleRealtimeTalkCamera();
  session.callbacks.onVideoStream?.(stream);

  expect(session.options.provider).toBeUndefined();
  expect(session.options.transport).toBeUndefined();
  expect(setVideoEnabled).toHaveBeenCalledWith(true);
  expect(read().realtimeTalkVideoStream).toBe(stream);
  expect(loadSettings().talkCameraAutoEnable).toBe(true);

  if (!trackEnds) {
    await state.toggleRealtimeTalkCamera();
    expect(setVideoEnabled).toHaveBeenLastCalledWith(false);
  }
  session.callbacks.onVideoStream?.(null);
  expect(read().realtimeTalkVideoStream).toBeNull();
  expect(loadSettings().talkCameraAutoEnable).toBe(trackEnds);
});

it.each([
  { preference: true, status: "listening" },
  { preference: true, status: "error" },
  { preference: undefined, status: "listening" },
  { preference: false, status: "listening" },
] as const)(
  "auto-enable respects preference=$preference and status=$status",
  async ({ preference, status }) => {
    configure({ talkCameraAutoEnable: preference });
    const setVideoEnabled = mockVideo();
    const session = await startVideo();
    if (preference && status === "listening") {
      await Promise.resolve();
      expect(setVideoEnabled).not.toHaveBeenCalled();
      session.callbacks.onStatus?.("listening");
      session.callbacks.onStatus?.("listening");
      await vi.waitFor(() => expect(setVideoEnabled).toHaveBeenCalledOnce());
      expect(setVideoEnabled).toHaveBeenCalledWith(true);
    } else {
      session.callbacks.onStatus?.(
        status,
        status === "error" ? "Microphone access failed" : undefined,
      );
      await Promise.resolve();
      expect(setVideoEnabled).not.toHaveBeenCalled();
      if (status === "error") {
        expect(loadSettings().talkCameraAutoEnable).toBe(true);
      }
    }
  },
);

it("uses the latest Settings camera choice on the next enable", async () => {
  const switchCamera = vi
    .spyOn(RealtimeTalkSession.prototype, "switchCamera")
    .mockResolvedValue(undefined);
  mockVideo();

  await startVideo();
  configure({ realtimeTalkVideoDeviceId: "back-camera" });
  await state.toggleRealtimeTalkCamera();

  expect(switchCamera).toHaveBeenCalledWith("back-camera");
});

it.each([false, true])(
  "surfaces camera failure without ending voice (automatic: %s)",
  async (automatic) => {
    if (automatic) {
      configure({ talkCameraAutoEnable: true });
    }
    vi.spyOn(RealtimeTalkSession.prototype, "setVideoEnabled").mockRejectedValue(
      new Error("Camera access is blocked"),
    );
    const { callbacks } = await startVideo();
    callbacks.onStatus?.("listening");
    if (automatic) {
      await vi.waitFor(() => expect(read().realtimeTalkCameraError).toBe(true));
      expect(loadSettings().talkCameraAutoEnable).toBe(false);
    } else {
      await state.toggleRealtimeTalkCamera();
      expect(read().realtimeTalkSession).not.toBeNull();
      expect(read()).toMatchObject({
        realtimeTalkActive: true,
        realtimeTalkStatus: "listening",
        realtimeTalkVideoStream: null,
        realtimeTalkCameraError: true,
      });
    }
    expect(read().realtimeTalkDetail).toBe("Camera access is blocked");
  },
);

it("does not let a stale camera-off completion overwrite a newer camera stream", async () => {
  const cameraOff = createDeferred();
  const setVideoEnabled = vi
    .spyOn(RealtimeTalkSession.prototype, "setVideoEnabled")
    .mockImplementation((enabled) => (enabled ? Promise.resolve() : cameraOff.promise));

  const firstSession = await startVideo();
  await state.toggleRealtimeTalkCamera();
  firstSession.callbacks.onVideoStream?.({} as MediaStream);

  const disabling = state.toggleRealtimeTalkCamera();
  expect(loadSettings().talkCameraAutoEnable).toBe(false);
  await state.toggleRealtimeTalk();
  const secondSession = await startVideo();
  await state.toggleRealtimeTalkCamera();
  secondSession.callbacks.onVideoStream?.({} as MediaStream);
  expect(loadSettings().talkCameraAutoEnable).toBe(true);

  cameraOff.resolve();
  await disabling;

  expect(setVideoEnabled).toHaveBeenCalledTimes(3);
  expect(loadSettings().talkCameraAutoEnable).toBe(true);
});

it.each(["cold", "known", "disabled", "disconnected"] as const)(
  "keeps camera discovery recoverable after a failed download (%s)",
  async (mode) => {
    const { callbacks } = await startVideo();
    callbacks.onStatus?.("listening");
    const switchCamera = vi.spyOn(RealtimeTalkSession.prototype, "switchCamera");
    const stream = preview("back", "Back Camera");
    const devices = read().realtimeTalkCameraDevices;
    if (mode !== "known") {
      state.realtimeTalk.update({ realtimeTalkCameraDevices: [] });
    }
    // Earlier previews start discovery without awaiting it. Let the real import finish
    // before replacing it so this preview cannot reuse an in-flight download.
    await vi.dynamicImportSettled();
    // mock-isolation: Reproduce a missing discovery chunk before any exports are available.
    vi.doMock(import("./talk/device-discovery.ts"), () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    try {
      callbacks.onVideoStream?.(stream);
      if (mode === "disabled") {
        callbacks.onVideoStream?.(null);
      } else if (mode === "disconnected") {
        callbacks.onStatus?.("error", "Connection lost");
      }
      await vi.dynamicImportSettled();
    } finally {
      vi.doUnmock("./talk/device-discovery.ts");
    }
    if (mode === "disabled" || mode === "disconnected") {
      expect(read().realtimeTalkCameraError).toBe(false);
      expect(read().realtimeTalkDetail).toBe(mode === "disabled" ? null : "Connection lost");
      return;
    }
    callbacks.onStatus?.("thinking");
    expect(read().realtimeTalkCameraDevices).toEqual(mode === "known" ? devices : []);
    expect(read().realtimeTalkCameraError).toBe("discovery");
    expect(read().realtimeTalkDetail).toContain(t("chat.composer.switchCamera"));
    expect(read().realtimeTalkDetail).toContain(t("lazyView.staleSubtitle"));
    expect(read().realtimeTalkVideoStream).toBe(stream);
    const enumerateDevices = vi.fn(async () => videoInputs(devices));
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices } });
    enumerateDevices.mockRejectedValueOnce(new DOMException("Busy", "NotReadableError"));
    await state.switchRealtimeTalkCamera();
    expect(switchCamera).not.toHaveBeenCalled();
    expect(read().realtimeTalkCameraError).toBe("discovery");
    expect(read().realtimeTalkDetail).toContain(t("chat.composer.cameraBusy"));
    expect(read().realtimeTalkVideoPending).toBe(false);

    await state.switchRealtimeTalkCamera();
    expect(enumerateDevices).toHaveBeenCalledTimes(2);
    expect(switchCamera).toHaveBeenCalledExactlyOnceWith("back");
    expect(read().realtimeTalkCameraError).toBe(false);
    expect(read().realtimeTalkDetail).toBeNull();
    expect(read().realtimeTalkActive).toBe(true);
  },
);

it.each(["ready", "busy"] as const)(
  "offers a retry on the first preview only if camera discovery failed (%s)",
  async (mode) => {
    const { callbacks } = await startVideo();
    callbacks.onStatus?.("listening");
    const stream = preview("usb", "USB Camera");
    const devices = videoInputs(read().realtimeTalkCameraDevices);
    state.realtimeTalk.update({ realtimeTalkCameraDevices: [] });
    const enumerateDevices = vi.fn(async () => devices);
    if (mode === "busy") {
      enumerateDevices.mockRejectedValueOnce(new DOMException("Busy", "NotReadableError"));
    } else {
      enumerateDevices.mockResolvedValueOnce(devices.slice(0, 1));
    }
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices } });
    const switchCamera = vi.spyOn(RealtimeTalkSession.prototype, "switchCamera");
    callbacks.onVideoStream?.(stream);
    await vi.dynamicImportSettled();
    expect(read().realtimeTalkVideoStream).toBe(stream);
    if (mode === "busy") {
      expect(read().realtimeTalkCameraError).toBe("discovery");
      expect(read().realtimeTalkDetail).toContain(t("chat.composer.cameraBusy"));
      await state.switchRealtimeTalkCamera();
      expect(switchCamera).toHaveBeenCalledExactlyOnceWith("usb");
    } else {
      await state.switchRealtimeTalkCamera();
      expect(enumerateDevices).toHaveBeenCalledOnce();
      expect(switchCamera).not.toHaveBeenCalled();
    }
    expect(read().realtimeTalkCameraError).toBe(false);
    expect(read().realtimeTalkDetail).toBeNull();
  },
);

it.each(["unplugged", "call ended"] as const)(
  "ignores an unavailable target during camera retry (%s)",
  async (mode) => {
    const { callbacks } = await startVideo();
    callbacks.onStatus?.("listening");
    const stream = preview("usb", "USB Camera");
    state.realtimeTalk.update({ realtimeTalkCameraError: "discovery" });
    const switchCamera = vi.spyOn(RealtimeTalkSession.prototype, "switchCamera");
    const devices = read().realtimeTalkCameraDevices;
    const pending = createDeferred();
    const connected = mode === "unplugged" ? devices.slice(0, 1) : devices;
    const enumerateDevices = vi.fn(async () => {
      await pending.promise;
      return videoInputs(connected);
    });
    vi.stubGlobal("navigator", { mediaDevices: { enumerateDevices } });
    const retry = state.switchRealtimeTalkCamera();
    await vi.dynamicImportSettled();
    expect(switchCamera).not.toHaveBeenCalled();
    expect(enumerateDevices).toHaveBeenCalledOnce();
    expect(read().realtimeTalkVideoStream).toBe(stream);
    expect(read().realtimeTalkVideoPending).toBe(true);
    if (mode === "call ended") {
      await state.toggleRealtimeTalk();
    }
    pending.resolve();
    await retry;
    expect(switchCamera).not.toHaveBeenCalled();
    expect(loadSettings().realtimeTalkVideoDeviceId).toBeUndefined();
    expect(read().realtimeTalkVideoPending).toBe(false);
    if (mode === "unplugged") {
      expect(read().realtimeTalkVideoStream).toBe(stream);
      expect(read().realtimeTalkCameraDevices).toEqual(connected);
      expect(read().realtimeTalkDetail).toBe(t("chat.composer.noCameras"));
      callbacks.onStatus?.("thinking");
      expect(read().realtimeTalkCameraError).toBe("discovery");
      enumerateDevices.mockResolvedValueOnce(videoInputs(devices));
      await state.switchRealtimeTalkCamera();
      expect(switchCamera).toHaveBeenCalledExactlyOnceWith("usb");
      expect(loadSettings().realtimeTalkVideoDeviceId).toBe("usb");
      expect(read().realtimeTalkCameraError).toBe(false);
      expect(read().realtimeTalkDetail).toBeNull();
    } else {
      expect(read().realtimeTalkCameraDevices).toEqual([]);
      expect(read().realtimeTalkVideoStream).toBeNull();
    }
  },
);

it("cycles live cameras in enumeration order and persists the successful switch", async () => {
  const switchCamera = vi.spyOn(RealtimeTalkSession.prototype, "switchCamera");

  await state.toggleRealtimeTalk();
  preview("back", "Back Camera");

  await state.switchRealtimeTalkCamera();

  expect(switchCamera).toHaveBeenCalledWith("back");
  expect(loadSettings().realtimeTalkVideoDeviceId).toBe("back");
  expect(read().realtimeTalkCameraError).toBe(false);
});

it("keeps the restored preview and reports a failed live camera switch", async () => {
  vi.spyOn(RealtimeTalkSession.prototype, "switchCamera").mockRejectedValue(
    new Error("The selected camera is unavailable"),
  );

  await state.toggleRealtimeTalk();
  const stream = preview("missing", "Missing Camera");
  await state.switchRealtimeTalkCamera();

  expect(read().realtimeTalkVideoStream).toBe(stream);
  expect(read()).toMatchObject({
    realtimeTalkCameraError: true,
    realtimeTalkDetail: "The selected camera is unavailable",
  });
  expect(loadSettings().realtimeTalkVideoDeviceId).toBeUndefined();
});

it.each(["before toggle", "during rejection", "during stream"] as const)(
  "keeps connection failure authoritative %s",
  async (timing) => {
    const pending = createDeferred();
    const setVideoEnabled = mockVideo();
    if (timing === "during rejection") {
      setVideoEnabled.mockImplementation(() => pending.promise);
    } else if (timing === "during stream") {
      setVideoEnabled.mockImplementation((enabled) =>
        enabled ? pending.promise : Promise.resolve(),
      );
    }
    const session = await startVideo();
    session.callbacks.onStatus?.(
      timing === "before toggle" ? "error" : "listening",
      timing === "before toggle" ? "Realtime connection closed" : undefined,
    );
    const toggling = state.toggleRealtimeTalkCamera();
    if (timing !== "before toggle") {
      await Promise.resolve();
      session.callbacks.onStatus?.("error", "Realtime connection closed");
      if (timing === "during rejection") {
        pending.reject(new Error("Camera access is blocked"));
      } else {
        session.callbacks.onVideoStream?.({} as MediaStream);
        pending.resolve();
      }
    }
    await toggling;
    expect(read()).toMatchObject({
      realtimeTalkDetail: "Realtime connection closed",
      realtimeTalkCameraError: false,
    });
    if (timing === "before toggle") {
      expect(setVideoEnabled).not.toHaveBeenCalled();
    }
    if (timing === "during stream") {
      expect(setVideoEnabled).toHaveBeenLastCalledWith(false);
      expect(read().realtimeTalkVideoStream).toBeNull();
    }
  },
);

it("re-reads the persisted microphone on every launch instead of caching it", async () => {
  await start();
  expect(inspectSession().localOptions.inputDeviceId).toBeUndefined();
  await state.toggleRealtimeTalk();

  configure({ realtimeTalkInputDeviceId: "usb-mic" });
  await state.toggleRealtimeTalk();

  expect(inspectSession().localOptions.inputDeviceId).toBe("usb-mic");
});

it("publishes call transitions and transcript changes through the owner projection", async () => {
  const observed: Array<{ status: string; text: string; notice: string | null }> = [];
  const dispose = createRoot((stop) => {
    const realtime = projectOwner(state.realtimeTalk, (owner) => owner.snapshot);
    createEffect(
      () => {
        const snapshot = realtime.read();
        return {
          status: snapshot.realtimeTalkStatus,
          text: snapshot.realtimeTalkConversationState.entries.map((entry) => entry.text).join(" "),
          notice: snapshot.realtimeTalkInputNotice,
        };
      },
      (snapshot) => {
        observed.push(snapshot);
      },
    );
    return stop;
  });
  try {
    flush();
    await state.toggleRealtimeTalk();
    const { callbacks } = inspectSession();
    callbacks.onStatus?.("listening");
    callbacks.onTranscript?.({ role: "user", text: "Hello", final: true });
    callbacks.onInputNotice?.("Microphone recovered");
    expect(read().realtimeTalkStatus).toBe("listening");
    expect(entries()[0]?.text).toBe("Hello");
    flush();
    expect(observed.at(-1)).toEqual({
      status: "listening",
      text: "Hello",
      notice: "Microphone recovered",
    });
    stopChatRealtimeTalk(state);
    flush();
    expect(observed.at(-1)).toEqual({ status: "idle", text: "", notice: null });
  } finally {
    dispose();
  }
});

it("propagates normalized microphone levels and resets them on error", async () => {
  const { callbacks } = await start();
  const updated = vi.fn();
  const unsubscribe = state.realtimeTalk.subscribe(updated);
  callbacks.onInputLevel?.(0.456);
  expect(read().realtimeTalkInputLevel.value).toBe(0.46);

  callbacks.onInputLevel?.(2);
  expect(read().realtimeTalkInputLevel.value).toBe(1);
  expect(updated).not.toHaveBeenCalled();
  unsubscribe();

  callbacks.onStatus?.("error", "capture failed");
  expect(read().realtimeTalkInputLevel.value).toBe(0);
});

it("ties Gateway consult placement to the active call without creating a local Chat run", async () => {
  const { callbacks } = await start();
  const event = { type: "tool.call", name: "openclaw_agent_consult", runId: "consult-1" } as const;
  callbacks.onTalkEvent?.(event);
  expect(read().realtimeTalkConsultRunId).toBe("consult-1");
  expect(state.chatRunId).toBeFalsy();
  callbacks.onTalkEvent?.({ ...event, type: "tool.result", runId: "stale" });
  expect(read().realtimeTalkConsultRunId).toBe("consult-1");
  callbacks.onTalkEvent?.({ ...event, type: "tool.result" });
  expect(read().realtimeTalkConsultRunId).toBeNull();
  await state.toggleRealtimeTalk();
  await start();
  callbacks.onTalkEvent?.(event);
  expect(read().realtimeTalkConsultRunId).toBeNull();
});

it.each(["active", "ended", "replaced"])(
  "adopts accepted work in Chat while only the active call owns its placement (%s)",
  async (call) => {
    const { callbacks } = await start();
    if (call !== "active") {
      await state.toggleRealtimeTalk();
    }
    if (call === "replaced") {
      await start();
    }
    callbacks.onConsultRun?.({ runId: "consult-1", sessionKey: state.sessionKey });
    expect(state.chatRunId).toBe("consult-1");
    expect(read().realtimeTalkConsultRunId).toBe(call === "active" ? "consult-1" : null);
  },
);

it.each([
  { kind: "rewrite", partial: "Can you tack", final: "Can you check?" },
  { kind: "new turn", partial: "First request", final: "Second request" },
])("places a late user final correctly for a $kind", async ({ kind, partial, final }) => {
  const { callbacks } = await start();
  callbacks.onTranscript?.({ role: "user", text: partial, final: false });
  callbacks.onTranscript?.({ role: "assistant", text: "Checking", final: false });
  callbacks.onTranscript?.({ role: "user", text: final, final: true });
  expect(entries()).toMatchObject(
    kind === "rewrite"
      ? [
          { role: "user", text: final, isStreaming: false },
          { role: "assistant", text: "Checking", isStreaming: true },
        ]
      : [
          { role: "user", text: partial, isStreaming: false },
          { role: "assistant", text: "Checking", isStreaming: false },
          { role: "user", text: final, isStreaming: false },
        ],
  );
});

it.each([false, true])(
  "retires failed startup state without touching a replacement (%s)",
  async (replaced) => {
    const pending = createDeferred<undefined>();
    startSpy.mockImplementationOnce(() => pending.promise);
    const starting = state.toggleRealtimeTalk();
    await vi.waitFor(() => expect(read().realtimeTalkSession).not.toBeNull());
    const { callbacks } = inspectSession();
    let replacement: InspectableRealtimeTalkSession | null = null;
    const publishPartial = () => {
      callbacks.onVideoCapability?.(true);
      callbacks.onInputLevel?.(replaced ? 0.9 : 0.8);
      callbacks.onTranscript?.({
        role: "user",
        text: replaced ? "stale" : "partial",
        final: replaced,
      });
      callbacks.onVideoStream?.({} as MediaStream);
    };
    if (replaced) {
      await state.toggleRealtimeTalk();
      await state.toggleRealtimeTalk();
      replacement = inspectSession();
      replacement.callbacks.onStatus?.("listening");
    } else {
      callbacks.onStatus?.("listening");
      publishPartial();
      state.realtimeTalk.update({
        realtimeTalkCameraDevices: [{ deviceId: "camera", label: "Camera" }],
        realtimeTalkVideoPending: true,
        realtimeTalkCameraError: true,
      });
    }
    pending.reject(new Error(replaced ? "late setup failure" : "startup failed"));
    await starting;
    if (replaced) {
      publishPartial();
      callbacks.onVideoError?.(new Error("stale camera failure"));
      callbacks.onStatus?.("error", "stale failure");
    }
    expect(read().realtimeTalkSession).toBe(replacement);
    expect(read()).toMatchObject({
      realtimeTalkActive: replaced,
      realtimeTalkStatus: replaced ? "listening" : "error",
      realtimeTalkDetail: replaced ? null : "startup failed",
      realtimeTalkVideoStream: null,
      realtimeTalkVideoCapable: false,
      realtimeTalkCameraError: false,
    });
    expect(read().realtimeTalkInputLevel.value).toBe(0);
    expect(entries()).toEqual([]);
    if (!replaced) {
      expect(read()).toMatchObject({
        realtimeTalkCameraDevices: [],
        realtimeTalkVideoPending: false,
      });
    }
  },
);

it("retires callback ownership before stopping a session", async () => {
  await start();
  const firstSession = inspectSession();
  const stop = vi
    .spyOn(RealtimeTalkSession.prototype, "stop")
    .mockImplementationOnce(async () => firstSession.callbacks.onStatus?.("error", "late stop"));

  await state.toggleRealtimeTalk();

  expect(stop).toHaveBeenCalledOnce();
  expect(read()).toMatchObject({
    realtimeTalkSession: null,
    realtimeTalkActive: false,
    realtimeTalkStatus: "idle",
    realtimeTalkDetail: null,
  });
});

it("primes gesture audio but starts capture only once the live caption row is ready", async () => {
  vi.spyOn(RealtimeTalkConversation, "preload").mockRejectedValueOnce(new Error("Captions failed"));
  const starting = state.toggleRealtimeTalk();
  expect(prepareSpy).toHaveBeenCalledOnce();
  await starting;
  expect(startSpy).not.toHaveBeenCalled();
  expect(read()).toMatchObject({
    realtimeTalkStatus: "error",
    realtimeTalkDetail: "Captions failed",
    realtimeTalkActive: false,
  });
  await state.toggleRealtimeTalk();
  expect(startSpy).toHaveBeenCalledOnce();
});

it.each(["stop", "route", "disconnect", "superseded", "replacement"] as const)(
  "prepares gesture audio synchronously and admits only the current startup after %s",
  async (change) => {
    type Runtime = typeof import("./talk/chat-actions-runtime.ts");
    const loaded = createDeferred<Runtime>();
    const loading = createDeferred();
    const startChatRealtimeSession = vi.fn<Runtime["startChatRealtimeSession"]>();
    // mock-isolation: Hold module evaluation open to prove cancellation before the voice runtime loads.
    vi.doMock("./talk/chat-actions-runtime.ts", () => {
      loading.resolve();
      return loaded.promise;
    });
    const starting = state.toggleRealtimeTalk();
    let replacement: Promise<void> | undefined;
    try {
      expect(prepareSpy).toHaveBeenCalledOnce();
      expect(read().realtimeTalkStatus).toBe("connecting");
      await loading.promise;
      if (change === "stop" || change === "replacement") {
        await state.toggleRealtimeTalk();
        if (change === "replacement") {
          replacement = state.toggleRealtimeTalk();
        }
      } else if (change === "route") {
        state.sessionKey = "another-session";
      } else if (change === "disconnect") {
        state.connected = false;
      } else {
        const superseded = prepareSpy.mock.calls[0]?.[1];
        expect(superseded).toBeTypeOf("function");
        superseded?.();
      }
      loaded.resolve({
        resolveSplitTalkOptions: vi.fn(),
        startChatRealtimeSession,
        setRealtimeTalkCameraEnabled: vi.fn(),
        switchRealtimeTalkCamera: vi.fn(),
      });
      await starting;
      await replacement;
      expect(startChatRealtimeSession).toHaveBeenCalledTimes(change === "replacement" ? 1 : 0);
      expect(startSpy).not.toHaveBeenCalled();
      expect(read().realtimeTalkSession).toBeNull();
      expect(read().realtimeTalkActive).toBe(change === "replacement");
    } finally {
      vi.doUnmock("./talk/chat-actions-runtime.ts");
    }
  },
);

it.each([null, "stop", "aborted"] as const)(
  "anchors new speech outside a changing Talk progress group (terminal %s)",
  async (terminal) => {
    const { callbacks } = await start();
    const runId = "talk-realtime-consult-42";
    callbacks.onTalkEvent?.({ type: "tool.call", name: "openclaw_agent_consult", runId });
    state.chatMessages = [
      { role: "user", content: "Add the links.", __openclaw: { id: "voice:call:3" } },
      {
        role: "assistant",
        content: "Checking.",
        stopReason: "stop",
        __openclaw: { id: "progress", runId, mirrorOrigin: "codex-app-server" },
      },
      terminal
        ? {
            role: "assistant",
            content: "Here they are.",
            stopReason: terminal,
            __openclaw: { id: "answer", runId, runTerminal: true },
          }
        : { role: "toolResult", content: "Search", __openclaw: { id: "tool", runId } },
    ];
    callbacks.onTranscript?.({ role: "assistant", text: "Sure.", final: false });
    expect(entries().at(-1)?.afterMessageId).toBe(terminal ? "answer" : "voice:call:3");
  },
);

it("keeps new speech below completed tools when a browser consult ends without text", async () => {
  const { callbacks } = await start();
  const client = state.client!;
  const runId = "talk-realtime-consult-42";
  const submit = vi.fn();
  vi.spyOn(client, "request")
    .mockResolvedValueOnce({
      runId,
      agentSessionKey: state.sessionKey,
      agentId: "main",
      idempotencyKey: runId,
    })
    .mockResolvedValueOnce({ runId, status: "ok" });
  vi.spyOn(client, "addEventListener").mockImplementationOnce((listener) => {
    window.setTimeout(() => listener(gatewayEventFrame("chat", { runId, state: "final" })), 0);
    return () => undefined;
  });
  vi.useFakeTimers();
  try {
    const consult = submitRealtimeTalkConsult({
      ctx: {
        client,
        sessionKey: state.sessionKey,
        callbacks,
        input: { stream: null, adopt: vi.fn(), stop: vi.fn() },
      },
      args: { question: "Check status." },
      callId: "call-1",
      submit,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(read().realtimeTalkConsultRunId).toBe(runId);
    state.chatMessages = [
      { role: "user", content: "Check status.", __openclaw: { id: "prompt" } },
      { role: "toolResult", content: "Search", __openclaw: { id: "tool", runId } },
    ];
    await vi.advanceTimersByTimeAsync(500);
    await consult;
    expect(submit).toHaveBeenCalledWith("call-1", { result: "OpenClaw finished with no text." });
    callbacks.onTranscript?.({ role: "user", text: "What's next?", final: false });
    expect(entries().at(-1)?.afterMessageId).toBe("tool");
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a new voice question below tool activity left by a previous call", async () => {
  const { callbacks } = await start();
  state.chatMessages = [
    { role: "user", content: "First question", __openclaw: { id: "previous" } },
    {
      role: "toolResult",
      content: "Search",
      __openclaw: { id: "tool", runId: "talk-realtime-consult-previous" },
    },
  ];
  callbacks.onTranscript?.({ role: "user", text: "New question", final: false });
  expect(entries().at(-1)?.afterMessageId).toBe("tool");
});
