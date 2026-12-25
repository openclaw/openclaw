import type {
  RealtimeVoiceBridge,
  RealtimeVoiceResponseOutcome,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const mocks = await vi.hoisted(async () => {
  const { createOpenAIRealtimeMockState } = await import("./realtime-voice-test-support.js");
  return createOpenAIRealtimeMockState();
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: mocks.execFileSyncMock,
  };
});

vi.mock("openclaw/plugin-sdk/websocket-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/websocket-runtime")>()),
  WebSocket: mocks.FakeWebSocket,
}));

vi.mock("openclaw/plugin-sdk/ssrf-runtime", () => ({
  fetchWithSsrFGuard: mocks.fetchWithSsrFGuardMock,
}));

// mock-isolation: Response-control tests own the transport credential fixture and exclude host auth storage.
vi.mock("openclaw/plugin-sdk/provider-auth", () => ({
  isProviderAuthProfileConfigured: mocks.isProviderAuthProfileConfiguredMock,
  isProviderAuthProfileConfiguredAsync: mocks.isProviderAuthProfileConfiguredMock,
  resolveProviderAuthProfileApiKey: mocks.resolveProviderAuthProfileApiKeyMock,
}));
import { createOpenAIRealtimeTestSupport } from "./realtime-voice-test-support.js";

const {
  parseSent,
  createNativeBridge,
  requireSocket,
  beginBridgeConnection,
  openSocket,
  emitServerEvent,
  emitAssistantPlayback,
  emitSessionUpdated,
  emitCompletedToolCalls,
  connectReadyBridge,
  expectedResponseCreateEvent,
  requireNestedRecord,
  resetTestState,
  restoreTestEnvironment,
} = createOpenAIRealtimeTestSupport({ ...mocks, buildOpenAIRealtimeVoiceProvider });

