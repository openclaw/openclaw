import type {
  RealtimeVoiceBridge,
  RealtimeVoiceBridgeCreateRequest,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "vitest";

const { FakeWebSocket } = await vi.hoisted(() => import("./realtime-voice-socket.test-support.js"));

vi.mock("./ws-runtime.js", () => ({
  WebSocket: FakeWebSocket,
}));

import { buildXaiRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { openRealtimeBridge, parseSent } from "./realtime-voice-provider.test-support.js";

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const bridges: Array<{ close(): Promise<void> | void }> = [];

type BridgeCallback<K extends keyof RealtimeVoiceBridgeCreateRequest> = Extract<
  NonNullable<RealtimeVoiceBridgeCreateRequest[K]>,
  (...args: never[]) => unknown
>;
type CallbackMock<K extends keyof RealtimeVoiceBridgeCreateRequest> = Mock<BridgeCallback<K>>;

async function connectXaiBridge(
  callbacks: {
    onAudio?: CallbackMock<"onAudio">;
    onClearAudio?: CallbackMock<"onClearAudio">;
    onToolCall?: CallbackMock<"onToolCall">;
    onTranscript?: CallbackMock<"onTranscript">;
    onError?: CallbackMock<"onError">;
    onResponseDone?: CallbackMock<"onResponseDone">;
    onEvent?: CallbackMock<"onEvent">;
  } = {},
) {
  const onAudio = callbacks.onAudio ?? vi.fn<BridgeCallback<"onAudio">>();
  const onClearAudio = callbacks.onClearAudio ?? vi.fn<BridgeCallback<"onClearAudio">>();
  const onToolCall = callbacks.onToolCall ?? vi.fn<BridgeCallback<"onToolCall">>();
  const onTranscript = callbacks.onTranscript ?? vi.fn<BridgeCallback<"onTranscript">>();
  const onError = callbacks.onError ?? vi.fn<BridgeCallback<"onError">>();
  const onResponseDone = callbacks.onResponseDone ?? vi.fn<BridgeCallback<"onResponseDone">>();
  const onEvent = callbacks.onEvent ?? vi.fn<BridgeCallback<"onEvent">>();
  const bridge: RealtimeVoiceBridge = buildXaiRealtimeVoiceProvider().createBridge({
    providerConfig: {
      apiKey: "xai-chaos-test", // pragma: allowlist secret
    },
    onAudio,
    onClearAudio,
    onToolCall,
    onTranscript,
    onError,
    onResponseDone,
    onEvent,
  });
  bridges.push(bridge);
  const index = FakeWebSocket.instances.length;
  const socket = await openRealtimeBridge(bridge, index);
  return {
    bridge,
    socket,
    onAudio,
    onClearAudio,
    onToolCall,
    onTranscript,
    onError,
    onResponseDone,
    onEvent,
  };
}

describe("xAI realtime voice response lifecycle and chaos fuzzer", () => {
  beforeEach(() => {
    FakeWebSocket.instances = [];
  });

  afterEach(async () => {
    for (const bridge of bridges.splice(0)) {
      await bridge.close();
    }
  });

  it("flushes a deferred announcement when a pending tool call settles with suppressResponse", async () => {
    const { bridge, socket } = await connectXaiBridge();

    socket.emitServer({ type: "response.created", response: { id: "resp-tool" } });
    socket.emitServer({
      type: "response.done",
      response: {
        id: "resp-tool",
        status: "completed",
        output: [
          {
            id: "item-call-1",
            type: "function_call",
            status: "completed",
            call_id: "call-1",
            name: "lookup_status",
            arguments: '{"question":"Check status"}',
          },
        ],
      },
    });

    bridge.sendUserMessage?.("Background answer ready.");
    expect(parseSent(socket).filter((e) => e.type === "response.create")).toHaveLength(0);

    bridge.submitToolResult("call-1", { status: "cancelled" }, { suppressResponse: true });

    expect(parseSent(socket).filter((e) => e.type === "response.create")).toEqual([
      { type: "response.create" },
    ]);
  });

  it("recovers from response.cancelled without leaving cancel-in-flight deadlocked", async () => {
    const { bridge, socket, onAudio, onTranscript } = await connectXaiBridge();

    socket.emitServer({ type: "input_audio_buffer.speech_started", item_id: "item-u1" });
    socket.emitServer({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-u1",
      transcript: "Check the kitchen",
    });
    socket.emitServer({ type: "response.created", response: { id: "resp-1" } });
    socket.emitServer({
      type: "response.output_audio_transcript.delta",
      response_id: "resp-1",
      delta: "The kitchen light is",
    });
    bridge.handleBargeIn?.({ audioPlaybackActive: true });

    socket.emitServer({ type: "response.cancelled", response: { id: "resp-1" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "resp-1", status: "cancelled", output: [] },
    });

    expect(onTranscript).toHaveBeenCalledWith("user", "Check the kitchen", true, {
      textMode: "snapshot",
    });
    expect(onTranscript).toHaveBeenCalledWith("assistant", "The kitchen light is", true);

    bridge.sendUserMessage?.("Second turn after cancel.");
    const creates = parseSent(socket).filter((e) => e.type === "response.create");
    expect(creates).toHaveLength(1);

    socket.emitServer({ type: "response.created", response: { id: "resp-2" } });
    socket.emitServer({
      type: "response.output_audio.delta",
      response_id: "resp-2",
      item_id: "item-2",
      delta: Buffer.alloc(480).toString("base64"),
    });
    expect(onAudio).toHaveBeenCalledTimes(1);
  });

  it("settles the current input transcript before announcing response.cancelled", async () => {
    const order: string[] = [];
    const { socket } = await connectXaiBridge({
      onTranscript: vi.fn<BridgeCallback<"onTranscript">>((role, text, final) => {
        if (final) {
          order.push(`${role}:${text}`);
        }
      }),
      onEvent: vi.fn<BridgeCallback<"onEvent">>((event) => {
        if (event.direction === "server" && event.type === "response.cancelled") {
          order.push("response.cancelled");
        }
      }),
    });

    socket.emitServer({ type: "input_audio_buffer.speech_started", item_id: "item-u1" });
    socket.emitServer({
      type: "conversation.item.input_audio_transcription.completed",
      item_id: "item-u1",
      transcript: "Check the kitchen",
    });
    socket.emitServer({ type: "response.created", response: { id: "resp-1" } });
    socket.emitServer({ type: "response.cancelled", response: { id: "resp-1" } });

    expect(order).toEqual(["user:Check the kitchen", "response.cancelled"]);
  });

  it("releases responseCreateInFlight when cancel returns no active response", async () => {
    const { bridge, socket } = await connectXaiBridge();

    bridge.sendUserMessage?.("First turn before response.created arrives.");
    bridge.handleBargeIn?.({ audioPlaybackActive: true });
    socket.emitServer({
      type: "error",
      error: { message: "Cancellation failed: no active response found" },
    });

    bridge.sendUserMessage?.("Recovery turn.");
    const creates = parseSent(socket).filter((e) => e.type === "response.create");
    expect(creates).toHaveLength(2);
  });

  it("recovers from active-response error after an earlier response already ended", async () => {
    const { bridge, socket } = await connectXaiBridge();

    socket.emitServer({ type: "response.created", response: { id: "r-1" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "r-1", status: "completed", output: [] },
    });

    bridge.sendUserMessage?.("Announce after r-1.");
    socket.emitServer({
      type: "error",
      error: { message: "Conversation already has an active response in progress: resp_vad" },
    });

    socket.emitServer({
      type: "response.done",
      response: { id: "resp_vad", status: "completed", output: [] },
    });

    const creates = parseSent(socket).filter((e) => e.type === "response.create");
    expect(creates).toHaveLength(2);
    expect(creates[1]).toEqual({ type: "response.create" });
  });

  it("keeps a retired terminal fenced during active-response recovery and drops recovery terminal output", async () => {
    const { bridge, socket, onAudio, onResponseDone, onTranscript, onToolCall, onEvent } =
      await connectXaiBridge();

    socket.emitServer({ type: "response.created", response: { id: "resp-a" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "resp-a", status: "completed", output: [] },
    });
    expect(onResponseDone).toHaveBeenCalledTimes(1);

    bridge.sendUserMessage?.("Deferred turn after resp-a.");
    expect(parseSent(socket).filter((e) => e.type === "response.create")).toHaveLength(1);

    socket.emitServer({
      type: "error",
      error: { message: "Conversation already has an active response in progress: resp-x" },
    });

    socket.emitServer({
      type: "response.output_audio.delta",
      response_id: "resp-a",
      item_id: "item-a",
      delta: Buffer.alloc(480).toString("base64"),
    });
    socket.emitServer({
      type: "response.done",
      response: { status: "completed", output: [] },
    });
    socket.emitServer({
      type: "response.done",
      response: { id: "resp-a", status: "completed", output: [] },
    });

    expect(onAudio).not.toHaveBeenCalled();
    expect(onResponseDone).toHaveBeenCalledTimes(1);
    expect(parseSent(socket).filter((e) => e.type === "response.create")).toHaveLength(1);

    socket.emitServer({
      type: "response.done",
      response: {
        id: "resp-x",
        status: "completed",
        output: [
          {
            id: "item-x",
            type: "message",
            role: "assistant",
            content: [{ type: "audio", transcript: "Unowned recovery response X" }],
          },
          {
            id: "fc-x",
            type: "function_call",
            status: "completed",
            call_id: "call-x",
            name: "lookup_status",
            arguments: '{"question":"orphan"}',
          },
        ],
      },
    });

    expect(onTranscript).not.toHaveBeenCalled();
    expect(onToolCall).not.toHaveBeenCalled();
    expect(onResponseDone).toHaveBeenCalledTimes(1);
    expect(
      onEvent.mock.calls.some(
        ([event]) => event.direction === "server" && event.responseId === "resp-x",
      ),
    ).toBe(false);
    expect(parseSent(socket).filter((e) => e.type === "response.create")).toHaveLength(2);

    socket.emitServer({ type: "response.created", response: { id: "resp-b" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "resp-b", status: "completed", output: [] },
    });
    expect(onResponseDone).toHaveBeenCalledTimes(2);
    expect(onResponseDone).toHaveBeenLastCalledWith({
      status: "completed",
      responseId: "resp-b",
    });
  });

  it("fences an unkeyed duplicate response.done while the next response.create is in flight", async () => {
    const { bridge, socket, onResponseDone } = await connectXaiBridge();

    socket.emitServer({ type: "response.created", response: { id: "r-1" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "r-1", status: "completed", output: [] },
    });
    expect(onResponseDone).toHaveBeenCalledTimes(1);

    bridge.sendUserMessage?.("Next turn while create is in flight.");
    socket.emitServer({
      type: "response.done",
      response: { status: "completed", output: [] },
    });
    expect(onResponseDone).toHaveBeenCalledTimes(1);

    socket.emitServer({ type: "response.created", response: { id: "r-2" } });
    socket.emitServer({
      type: "response.done",
      response: { id: "r-2", status: "completed", output: [] },
    });
    expect(onResponseDone).toHaveBeenCalledTimes(2);
  });

  it("survives malformed and fuzzed server frames without crashing or poisoning valid turns", async () => {
    const { bridge, socket, onError } = await connectXaiBridge();
    const fuzzedEvents: unknown[] = [
      { type: "response.output_audio.delta" },
      { type: "response.output_audio.delta", delta: "" },
      { type: "response.output_text.delta", delta: "" },
      { type: "response.output_text.done" },
      { type: "conversation.item.input_audio_transcription.completed" },
      {
        type: "conversation.item.input_audio_transcription.failed",
        error: { message: "asr failed" },
      },
      { type: "response.function_call_arguments.delta", delta: "{" },
      {
        type: "response.function_call_arguments.done",
        item_id: "bad-1",
        call_id: "bad-call-1",
        name: "t",
        arguments: "{not json",
      },
      {
        type: "response.done",
        response: {
          id: "bad-r",
          status: "completed",
          output: [
            {
              id: "bad-1",
              type: "function_call",
              status: "completed",
              call_id: "bad-call-1",
              name: "t",
              arguments: "{not json",
            },
          ],
        },
      },
      {
        type: "response.done",
        response: {
          id: "bad-r2",
          status: "completed",
          output: [
            {
              id: "bad-2",
              type: "function_call",
              status: "completed",
              call_id: "bad-call-2",
              name: "t",
              arguments: "[1,2,3]",
            },
          ],
        },
      },
      { type: "unknown.future.event", payload: { nested: [1, null, "x"] } },
      { type: "error", error: null },
      { type: "error", error: { message: "Cancellation failed: no active response found" } },
    ];

    for (const frame of fuzzedEvents) {
      expect(() => socket.emitServer(frame as never)).not.toThrow();
    }
    expect(bridge.isConnected()).toBe(true);
    const beforeCreates = parseSent(socket).filter((e) => e.type === "response.create").length;
    bridge.sendUserMessage?.("Post-fuzz probe");
    expect(parseSent(socket).filter((e) => e.type === "response.create").length).toBeGreaterThan(
      beforeCreates,
    );
    expect(onError.mock.calls.length).toBeGreaterThanOrEqual(0);
  });

  it("seeded chaos monkey: 20 seeds x 80 randomized steps never deadlock response creation", async () => {
    const validAudio = Buffer.alloc(960, 0x11).toString("base64");
    for (let seed = 1; seed <= 20; seed += 1) {
      const rand = mulberry32(seed * 9973);
      const pendingCalls = new Set<string>();
      const { bridge, socket } = await connectXaiBridge({
        onToolCall: vi.fn((tc: { callId: string }) => {
          pendingCalls.add(tc.callId);
        }),
      });
      let seq = 0;
      let activeRespId: string | null = null;
      let createInFlight = false;

      for (let step = 0; step < 80; step += 1) {
        const roll = rand();
        if (roll < 0.12) {
          bridge.sendAudio(Buffer.alloc(320, step & 0xff));
        } else if (roll < 0.24) {
          bridge.sendUserMessage?.(`msg-${seed}-${step}`);
          createInFlight = true;
        } else if (roll < 0.34) {
          bridge.handleBargeIn?.({
            audioPlaybackActive: rand() < 0.7,
            force: rand() < 0.3,
          });
        } else if (roll < 0.44) {
          activeRespId = `r-${seed}-${++seq}`;
          createInFlight = false;
          socket.emitServer({ type: "response.created", response: { id: activeRespId } });
        } else if (roll < 0.56) {
          socket.emitServer({
            type: "response.output_audio.delta",
            response_id: activeRespId ?? `r-orphan-${seq}`,
            item_id: `item-${seq}`,
            delta: validAudio,
          });
        } else if (roll < 0.64) {
          const id = activeRespId ?? `r-done-${++seq}`;
          const emitTool = rand() < 0.35;
          const callId = `call-${seed}-${++seq}`;
          socket.emitServer({
            type: "response.done",
            response: {
              id,
              status: rand() < 0.8 ? "completed" : "cancelled",
              output: emitTool
                ? [
                    {
                      id: `fc-${seq}`,
                      type: "function_call",
                      status: "completed",
                      call_id: callId,
                      name: "lookup_status",
                      arguments: JSON.stringify({ question: `q-${step}` }),
                    },
                  ]
                : [],
            },
          });
          activeRespId = null;
          createInFlight = false;
        } else if (roll < 0.7) {
          if (activeRespId) {
            socket.emitServer({ type: "response.cancelled", response: { id: activeRespId } });
            activeRespId = null;
            createInFlight = false;
          }
        } else if (roll < 0.78 && pendingCalls.size > 0) {
          const [callId] = pendingCalls;
          pendingCalls.delete(callId!);
          const suppress = rand() < 0.5;
          bridge.submitToolResult(
            callId!,
            { result: `ok-${step}` },
            suppress ? { suppressResponse: true } : undefined,
          );
        } else if (roll < 0.86) {
          socket.emitServer({
            type: "input_audio_buffer.speech_started",
            item_id: `u-${seq}`,
          });
          socket.emitServer({
            type: "conversation.item.input_audio_transcription.completed",
            item_id: `u-${seq}`,
            transcript: `hello ${step}`,
          });
          socket.emitServer({
            type: "input_audio_buffer.speech_stopped",
            item_id: `u-${seq}`,
          });
        } else if (roll < 0.93) {
          bridge.acknowledgeMark();
        } else {
          socket.emitServer({
            type: "error",
            error: {
              message:
                rand() < 0.5
                  ? "Cancellation failed: no active response found"
                  : "Conversation already has an active response in progress: resp_x",
            },
          });
        }
      }

      if (activeRespId || createInFlight) {
        const quiesceId = activeRespId ?? `quiesce-${seed}`;
        if (!activeRespId) {
          socket.emitServer({
            type: "response.created",
            response: { id: quiesceId },
          });
        }
        socket.emitServer({
          type: "response.done",
          response: { id: quiesceId, status: "completed", output: [] },
        });
      }
      socket.emitServer({
        type: "error",
        error: { message: "Cancellation failed: no active response found" },
      });
      for (const callId of pendingCalls) {
        pendingCalls.delete(callId);
        bridge.submitToolResult(callId, { result: "quiesce" }, { suppressResponse: true });
      }
      for (let i = 0; i < 100; i += 1) {
        bridge.acknowledgeMark();
      }
      for (let round = 0; round < 3; round += 1) {
        const finalId = `quiesce-final-${seed}-${round}`;
        socket.emitServer({
          type: "response.created",
          response: { id: finalId },
        });
        socket.emitServer({
          type: "response.done",
          response: { id: finalId, status: "completed", output: [] },
        });
      }

      const beforeProbe = parseSent(socket).filter((e) => e.type === "response.create").length;
      bridge.sendUserMessage?.(`quiesce-probe-${seed}`);
      const afterProbe = parseSent(socket).filter((e) => e.type === "response.create").length;
      const internal = bridge as unknown as Record<string, unknown>;
      expect(
        afterProbe,
        `seed=${seed} deadlocked response.create after quiescence: ${JSON.stringify({
          responseActive: internal.responseActive,
          responseCreateInFlight: internal.responseCreateInFlight,
          responseCancelInFlight: internal.responseCancelInFlight,
          responseCreatePending: internal.responseCreatePending,
          markQueue: (internal.markQueue as unknown[])?.length,
          pendingToolCallIds: [...((internal.pendingToolCallIds as Set<string>) ?? [])],
          outputResponse: internal.outputResponse,
          isConnected: bridge.isConnected(),
        })}`,
      ).toBeGreaterThan(beforeProbe);

      await bridge.close();
      expect(bridge.isConnected()).toBe(false);
    }
  });
});
