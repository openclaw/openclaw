import { once } from "node:events";
import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import {
  createRealtimeVoiceSessionHarness,
  type RealtimeVoiceResponseOutcome,
} from "openclaw/plugin-sdk/realtime-voice";
import { expect, it, vi } from "vitest";
import { type WebSocket, WebSocketServer } from "ws";
import { createCatalogContextFixture } from "../../../plugins/capability-catalog.test-support.js";
import { loadBundledPluginFacade } from "../../../test-utils/bundled-plugin-public-surface.js";
import { acquireTestPortBlock } from "../../../test-utils/port-claims.js";
import { createGatewayRequestContext } from "../../server-request-context.js";
import { makeContextParams } from "../../server-request-context.test-support.js";
import { createRelayEventRecorder } from "./index.test-support.js";
import { closeRelaySession } from "./operations.js";
import { createTalkRealtimeRelaySession } from "./session-create.js";
import { relaySessions, TalkRealtimeRelayOutputOwnership } from "./state.js";

it.each([false, true])(
  "hands an interrupted xAI response to its successor without losing Talk ownership (activeResponseError=%s)",
  async (withActiveResponseError) => {
    const { default: plugin } = await loadBundledPluginFacade<{
      default: { register: (api: OpenClawPluginApi) => void };
    }>({ pluginId: "xai", artifactBasename: "index.js" });
    const registerRealtimeVoiceProvider =
      vi.fn<OpenClawPluginApi["registerRealtimeVoiceProvider"]>();
    plugin.register(createTestPluginApi({ registerRealtimeVoiceProvider }));
    const factory = registerRealtimeVoiceProvider.mock.calls[0]?.[0];
    if (typeof factory !== "function") {
      throw new Error("Expected xAI voice provider factory");
    }
    const provider = factory(
      createCatalogContextFixture(() => {
        throw new Error("Unexpected host operation");
      }),
    );
    const harness = createRealtimeVoiceSessionHarness({
      talk: {
        sessionId: "xai-interruption",
        mode: "realtime",
        transport: "gateway-relay",
        brain: "agent-consult",
        provider: "xai",
      },
      talkPayloads: {
        turnStarted: () => ({}),
        turnEnded: (reason) => ({ reason }),
        inputAudioDelta: () => ({}),
        outputAudioStarted: () => ({}),
        outputAudioDelta: () => ({}),
        outputAudioDone: (reason) => ({ reason }),
      },
    });
    const errors: string[] = [];
    const finished = Promise.withResolvers<void>();
    let failed = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>();
    const fail = (message: string) => {
      errors.push(message);
      failed.resolve();
      finished.resolve();
    };
    const ownership = new TalkRealtimeRelayOutputOwnership(
      () => harness.talk.activeTurnId,
      () => harness.ensureTurn(),
      fail,
      () => false,
    );
    const onTranscript = vi.fn();
    const onToolCall = vi.fn();
    const sendAudio = vi.fn();
    const outcomes = vi.fn((outcome: RealtimeVoiceResponseOutcome) =>
      ownership.finish(outcome.responseId),
    );
    const claim = await acquireTestPortBlock({ offsets: [0] });
    const server = new WebSocketServer({ host: "127.0.0.1", port: claim.port });
    const connected = new Promise<WebSocket>((resolve) => {
      server.once("connection", resolve);
    });
    await once(server, "listening");
    server.on("connection", (socket) => {
      socket.once("message", () => socket.send(JSON.stringify({ type: "session.updated" })));
    });
    const session = harness.createBridge({
      provider: ownership.bind(provider, vi.fn()),
      providerConfig: { apiKey: "fixture-value", baseUrl: `http://127.0.0.1:${claim.port}/v1` },
      audioSink: { sendAudio },
      onTranscript,
      onToolCall,
      onResponseDone: outcomes,
      onError: (error) => fail(error.message),
      onClose: () => closed.resolve(),
      onEvent: (event) => {
        if (
          event.direction === "server" &&
          event.type === "response.done" &&
          event.responseId === "B"
        ) {
          finished.resolve();
        }
      },
    });
    try {
      await session.bridge.connect();
      const socket = await connected;
      const send = (type: string, fields: object = {}) =>
        socket.send(JSON.stringify({ type, ...fields }));
      send("response.created", { response: { id: "A" } });
      send("response.function_call_arguments.done", {
        response_id: "A",
        item_id: "old-tool",
        call_id: "old-call",
        name: "lookup",
        arguments: "{}",
      });
      if (withActiveResponseError) {
        send("error", {
          error: { message: "Conversation already has an active response in progress: A" },
        });
      }
      send("input_audio_buffer.speech_started");
      send("conversation.item.input_audio_transcription.completed", {
        item_id: "question",
        transcript: "new question",
      });
      send("response.created", { response: { id: "B" } });
      send("response.output_audio.delta", { response_id: "A", delta: "AAA=" });
      send("response.output_text.done", { response_id: "A", text: "stale answer" });
      send("response.done", { response: { id: "A", status: "cancelled" } });
      send("response.output_audio.delta", { response_id: "B", delta: "AAA=" });
      send("response.done", { response: { id: "B", status: "completed" } });
      await finished.promise;
      expect(errors).toEqual([]);
      expect(session.bridge.isConnected()).toBe(true);
      expect(outcomes.mock.calls.map(([outcome]) => outcome)).toEqual([
        { status: "cancelled", responseId: "A" },
        { status: "completed", responseId: "B" },
      ]);
      const terminals = harness.talk.recentEvents.filter(
        (event) => event.type === "turn.cancelled" || event.type === "turn.ended",
      );
      expect(terminals.map((event) => event.type)).toEqual(["turn.cancelled", "turn.ended"]);
      expect(terminals[0]?.turnId).not.toBe(terminals[1]?.turnId);
      expect(ownership.phase).toBe("unowned");
      expect(sendAudio).toHaveBeenCalledOnce();
      expect(onToolCall).not.toHaveBeenCalled();
      expect(onTranscript.mock.calls.filter((call) => call[2])).toEqual([
        ["user", "new question", true, { textMode: "snapshot" }],
      ]);
      send("error", { error: { message: "Provider authentication failed" } });
      await failed.promise;
      expect(errors).toEqual(["Provider authentication failed"]);
      failed = Promise.withResolvers<void>();
      send("response.created", { response: { id: "C" } });
      send("response.created", { response: { id: "D" } });
      await failed.promise;
      expect(errors).toContain("Realtime provider output has no live response owner.");
      send("response.output_audio.delta", { response_id: "D", delta: "not base64" });
      await closed.promise;
      expect(session.bridge.isConnected()).toBe(false);
      expect(errors).toContain("xAI realtime voice stream returned malformed base64 audio data");
    } finally {
      await session.close();
      harness.close();
      for (const socket of server.clients) {
        socket.terminate();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await claim.release();
    }
  },
);

it("flushes buffered assistant transcript before releasing Talk ownership on response.cancelled", async () => {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: { register: (api: OpenClawPluginApi) => void };
  }>({ pluginId: "xai", artifactBasename: "index.js" });
  const registerRealtimeVoiceProvider = vi.fn<OpenClawPluginApi["registerRealtimeVoiceProvider"]>();
  plugin.register(createTestPluginApi({ registerRealtimeVoiceProvider }));
  const factory = registerRealtimeVoiceProvider.mock.calls[0]?.[0];
  if (typeof factory !== "function") {
    throw new Error("Expected xAI voice provider factory");
  }
  const provider = factory(
    createCatalogContextFixture(() => {
      throw new Error("Unexpected host operation");
    }),
  );
  const harness = createRealtimeVoiceSessionHarness({
    talk: {
      sessionId: "xai-cancel-transcript",
      mode: "realtime",
      transport: "gateway-relay",
      brain: "agent-consult",
      provider: "xai",
    },
    talkPayloads: {
      turnStarted: () => ({}),
      turnEnded: (reason) => ({ reason }),
      inputAudioDelta: () => ({}),
      outputAudioStarted: () => ({}),
      outputAudioDelta: () => ({}),
      outputAudioDone: (reason) => ({ reason }),
    },
  });
  const errors: string[] = [];
  const finished = Promise.withResolvers<void>();
  const fail = (message: string) => {
    errors.push(message);
    finished.resolve();
  };
  const ownership = new TalkRealtimeRelayOutputOwnership(
    () => harness.talk.activeTurnId,
    () => harness.ensureTurn(),
    fail,
    () => false,
  );
  const assistantFinals: Array<{ text: string; turnId: string | undefined }> = [];
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const server = new WebSocketServer({ host: "127.0.0.1", port: claim.port });
  const connected = new Promise<WebSocket>((resolve) => {
    server.once("connection", resolve);
  });
  await once(server, "listening");
  server.on("connection", (socket) => {
    socket.once("message", () => socket.send(JSON.stringify({ type: "session.updated" })));
  });
  const session = harness.createBridge({
    provider: ownership.bind(provider, vi.fn()),
    providerConfig: { apiKey: "fixture-value", baseUrl: `http://127.0.0.1:${claim.port}/v1` },
    audioSink: { sendAudio: vi.fn() },
    onTranscript: (role, text, isFinal) => {
      if (role === "assistant" && isFinal) {
        const turnId = ownership.resolve(true);
        assistantFinals.push({ text, turnId });
      }
    },
    onResponseDone: (outcome) => ownership.finish(outcome.responseId),
    onError: (error) => fail(error.message),
    onEvent: (event) => {
      if (
        event.direction === "server" &&
        event.type === "response.done" &&
        event.responseId === "B"
      ) {
        finished.resolve();
      }
    },
  });
  try {
    await session.bridge.connect();
    const socket = await connected;
    const send = (type: string, fields: object = {}) =>
      socket.send(JSON.stringify({ type, ...fields }));
    send("response.created", { response: { id: "A" } });
    send("response.output_audio_transcript.delta", {
      response_id: "A",
      delta: "The kitchen light is",
    });
    send("response.cancelled", { response: { id: "A" } });
    send("response.done", { response: { id: "A", status: "cancelled" } });
    send("response.created", { response: { id: "B" } });
    send("response.output_audio_transcript.delta", {
      response_id: "B",
      delta: "All set.",
    });
    send("response.done", { response: { id: "B", status: "completed" } });
    await finished.promise;
    expect(errors).toEqual([]);
    expect(session.bridge.isConnected()).toBe(true);
    expect(ownership.phase).toBe("unowned");
    expect(assistantFinals).toHaveLength(2);
    expect(assistantFinals[0]?.text).toBe("The kitchen light is");
    expect(assistantFinals[0]?.turnId).toBeTruthy();
    expect(assistantFinals[1]?.text).toBe("All set.");
    expect(assistantFinals[1]?.turnId).toBeTruthy();
    expect(assistantFinals[0]?.turnId).not.toBe(assistantFinals[1]?.turnId);
  } finally {
    await session.close();
    harness.close();
    for (const socket of server.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await claim.release();
  }
});

it("fences stale keyed output and no-ID response.done during active-response recovery through createTalkRealtimeRelaySession", async () => {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: { register: (api: OpenClawPluginApi) => void };
  }>({ pluginId: "xai", artifactBasename: "index.js" });
  const registerRealtimeVoiceProvider = vi.fn<OpenClawPluginApi["registerRealtimeVoiceProvider"]>();
  plugin.register(createTestPluginApi({ registerRealtimeVoiceProvider }));
  const factory = registerRealtimeVoiceProvider.mock.calls[0]?.[0];
  if (typeof factory !== "function") {
    throw new Error("Expected xAI voice provider factory");
  }
  const provider = factory(
    createCatalogContextFixture(() => {
      throw new Error("Unexpected host operation");
    }),
  );
  const claim = await acquireTestPortBlock({ offsets: [0] });
  const server = new WebSocketServer({ host: "127.0.0.1", port: claim.port });
  const connected = new Promise<WebSocket>((resolve) => {
    server.once("connection", resolve);
  });
  const sentByClient: Array<{ type?: string }> = [];
  let onCreateCount: ((count: number) => void) | undefined;
  const waitForCreates = (target: number) =>
    new Promise<void>((resolve) => {
      const check = (count: number) => {
        if (count >= target) {
          onCreateCount = undefined;
          resolve();
        }
      };
      onCreateCount = check;
      check(sentByClient.filter((frame) => frame.type === "response.create").length);
    });
  await once(server, "listening");
  server.on("connection", (socket) => {
    let updated = false;
    socket.on("message", (raw) => {
      const parsed = JSON.parse(String(raw)) as { type?: string };
      sentByClient.push(parsed);
      if (!updated) {
        updated = true;
        socket.send(JSON.stringify({ type: "session.updated" }));
      }
      onCreateCount?.(sentByClient.filter((frame) => frame.type === "response.create").length);
    });
  });

  const recorder = createRelayEventRecorder();
  const context = createGatewayRequestContext(makeContextParams());
  const ready = Promise.withResolvers<void>();
  const replyBCompleted = Promise.withResolvers<void>();
  const recordBroadcast = (
    recorder.context as {
      broadcastToConnIds: (
        event: string,
        payload: unknown,
        connIds: ReadonlySet<string>,
        opts?: { dropIfSlow?: boolean },
      ) => void;
    }
  ).broadcastToConnIds;
  context.broadcastToConnIds = (event, payload, connIds, opts) => {
    recordBroadcast(event, payload, connIds, opts);
    const p = payload as { type?: string; responseId?: string };
    if (p?.type === "ready") {
      ready.resolve();
    }
    if (p?.type === "audioDone" && p.responseId === "B") {
      replyBCompleted.resolve();
    }
  };

  const created = createTalkRealtimeRelaySession({
    cfg: {},
    connId: "conn-xai-recovery",
    context,
    provider,
    providerConfig: { apiKey: "fixture-value", baseUrl: `http://127.0.0.1:${claim.port}/v1` },
    instructions: "brief",
    tools: [],
    controlSource: "none",
    sessionTarget: Object.freeze({
      agentId: "main",
      sessionKey: "agent:main:main",
      canonicalKey: "agent:main:main",
      storePath: "/tmp/xai-relay-recovery-sessions.json",
      assertCurrent: () => {},
    }),
  });
  const relay = relaySessions.get(created.relaySessionId)!;
  try {
    const socket = await connected;
    await ready.promise;
    const send = (type: string, fields: object = {}) =>
      socket.send(JSON.stringify({ type, ...fields }));

    send("response.created", { response: { id: "A" } });
    send("response.done", { response: { id: "A", status: "completed", output: [] } });
    await new Promise((resolve) => setTimeout(resolve, 25));

    relay.bridge.sendUserMessage?.("Deferred reply");
    await waitForCreates(1);

    send("error", {
      error: { message: "Conversation already has an active response in progress: X" },
    });
    send("response.output_audio.delta", {
      response_id: "A",
      item_id: "item-stale-a",
      delta: Buffer.alloc(960, 0x22).toString("base64"),
    });
    send("response.output_text.done", { response_id: "A", text: "stale A" });
    send("response.done", { response: { status: "completed", output: [] } });
    send("response.done", { response: { id: "A", status: "completed", output: [] } });
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(sentByClient.filter((frame) => frame.type === "response.create")).toHaveLength(1);
    expect(
      recorder.events.filter((entry) => (entry.payload as { type?: string })?.type === "audio"),
    ).toHaveLength(0);
    expect(
      recorder.events.filter((entry) => (entry.payload as { type?: string })?.type === "error"),
    ).toHaveLength(0);
    expect(
      recorder.events.filter(
        (entry) =>
          (entry.payload as { type?: string; text?: string })?.type === "transcript" &&
          (entry.payload as { text?: string })?.text === "stale A",
      ),
    ).toHaveLength(0);

    send("response.done", {
      response: {
        id: "X",
        status: "completed",
        output: [
          {
            id: "item-x",
            type: "message",
            role: "assistant",
            content: [{ type: "audio", transcript: "Unowned recovery response X" }],
          },
        ],
      },
    });
    await waitForCreates(2);
    expect(sentByClient.filter((frame) => frame.type === "response.create")).toHaveLength(2);
    expect(
      recorder.events.filter((entry) => (entry.payload as { type?: string })?.type === "error"),
    ).toHaveLength(0);
    expect(
      recorder.events.filter(
        (entry) =>
          (entry.payload as { type?: string; text?: string })?.type === "transcript" &&
          (entry.payload as { text?: string })?.text === "Unowned recovery response X",
      ),
    ).toHaveLength(0);
    expect(
      recorder.events.filter(
        (entry) =>
          (entry.payload as { type?: string; responseId?: string })?.type === "audioDone" &&
          (entry.payload as { responseId?: string })?.responseId === "X",
      ),
    ).toHaveLength(0);

    send("response.created", { response: { id: "B" } });
    send("response.output_audio.delta", {
      response_id: "B",
      item_id: "item-b",
      delta: Buffer.alloc(960, 0x44).toString("base64"),
    });
    send("response.output_audio_transcript.done", {
      response_id: "B",
      transcript: "Fresh reply B",
    });
    send("response.done", { response: { id: "B", status: "completed", output: [] } });
    await replyBCompleted.promise;

    expect(sentByClient.filter((frame) => frame.type === "response.create")).toHaveLength(2);
    expect(
      recorder.events.filter((entry) => (entry.payload as { type?: string })?.type === "audio")
        .length,
    ).toBeGreaterThanOrEqual(1);
    expect(
      recorder.events.some(
        (entry) =>
          (entry.payload as { type?: string; text?: string; final?: boolean })?.type ===
            "transcript" &&
          (entry.payload as { text?: string })?.text === "Fresh reply B" &&
          (entry.payload as { final?: boolean })?.final === true,
      ),
    ).toBe(true);
    expect(
      recorder.events.filter((entry) => (entry.payload as { type?: string })?.type === "error"),
    ).toHaveLength(0);
  } finally {
    await closeRelaySession(relay, "completed");
    for (const socket of server.clients) {
      socket.terminate();
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await claim.release();
  }
});