describe("OpenAI realtime voice response control", () => {
  beforeEach(resetTestState);
  afterEach(restoreTestEnvironment);

  type Socket = ReturnType<typeof requireSocket>;
  const sentOfType = (socket: Socket, type: string) =>
    parseSent(socket).filter((event) => event.type === type);
  async function ready(overrides: Parameters<typeof createNativeBridge>[0] = {}) {
    const bridge = createNativeBridge(overrides);
    return { bridge, socket: await connectReadyBridge(bridge) };
  }
  function emitError(socket: Socket, message: string, event_id: string) {
    emitServerEvent(socket, { type: "error", error: { event_id, message } });
  }
  function eventId(socket: Socket, type: string) {
    const id = sentOfType(socket, type).at(-1)?.event_id;
    if (!id) {
      throw new Error(`expected ${type} event id`);
    }
    return id;
  }
  function expectTurnDetection(socket: Socket, createResponse = true, index = -1) {
    expect(
      requireNestedRecord(parseSent(socket).at(index)?.session, [
        "audio",
        "input",
        "turn_detection",
      ]),
    ).toMatchObject({
      create_response: createResponse,
      interrupt_response: true,
    });
  }

  it("suppresses auto responses before draining queued initial greeting audio", async () => {
    const onReady = vi.fn(() => {
      bridge.triggerGreeting?.("Say exactly: hello from explicit speech.");
    });
    const bridge: RealtimeVoiceBridge = createNativeBridge({
      instructions: "Be helpful.",
      onReady,
    });
    const { connecting, socket } = beginBridgeConnection(bridge);
    openSocket(socket);
    await Promise.resolve();
    bridge.sendAudio(Buffer.from("before-ready"));
    emitSessionUpdated(socket);
    await connecting;
    const sent = parseSent(socket);
    expect(sent.map(({ type }) => type)).toEqual([
      "session.update",
      "conversation.item.create",
      "session.update",
      "response.create",
      "input_audio_buffer.append",
    ]);
    expectTurnDetection(socket, false, 2);
    expect(sent[4]?.audio).toBe(Buffer.from("before-ready").toString("base64"));
    expect(onReady).toHaveBeenCalledTimes(1);
    emitServerEvent(socket, { type: "response.done" });

    expectTurnDetection(socket);
  });

  it("forces one host-selected function on an otherwise automatic response", async () => {
    const { bridge, socket } = await ready();
    bridge.sendUserMessage?.("Run the deterministic check.", {
      toolChoice: { type: "function", name: "lookup_weather" },
    });
    expect(parseSent(socket).at(-1)).toEqual({
      type: "response.create",
      event_id: expect.stringMatching(/^openclaw-response-create-/),
      response: {
        output_modalities: ["audio"],
        tool_choice: { type: "function", name: "lookup_weather" },
      },
    });
  });

  it.each([
    { mode: "manual", hasEventId: false },
    { mode: "standalone", hasEventId: false },
  ] as const)(
    "settles rejected $mode speech (eventId=$hasEventId) before dispatching the consumer's next message",
    async ({ mode }) => {
      const onError = vi.fn();
      const onResponseDone = vi.fn((outcome: RealtimeVoiceResponseOutcome) => {
        if (outcome.status === "failed") {
          bridge.sendUserMessage?.("Say exactly: the next answer.");
        }
      });
      const { bridge, socket } = await ready({ onError, onResponseDone, onToolCall: vi.fn() });
      if (mode === "standalone") {
        emitCompletedToolCalls(socket);
        onResponseDone.mockClear();
      }
      bridge.sendUserMessage?.("Say exactly: the first answer.");
      const rejected = eventId(socket, "response.create");
      const rejection = {
        type: "error",
        error: {
          type: "invalid_request_error",
          code: "invalid_value",
          param: "response.tool_choice",
          message: "Speech request rejected",
        },
      };

      emitServerEvent(socket, rejection);

      expect(onResponseDone).toHaveBeenCalledExactlyOnceWith({
        status: "failed",
        error: {
          type: "invalid_request_error",
          code: "invalid_value",
          message: "Speech request rejected",
        },
        message: "OpenAI realtime voice response failed: Speech request rejected",
      });
      expect(onError).toHaveBeenCalledExactlyOnceWith(new Error("Speech request rejected"));
      const responseCreates = sentOfType(socket, "response.create");
      expect(responseCreates).toHaveLength(2);
      expect(responseCreates[1]?.event_id).not.toBe(rejected);
      expect(bridge.isConnected()).toBe(true);

      emitServerEvent(socket, {
        ...rejection,
        error: { ...rejection.error, event_id: rejected },
      });
      expect(onResponseDone).toHaveBeenCalledOnce();
      expect(sentOfType(socket, "response.create")).toHaveLength(2);
      emitServerEvent(socket, { type: "response.created", response: { id: "response-next" } });
      emitServerEvent(socket, {
        type: "error",
        error: {
          type: "invalid_request_error",
          param: "response.tool_choice",
          message: "Late error",
        },
      });
      expect(onResponseDone).toHaveBeenCalledOnce();
      await bridge.close();
    },
  );

  it("keeps automatic audio suppressed for unrelated errors during a manual response", async () => {
    const onError = vi.fn();
    const onResponseDone = vi.fn();
    const { bridge, socket } = await ready({ onError, onResponseDone });
    bridge.triggerGreeting?.("Say exactly: hello from explicit speech.");
    const sessionUpdatesBeforeError = sentOfType(socket, "session.update");
    emitServerEvent(socket, {
      type: "error",
      error: {
        event_id: "unrelated-audio-event",
        type: "invalid_request_error",
        param: "response.tool_choice",
        message: "bad audio append",
      },
    });
    expect(onError).toHaveBeenCalledWith(new Error("bad audio append"));
    expect(onResponseDone).not.toHaveBeenCalled();
    expect(sentOfType(socket, "session.update")).toHaveLength(sessionUpdatesBeforeError.length);
    emitServerEvent(socket, { type: "response.done" });

    expectTurnDetection(socket);
  });

  it("flushes a queued manual response after the prior request is rejected", async () => {
    const onError = vi.fn();
    const { bridge, socket } = await ready({ onError });
    bridge.triggerGreeting?.("Say exactly: first greeting.");
    const firstResponseCreate = eventId(socket, "response.create");
    const sessionUpdateCount = sentOfType(socket, "session.update").length;
    bridge.sendUserMessage?.("Say exactly: queued follow-up.");
    emitError(socket, "bad response request", firstResponseCreate);
    const responseCreates = sentOfType(socket, "response.create");
    expect(responseCreates).toHaveLength(2);
    expect(responseCreates[1]).toEqual(expectedResponseCreateEvent());
    expect(responseCreates[1]?.event_id).not.toBe(firstResponseCreate);
    expect(sentOfType(socket, "session.update")).toHaveLength(sessionUpdateCount);
    expect(onError).toHaveBeenCalledWith(new Error("bad response request"));
    emitServerEvent(socket, { type: "response.done" });

    expectTurnDetection(socket);
  });

  function emitPassageAudio(socket: Socket, id: string) {
    const request = sentOfType(socket, "response.create").at(-1);
    const metadata = requireNestedRecord(request, ["response", "metadata"]);
    expect(metadata.openclaw_passage).toBe(request?.event_id);
    emitServerEvent(socket, { type: "response.created", response: { id, metadata } });
    emitServerEvent(socket, {
      type: "response.audio.delta",
      item_id: id,
      delta: Buffer.alloc(160).toString("base64"),
    });
  }

  it("ignores an earlier automatic response that finishes without a create rejection", async () => {
    const { bridge, socket } = await ready();
    const onDispatch = vi.fn();
    bridge.triggerGreeting?.("passage", {
      signal: new AbortController().signal,
      interruptible: true,
      onDispatch,
    });
    emitAssistantPlayback(socket, { responseId: "automatic" });
    expect(onDispatch).toHaveBeenLastCalledWith("queued");
    emitServerEvent(socket, {
      type: "response.done",
      response: { id: "automatic", status: "completed" },
    });
    emitPassageAudio(socket, "passage");
    expect(onDispatch).toHaveBeenLastCalledWith("requested");
    expect(sentOfType(socket, "response.create")).toHaveLength(1);
  });

  it("recognizes a tagged standalone passage while the automatic response is still in flight", async () => {
    const onEvent = vi.fn();
    const { bridge, socket } = await ready({ onToolCall: vi.fn(), onEvent });
    emitCompletedToolCalls(socket);
    const onDispatch = vi.fn();
    bridge.triggerGreeting?.("passage", {
      signal: new AbortController().signal,
      interruptible: true,
      onDispatch,
    });
    emitServerEvent(socket, { type: "response.created", response: { id: "automatic" } });
    expect(onDispatch).toHaveBeenLastCalledWith("queued");
    emitPassageAudio(socket, "standalone");
    expect(onDispatch).toHaveBeenLastCalledWith("requested");
    emitServerEvent(socket, {
      type: "response.done",
      response: { id: "standalone", status: "completed" },
    });
    expect(onEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "response.done",
        responseId: "standalone",
        responseStatus: "completed",
      }),
    );
    emitServerEvent(socket, {
      type: "response.done",
      response: { id: "automatic", status: "completed" },
    });
  });

  it.each([true, false])(
    "restores a pending reply after protected speech (unhandled=%s)",
    async (unhandled) => {
      const { bridge, socket } = await ready({ interruptResponseOnInputAudio: false });
      const playback = new AbortController();
      const options = {
        signal: playback.signal,
        interruptible: false,
        onDispatch: vi.fn(),
        shouldReplyAfterPlayback: () => unhandled,
      };
      bridge.triggerGreeting?.("passage", options);
      emitPassageAudio(socket, "passage");
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: "passage", status: "completed" },
      });
      expect(sentOfType(socket, "response.create")).toHaveLength(1);
      playback.abort();
      expect(sentOfType(socket, "response.create")).toHaveLength(unhandled ? 2 : 1);
    },
  );

  it.each(["late", "restored", "busy", "disabled", "handled", "quiet"])(
    "recovers a suppressed caller turn after the last mark exactly once (%s)",
    async (mode) => {
      const { bridge, socket } = await ready({
        interruptResponseOnInputAudio: false,
        autoRespondToAudio: mode !== "disabled",
      });
      const playback = new AbortController();
      bridge.triggerGreeting?.("statement", {
        signal: playback.signal,
        interruptible: false,
        shouldReplyAfterPlayback: () => mode === "handled",
        hasPendingCallerSpeech: () => mode !== "quiet",
        onDispatch: vi.fn(),
      });
      emitPassageAudio(socket, "passage");
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: "passage", status: "completed" },
      });
      emitServerEvent(socket, { type: "input_audio_buffer.speech_started", item_id: "caller" });
      playback.abort();
      const updated = (enabled: boolean) =>
        emitServerEvent(socket, {
          type: "session.updated",
          session: { audio: { input: { turn_detection: { create_response: enabled } } } },
        });
      if (mode === "restored") {
        updated(true);
      } else if (mode === "busy") {
        emitServerEvent(socket, { type: "response.created", response: { id: "other" } });
      } else {
        updated(false);
      }
      for (let repeat = 0; repeat < 2; repeat++) {
        emitServerEvent(socket, { type: "input_audio_buffer.speech_stopped", item_id: "caller" });
      }
      const expectsReply = mode === "late" || mode === "handled";
      expect(sentOfType(socket, "response.create")).toHaveLength(expectsReply ? 2 : 1);
      if (expectsReply) {
        emitServerEvent(socket, { type: "response.created", response: { id: "answer" } });
        emitServerEvent(socket, {
          type: "response.done",
          response: { id: "answer", status: "completed" },
        });
        expect(sentOfType(socket, "response.create")).toHaveLength(2);
        expect(
          requireNestedRecord(sentOfType(socket, "session.update").at(-1)?.session, [
            "audio",
            "input",
            "turn_detection",
          ]),
        ).toMatchObject({
          create_response: true,
          interrupt_response: false,
        });
      }
    },
  );

  it("retries a protected passage after a competing response calls a tool", async () => {
    const { bridge, socket } = await ready({ onToolCall: vi.fn() });
    const playback = new AbortController();
    const onDispatch = vi.fn();
    bridge.triggerGreeting?.("passage", {
      signal: playback.signal,
      interruptible: false,
      onDispatch,
    });
    const event_id = eventId(socket, "response.create");
    emitServerEvent(socket, {
      type: "error",
      error: {
        event_id,
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress: resp_1",
      },
    });
    emitCompletedToolCalls(socket);
    expect(onDispatch).toHaveBeenLastCalledWith("queued");
    await bridge.submitToolResult("call_1", { text: "answer" });
    expect(sentOfType(socket, "response.create")).toHaveLength(2);
    emitPassageAudio(socket, "retried");
    emitServerEvent(socket, {
      type: "response.done",
      response: { id: "retried", status: "completed" },
    });
    playback.abort();
    expectTurnDetection(socket, false, -2);
    expect(sentOfType(socket, "response.create")).toHaveLength(3);
  });

  it("starts another response after cancelling a stalled passage", async () => {
    const { bridge, socket } = await ready();
    const playback = new AbortController();
    bridge.triggerGreeting?.("passage", {
      signal: playback.signal,
      interruptible: false,
      onDispatch: vi.fn(),
    });
    emitPassageAudio(socket, "stalled");
    bridge.handleBargeIn?.({ force: true });
    playback.abort();
    const cancel = eventId(socket, "response.cancel");
    emitError(socket, "Cancellation failed: no active response found", cancel);
    expectTurnDetection(socket);
    bridge.triggerGreeting?.("After timeout");
    expect(sentOfType(socket, "response.create")).toHaveLength(2);
  });

  it("holds automatic replies and delayed barge-in through the final playback acknowledgment", async () => {
    const onAudio = vi.fn();
    const onClearAudio = vi.fn();
    const { bridge, socket } = await ready({
      onAudio,
      onClearAudio,
      providerConfig: { apiKey: "test-api-key-test", minBargeInAudioEndMs: 0 },
    });
    const playback = new AbortController();
    const onDispatch = vi.fn();
    for (const message of ["First passage", "Last passage"]) {
      bridge.triggerGreeting?.(message, {
        signal: playback.signal,
        interruptible: false,
        onDispatch,
      });
      emitPassageAudio(socket, message);
      emitServerEvent(socket, { type: "input_audio_buffer.speech_started" });
      emitServerEvent(socket, {
        type: "response.output_audio.delta",
        delta: Buffer.alloc(160).toString("base64"),
      });
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: message, status: "completed" },
      });
      expect(onClearAudio).not.toHaveBeenCalled();
      const updates = sentOfType(socket, "session.update");
      expect(
        requireNestedRecord(updates.at(-1)?.session, ["audio", "input", "turn_detection"]),
      ).toMatchObject({
        create_response: false,
        interrupt_response: false,
      });
    }
    expect(sentOfType(socket, "conversation.item.truncate")).toHaveLength(0);
    expect(onAudio).toHaveBeenCalledTimes(4);
    expect(onDispatch).toHaveBeenCalledTimes(2);
    playback.abort();
    expectTurnDetection(socket);
    emitServerEvent(socket, { type: "input_audio_buffer.speech_started" });
    expect(onClearAudio).toHaveBeenCalledOnce();
  });

  it.each([
    { cancelled: true, toolPending: true },
    { cancelled: false, toolPending: true },
    { cancelled: false, toolPending: false },
  ])(
    "associates a prepared passage with its own queued response (cancelled=$cancelled, toolPending=$toolPending)",
    async ({ cancelled, toolPending }) => {
      const { bridge, socket } = await ready({ onToolCall: vi.fn() });
      if (toolPending) {
        emitCompletedToolCalls(socket);
      }
      bridge.triggerGreeting?.("status");
      bridge.triggerGreeting?.("steer");
      const playback = new AbortController();
      const onDispatch = vi.fn();
      bridge.triggerGreeting?.("passage", {
        signal: playback.signal,
        interruptible: true,
        onDispatch,
      });
      if (cancelled) {
        playback.abort();
      }
      for (const id of ["status", "steer"]) {
        expect(onDispatch).not.toHaveBeenCalled();
        emitServerEvent(socket, { type: "response.created", response: { id } });
        emitServerEvent(socket, {
          type: "response.done",
          response: { id, status: "completed", output: [] },
        });
      }
      expect(sentOfType(socket, "response.create")).toHaveLength(cancelled ? 2 : 3);
      expect(onDispatch).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    },
  );

  it.each([true, false])(
    "keeps a passage tied to its retry after an automatic response wins (cancelled=%s)",
    async (cancelled) => {
      const { bridge, socket } = await ready();
      const playback = new AbortController();
      const onDispatch = vi.fn();
      bridge.triggerGreeting?.("passage", {
        signal: playback.signal,
        interruptible: true,
        onDispatch,
      });
      const event_id = eventId(socket, "response.create");
      emitServerEvent(socket, { type: "response.created", response: { id: "automatic" } });
      emitServerEvent(socket, {
        type: "error",
        error: {
          code: "conversation_already_has_active_response",
          event_id,
          message: "Conversation already has an active response in progress: automatic",
        },
      });
      expect(onDispatch).toHaveBeenLastCalledWith("queued");
      if (cancelled) {
        playback.abort();
      }
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: "automatic", status: "completed" },
      });
      expect(sentOfType(socket, "response.create")).toHaveLength(cancelled ? 1 : 2);
      expect(sentOfType(socket, "conversation.item.create")).toHaveLength(1);
      if (!cancelled) {
        expect(onDispatch).toHaveBeenLastCalledWith("requested");
      }
    },
  );

  it.each(["generating", "playing"])(
    "holds a tool result received while a protected passage is %s",
    async (phase) => {
      const { bridge, socket } = await ready({ onToolCall: vi.fn() });
      emitCompletedToolCalls(socket);
      const playback = new AbortController();
      const options = { signal: playback.signal, interruptible: false, onDispatch: vi.fn() };
      bridge.triggerGreeting?.("first", options);
      emitPassageAudio(socket, "first");
      if (phase === "generating") {
        await bridge.submitToolResult("call_1", { text: "answer" });
      }
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: "first", status: "completed" },
      });
      if (phase === "playing") {
        await bridge.submitToolResult("call_1", { text: "answer" });
      }
      expect(sentOfType(socket, "response.create")).toHaveLength(1);
      bridge.triggerGreeting?.("last", options);
      emitPassageAudio(socket, "last");
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: "last", status: "completed" },
      });
      expect(sentOfType(socket, "response.create")).toHaveLength(2);
      playback.abort();
      expectTurnDetection(socket, false, -2);
      expect(sentOfType(socket, "response.create")).toHaveLength(3);
    },
  );

  it("serializes standalone control speech while an agent tool call is pending", async () => {
    const { bridge, socket } = await ready({ onToolCall: vi.fn() });
    emitCompletedToolCalls(socket);

    for (const text of ["status", "steer", "cancel"]) {
      bridge.sendUserMessage?.(text);
    }
    expect(sentOfType(socket, "response.create")).toHaveLength(1);

    for (let index = 0; index < 3; index += 1) {
      emitServerEvent(socket, {
        type: "response.created",
        response: { id: `resp_control_${index}` },
      });
      emitServerEvent(socket, {
        type: "response.done",
        response: { id: `resp_control_${index}`, status: "completed", output: [] },
      });
      expect(sentOfType(socket, "response.create")).toHaveLength(Math.min(index + 2, 3));
    }
  });

  it.each(["response.cancelled", "no-active-response error"])(
    "drains deferred response.create after %s",
    async (terminal) => {
      const onError = vi.fn();
      const { bridge, socket } = await ready({ onError });
      emitServerEvent(socket, { type: "response.created", response: { id: "resp_1" } });
      bridge.sendUserMessage?.("queued after cancellation");
      if (terminal === "response.cancelled") {
        emitServerEvent(socket, { type: terminal });
      } else {
        bridge.handleBargeIn?.({ audioPlaybackActive: true });
        emitError(
          socket,
          "Cancellation failed: no active response found",
          eventId(socket, "response.cancel"),
        );
        expect(onError).not.toHaveBeenCalled();
      }
      expect(parseSent(socket).slice(-1)).toEqual([expectedResponseCreateEvent()]);
    },
  );

  it("ignores a stale cancellation error after a newer manual response starts", async () => {
    const onError = vi.fn();
    const { bridge, socket } = await ready({ onError });
    bridge.setMediaTimestamp(1000);
    emitAssistantPlayback(socket, { audio: Buffer.alloc(2_400) });
    bridge.setMediaTimestamp(1300);
    bridge.handleBargeIn?.({ audioPlaybackActive: true });
    const responseCancelEvent = eventId(socket, "response.cancel");
    bridge.sendUserMessage?.("queued newer response");
    emitServerEvent(socket, { type: "response.done" });
    const sessionUpdateCount = sentOfType(socket, "session.update").length;
    emitError(socket, "Cancellation failed: no active response found", responseCancelEvent);
    expect(onError).not.toHaveBeenCalled();
    expect(sentOfType(socket, "session.update")).toHaveLength(sessionUpdateCount);
    expect(parseSent(socket).at(-1)).toEqual(expectedResponseCreateEvent());
    emitServerEvent(socket, { type: "response.done" });
    expectTurnDetection(socket);
  });

  it("resets deferred response guards after websocket reconnect", async () => {
    vi.useFakeTimers();
    const { bridge, socket } = await ready();
    emitServerEvent(socket, { type: "response.created", response: { id: "resp_1" } });
    bridge.sendUserMessage?.("queued before reconnect");
    expect(parseSent(socket).slice(-1)[0]?.type).toBe("conversation.item.create");
    socket.emit("close", 1006, Buffer.from("transient drop"));
    await vi.advanceTimersByTimeAsync(1000);
    const reconnectedSocket = requireSocket(1);
    openSocket(reconnectedSocket);
    emitSessionUpdated(reconnectedSocket);
    bridge.sendUserMessage?.("Say hello after reconnect.");
    expect(parseSent(reconnectedSocket).slice(-3)).toEqual([
      {
        type: "conversation.item.create",
        item: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "Say hello after reconnect." }],
        },
      },
      expect.objectContaining({ type: "session.update" }),
      expectedResponseCreateEvent(),
    ]);
  });

  it("keeps an automatic response playing after an uncorrelated duplicate create rejection", async () => {
    const onAudio = vi.fn();
    const onError = vi.fn();
    const onEvent = vi.fn();
    const onResponseDone = vi.fn();
    const { bridge, socket } = await ready({
      providerConfig: { apiKey: "fixture-key", baseUrl: "wss://relay.example.test/v1/realtime" },
      onAudio,
      onError,
      onEvent,
      onResponseDone,
    });
    const responseId = "resp_1";
    emitServerEvent(socket, { type: "response.created", response: { id: responseId } });
    emitServerEvent(socket, {
      type: "error",
      event_id: "server-event-id",
      error: {
        type: "invalid_request_error",
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress: resp_1",
        param: null,
        event_id: null,
      },
    });
    const audio = Buffer.from("assistant audio");
    emitServerEvent(socket, {
      type: "response.output_audio.delta",
      delta: audio.toString("base64"),
    });
    emitServerEvent(socket, {
      type: "response.done",
      response: { id: responseId, status: "completed" },
    });

    expect(onError).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "error" }));
    expect(onAudio.mock.calls.map(([chunk]) => chunk)).toEqual([audio]);
    expect(onResponseDone).toHaveBeenCalledExactlyOnceWith({ responseId, status: "completed" });
    expect(sentOfType(socket, "response.create")).toHaveLength(0);
    await bridge.close();
  });

  it("turns active-response errors into a deferred response.create retry", async () => {
    const onError = vi.fn();
    const onResponseDone = vi.fn();
    const { bridge, socket } = await ready({ onError, onResponseDone });
    bridge.sendUserMessage?.("trigger active-response retry");
    const responseCreateEvent = eventId(socket, "response.create");
    emitServerEvent(socket, {
      type: "error",
      error: {
        code: "conversation_already_has_active_response",
        message: "Conversation already has an active response in progress: resp_1",
        event_id: responseCreateEvent,
      },
    });
    const afterError = parseSent(socket);
    expect(onResponseDone).not.toHaveBeenCalled();
    expect(afterError.filter((event) => event.type === "session.update")).toHaveLength(2);
    expectTurnDetection(socket, false, -2);
    emitServerEvent(socket, { type: "response.done" });
    expect(onError).not.toHaveBeenCalled();
    expect(parseSent(socket).slice(-1)).toEqual([expectedResponseCreateEvent()]);
    emitServerEvent(socket, { type: "response.done" });

    expectTurnDetection(socket);
  });
});
