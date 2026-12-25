// @vitest-environment jsdom
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../api/gateway.ts";
import { GatewaySpeechPlayback, resolveSpeechTextLimit } from "../../lib/speech-playback.ts";
import { gatewayEventFrame } from "../../test-helpers/gateway-frames.test-support.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  attachChatRealtimePageActions,
  createInitialChatRealtimeState,
  stopChatRealtimeTalk,
  type ChatRealtimeState,
} from "./chat-realtime.ts";
import { placeTalkCaptions } from "./components/chat-realtime-controls.ts";
import { getTranscriptState } from "./components/chat-thread-interactions.ts";
import {
  audioFixture,
  stubMedia,
  useRealtimeTalkMicrophoneFixture,
} from "./talk/input.test-support.ts";
import { RealtimeTalkSession } from "./talk/session.ts";
import type { RealtimeTalkTransport, RealtimeTalkTransportContext } from "./talk/shared.ts";

const transports = vi.hoisted(() => ({
  contexts: [] as RealtimeTalkTransportContext[],
  stop: vi.fn(),
  drainsOnStop: false,
  onActivated: undefined as (() => void) | undefined,
}));

vi.mock(import("./talk/transport.runtime.ts"), async (importOriginal) => ({
  ...(await importOriginal()),
  createRealtimeTalkTransport: (
    _session: unknown,
    context: RealtimeTalkTransportContext,
  ): RealtimeTalkTransport => {
    transports.contexts.push(context);
    return {
      start: async () => "ready",
      activate: () => transports.onActivated?.(),
      stop: transports.stop,
      drainsTranscriptsOnStop: transports.drainsOnStop,
    };
  },
}));

useRealtimeTalkMicrophoneFixture();

function fixture() {
  const gates = {
    transcript: createDeferred(),
    close: createDeferred(),
    closeStarted: createDeferred(),
    replacementActive: createDeferred(),
    transportStopped: createDeferred(),
  };
  const speech = createDeferred<{ audioBase64: string; mimeType: string }>();
  transports.stop.mockImplementation(() => gates.transportStopped.resolve());
  transports.onActivated = () => {
    if (transports.contexts.length === 2) {
      gates.replacementActive.resolve();
    }
  };
  const saved: string[] = [];
  const snapshots: string[][] = [];
  const listeners = new Set<(event: GatewayEventFrame) => void>();
  const request = vi.fn(async (method: string, params?: { text?: string }) => {
    if (method === "talk.catalog") {
      return { realtime: { activeProvider: "openai", providers: [{ id: "openai" }] } };
    }
    if (method === "talk.client.create") {
      snapshots.push([...saved]);
      return {
        transport: "webrtc",
        voiceSessionId: `voice-${snapshots.length}`,
      };
    }
    if (method === "talk.client.transcript") {
      await gates.transcript.promise;
      saved.push(String(params?.text));
    }
    if (method === "talk.client.close") {
      gates.closeStarted.resolve();
      await gates.close.promise;
      saved.push("Provider final speech");
    }
    if (method === "tts.speak") {
      return speech.promise;
    }
    return { ok: true };
  });
  const client = {
    request,
    addEventListener: (listener: (event: GatewayEventFrame) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as GatewayBrowserClient;
  const realtimeState = {
    client,
    connected: true,
    sessionKey: "main",
    chatMessages: [],
    ...createInitialChatRealtimeState(),
  } as unknown as ChatRealtimeState;
  const state: Parameters<typeof attachChatRealtimePageActions>[0] = {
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
  const reader = new GatewaySpeechPlayback();
  const calls = new Set<RealtimeTalkSession>();
  let reading: Promise<void> | undefined;
  const current = () => state.realtimeTalk.snapshot;
  return {
    ...gates,
    state,
    client,
    reader,
    calls,
    current,
    request,
    snapshots,
    async start() {
      await state.toggleRealtimeTalk();
      const call = expectDefined(current().realtimeTalkSession, "active realtime call");
      calls.add(call);
      return call;
    },
    read() {
      reading = reader.speak(client, "Read this assistant message");
    },
    async dispose() {
      reader.stop();
      speech.resolve({ audioBase64: "UklGRg==", mimeType: "audio/wav" });
      gates.transcript.resolve();
      gates.close.resolve();
      await reading;
      const active = current().realtimeTalkSession;
      if (active) {
        calls.add(active);
      }
      stopChatRealtimeTalk(state);
      for (const call of calls) {
        await call.stop();
      }
    },
    changeVoice: () => {
      for (const listener of listeners) {
        listener(
          gatewayEventFrame("talk.voice.change", {
            sessionKey: "main",
            voiceSessionId: "voice-1",
            voice: "alloy",
            changeId: "change-1",
            phase: "requested",
          }),
        );
      }
    },
  };
}

describe("browser voice handoff history", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    vi.stubGlobal("localStorage", createStorageMock());
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    transports.contexts.length = 0;
    transports.stop.mockReset();
    transports.drainsOnStop = false;
    f = fixture();
  });
  afterEach(async () => {
    try {
      await f.dispose();
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    }
  });

  it("starts audio with the system default when device discovery cannot load", async () => {
    const getUserMedia = stubMedia(audioFixture().stream);
    // mock-isolation: A failed module download leaves no discovery exports to spy on.
    vi.doMock(import("./talk/device-discovery.ts"), () => {
      throw new TypeError("Failed to fetch dynamically imported module");
    });
    try {
      await f.state.toggleRealtimeTalk();
      expect(getUserMedia).toHaveBeenCalledWith({
        audio: expect.not.objectContaining({ deviceId: expect.anything() }),
      });
      expectDefined(transports.contexts[0], "audio transport").callbacks.onStatus?.("listening");
      expect(f.current().realtimeTalkStatus).toBe("listening");
    } finally {
      vi.doUnmock("./talk/device-discovery.ts");
    }
  });

  it.each(["stop", "idle", "error"] as const)(
    "%s releases the realtime call's playback registration",
    async (release) => {
      const playback = new GatewaySpeechPlayback();
      const superseded = vi.fn();
      playback.prepare(f.client, superseded);
      const call = new RealtimeTalkSession(f.client, "main", {}, {}, { playback });
      f.calls.add(call);
      f.close.resolve();
      try {
        await call.start();
        if (release === "stop") {
          await call.stop();
        } else {
          expectDefined(transports.contexts[0], "active realtime transport").callbacks.onStatus?.(
            release,
          );
        }
        f.reader.prepare(f.client);
        expect(superseded).not.toHaveBeenCalled();
      } finally {
        playback.stop();
      }
    },
  );

  it.each(["switch", "retained", "reset", "end", "withdrawn"] as const)(
    "reconciles a Duplex final while the previous transport drains (%s)",
    async (mode) => {
      transports.drainsOnStop = true;
      const call = await f.start();
      const { callbacks } = expectDefined(transports.contexts[0], "Duplex transport");
      const item = { itemId: "u", role: "user", textMode: "snapshot" } as const;
      callbacks.onTranscriptItem?.({ type: "created", ...item, previousItemId: null });
      callbacks.onTranscript?.({ ...item, text: "old", final: false });
      const entries = () => f.current().realtimeTalkConversationState.entries;
      expect(entries()[0]?.text).toBe("old");
      const drain = createDeferred();
      transports.stop.mockImplementationOnce(() => drain.promise);
      if (mode === "end") {
        await f.state.toggleRealtimeTalk();
      } else if (mode === "retained") {
        stopChatRealtimeTalk(f.state, { preserveConversation: true });
      } else {
        f.changeVoice();
        if (mode === "reset") {
          f.state.resetRealtimeTalkConversation();
        }
      }
      const text = mode === "withdrawn" ? "" : "correct";
      callbacks.onTranscript?.({ ...item, text, final: true });
      drain.resolve();
      f.transcript.resolve();
      f.close.resolve();
      await call.stop();
      if (mode !== "end" && mode !== "retained") {
        await f.replacementActive.promise;
      }
      expect(
        f.request.mock.calls.filter(([method]) => method === "talk.client.transcript"),
      ).toHaveLength(text ? 1 : 0);
      if (mode === "switch" || mode === "retained") {
        expect(entries()).toMatchObject([
          { text: "correct", isStreaming: false, transcriptId: "voice:voice-1:1" },
        ]);
      } else {
        expect(entries()).toEqual([]);
      }
    },
  );

  it.each(["end", "restart", "reset", "other session"] as const)(
    "retains only the original Duplex caption position while the writer drains (%s)",
    async (mode) => {
      transports.drainsOnStop = true;
      const prompt = { role: "assistant", content: "Headlines.", __openclaw: { id: "reply" } };
      const typed = { role: "user", content: "Summarize it.", __openclaw: { id: "typed" } };
      const voice = {
        role: "user",
        content: "Which story?",
        __openclaw: { id: "voice:voice-1:1" },
      };
      const pane = getTranscriptState("shutdown-" + mode);
      const readRealtimeTalkConversation = () => f.current().realtimeTalkConversationState.entries;
      const render = () =>
        placeTalkCaptions(
          {
            sessionKey: f.state.sessionKey,
            messages: f.state.chatMessages,
            readRealtimeTalkConversation,
          },
          pane,
        ).messages;
      f.state.chatMessages = [prompt];
      const call = await f.start();
      const { callbacks } = expectDefined(transports.contexts[0], "Duplex transport");
      const item = { itemId: "u", role: "user", textMode: "snapshot" } as const;
      callbacks.onTranscriptItem?.({ type: "created", ...item, previousItemId: null });
      callbacks.onTranscript?.({ ...item, text: "Which", final: false });
      f.state.chatMessages = [prompt, typed];
      expect(readRealtimeTalkConversation()[0]?.afterMessageId).toBe("reply");
      render();
      const drain = createDeferred();
      transports.stop.mockImplementationOnce(() => drain.promise);
      await f.state.toggleRealtimeTalk();
      expect(readRealtimeTalkConversation()).toEqual([]);
      render();
      if (mode === "reset") {
        f.state.resetRealtimeTalkConversation();
      } else if (mode === "other session") {
        f.state.sessionKey = "different";
      } else if (mode === "restart") {
        await f.start();
        const next = expectDefined(transports.contexts[1], "replacement transport").callbacks;
        next.onTranscriptItem?.({ type: "created", ...item, previousItemId: null });
        next.onTranscript?.({ ...item, text: "New question", final: false });
      }
      callbacks.onTranscript?.({ ...item, text: voice.content, final: true });
      drain.resolve();
      f.transcript.resolve();
      f.close.resolve();
      await call.stop();
      expect(f.request).toHaveBeenCalledWith(
        "talk.client.transcript",
        expect.objectContaining({ text: voice.content }),
        expect.anything(),
      );
      expect(readRealtimeTalkConversation().map((entry) => entry.text)).toEqual(
        mode === "restart" ? ["New question"] : [],
      );
      if (mode === "restart") {
        transports.contexts[1]!.callbacks.onTranscript?.({ ...item, text: "", final: true });
      }
      f.state.chatMessages = [prompt, typed, voice];
      expect(render()).toEqual(
        mode === "end" || mode === "restart" ? [prompt, voice, typed] : [prompt, typed, voice],
      );
    },
  );

  it.each(["same", "navigation", "reset", "replacement", "replacement ended"] as const)(
    "reports a shutdown failure after a late Duplex correction only for the stopped call (%s)",
    async (owner) => {
      transports.drainsOnStop = true;
      const call = await f.start();
      const { callbacks } = expectDefined(transports.contexts[0], "Duplex transport");
      const item = { itemId: "u", role: "user", textMode: "snapshot" } as const;
      callbacks.onTranscriptItem?.({ type: "created", ...item, previousItemId: null });
      callbacks.onTranscript?.({ ...item, text: "Which", final: false });
      const stopped = createDeferred();
      transports.stop.mockImplementationOnce(() => stopped.promise);
      await f.state.toggleRealtimeTalk();
      callbacks.onTranscript?.({ ...item, text: "Which story?", final: true });
      if (owner === "navigation") {
        f.state.sessionKey = "other";
      } else if (owner === "reset") {
        f.state.resetRealtimeTalkConversation();
      } else if (owner !== "same") {
        await f.start();
        if (owner === "replacement ended") {
          await f.state.toggleRealtimeTalk();
        }
      }
      const detail = "Gemini Live Duplex could not confirm shutdown";
      const before = f.current();
      stopped.reject(new Error(detail));
      f.transcript.resolve();
      f.close.resolve();
      f.calls.delete(call);
      await expect(call.stop()).rejects.toThrow(detail);
      expect(f.request).toHaveBeenCalledWith(
        "talk.client.transcript",
        expect.objectContaining({ text: "Which story?" }),
        expect.anything(),
      );
      if (owner === "same") {
        expect(f.current()).toMatchObject({
          realtimeTalkStatus: "error",
          realtimeTalkDetail: detail,
          realtimeTalkActive: false,
        });
      } else {
        expect(f.current()).toBe(before);
      }
    },
  );

  it("ignores late Duplex speech when another retained call reuses the item ID", async () => {
    transports.drainsOnStop = true;
    const item = { itemId: "u", role: "user", textMode: "snapshot" } as const;
    const begin = async (text: string) => {
      await f.start();
      const { callbacks } = expectDefined(transports.contexts.at(-1), "Duplex transport");
      callbacks.onTranscriptItem?.({ type: "created", ...item, previousItemId: null });
      callbacks.onTranscript?.({ ...item, text, final: false });
      const drain = createDeferred();
      transports.stop.mockImplementationOnce(() => drain.promise);
      stopChatRealtimeTalk(f.state, { preserveConversation: true });
      return () => {
        callbacks.onTranscript?.({ ...item, text: text + " final", final: true });
        drain.resolve();
      };
    };
    const finishOld = await begin("old");
    const finishNew = await begin("new");
    finishOld();
    const interim = f.current().realtimeTalkConversationState.entries[0]?.text;
    finishNew();
    expect(interim).toBe("new");
    expect(f.current().realtimeTalkConversationState.entries).toMatchObject([
      { text: "new final", transcriptId: "voice:voice-2:1" },
    ]);
  });

  it("Read aloud cancels a realtime voice replacement while provider close drains", async () => {
    f.transcript.resolve();
    const original = await f.start();
    f.changeVoice();
    await f.closeStarted.promise;
    expect(f.current()).toMatchObject({ realtimeTalkSession: null, realtimeTalkActive: true });
    f.read();
    expect(f.current().realtimeTalkActive).toBe(false);
    f.close.resolve();
    await original.stop();
    expect(f.current().realtimeTalkSession).toBeNull();
    expect(f.snapshots).toHaveLength(1);
  });

  it.each(["none", "transcript", "provider-close"])(
    "drains finalized speech before replacement and honors Stop during %s, then Read aloud",
    async (stopDuring) => {
      const original = await f.start();
      expectDefined(transports.contexts[0], "initial realtime transport").callbacks.onTranscript?.({
        role: "user",
        text: "Remember the blue bicycle.",
        final: true,
      });
      f.changeVoice();
      await f.transportStopped.promise;
      expect(transports.stop).toHaveBeenCalledOnce();
      expect(f.snapshots).toEqual([[]]);
      expect(f.current().realtimeTalkSession).toBeNull();

      if (stopDuring === "transcript") {
        await f.state.toggleRealtimeTalk();
        expect(f.current().realtimeTalkActive).toBe(false);
      }
      f.transcript.resolve();
      await f.closeStarted.promise;
      expect(f.snapshots).toHaveLength(1);
      if (stopDuring === "provider-close") {
        await f.state.toggleRealtimeTalk();
        expect(f.current().realtimeTalkActive).toBe(false);
      }
      f.close.resolve();
      await original.stop();
      if (stopDuring === "none") {
        await f.replacementActive.promise;
      }
      expect(f.snapshots).toEqual(
        stopDuring === "none"
          ? [[], ["Remember the blue bicycle.", "Provider final speech"]]
          : [[]],
      );
      expect(
        f.request.mock.calls.some(([method]) => method === "chat.abort" || method === "agent.wait"),
      ).toBe(false);
      if (stopDuring === "none") {
        f.calls.add(expectDefined(f.current().realtimeTalkSession, "replacement realtime call"));
        const stopsBeforeReading = transports.stop.mock.calls.length;
        f.read();
        expect(transports.stop).toHaveBeenCalledTimes(stopsBeforeReading + 1);
        expect(f.current()).toMatchObject({ realtimeTalkSession: null, realtimeTalkActive: false });
      }
    },
  );
});
