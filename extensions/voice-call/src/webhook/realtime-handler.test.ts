import { once } from "node:events";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  RealtimeVoiceBridge,
  ResolvedRealtimeVoiceProvider,
  RealtimeVoiceProviderPlugin,
  RealtimeVoiceSessionHarness,
} from "openclaw/plugin-sdk/realtime-voice";
import { rawDataToString } from "openclaw/plugin-sdk/webhook-ingress";
import { WebSocket, type RawData } from "openclaw/plugin-sdk/websocket-runtime";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { VoiceCallRealtimeConfig } from "../config.js";
import type { CallManager } from "../manager.js";
import type { CallRecord, NormalizedEvent, ToolHandlerContext } from "../types.js";
import { connectWs as openWebSocket, waitForClose } from "../websocket-test-support.js";
import { RealtimeAudioPacer } from "./realtime-audio-pacer.js";
import { makeBridge, makeCall as makeCallRecord } from "./realtime-call-control.test-helpers.js";
import { RealtimeCallHandler } from "./realtime-handler.js";
import {
  createRealtimeConfig,
  makeRequest,
  makeRealtimeProvider,
  updateCallMetadata,
  sendCarrierStart,
  startRealtimeServer,
  startStreamSessionServer,
} from "./realtime-handler.lifecycle.test-helpers.js";
import { StreamDisconnectGrace } from "./stream-disconnect-grace.js";

const realtimeVoiceHarnessTestHooks = vi.hoisted(() => ({
  onCreate: undefined as ((harness: RealtimeVoiceSessionHarness) => void) | undefined,
  sessions: new Map<string, RealtimeVoiceSessionHarness>(),
}));

vi.mock("openclaw/plugin-sdk/realtime-voice", async (importOriginal) => {
  const actual = await importOriginal<typeof import("openclaw/plugin-sdk/realtime-voice")>();
  return {
    ...actual,
    createRealtimeVoiceSessionHarness: (
      params: Parameters<typeof actual.createRealtimeVoiceSessionHarness>[0],
    ) => {
      const harness = actual.createRealtimeVoiceSessionHarness(params);
      realtimeVoiceHarnessTestHooks.sessions.set(params.talk.sessionId, harness);
      realtimeVoiceHarnessTestHooks.onCreate?.(harness);
      return harness;
    },
  };
});

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  realtimeVoiceHarnessTestHooks.onCreate = undefined;
  realtimeVoiceHarnessTestHooks.sessions.clear();
  vi.useRealTimers();
  for (const close of cleanup.splice(0).toReversed()) {
    await close();
  }
});

async function connectWs(url: string) {
  const ws = await openWebSocket(url);
  cleanup.push(async () => {
    if (ws.readyState !== WebSocket.CLOSED) {
      const closed = waitForClose(ws);
      ws.close();
      await closed;
    }
  });
  return ws;
}

const PROVIDER_WITH_LOCAL_BARGE_IN_CAPABILITIES = {
  transports: ["gateway-relay"],
  inputAudioFormats: [{ encoding: "g711_ulaw", sampleRateHz: 8000, channels: 1 }],
  outputAudioFormats: [{ encoding: "g711_ulaw", sampleRateHz: 8000, channels: 1 }],
  supportsBargeIn: true,
} satisfies NonNullable<RealtimeVoiceProviderPlugin["capabilities"]>;

const PROVIDER_BARGE_IN_CAPABILITIES = {
  ...PROVIDER_WITH_LOCAL_BARGE_IN_CAPABILITIES,
  handlesInputAudioBargeIn: true,
};

async function waitFor(
  callback: () => void | Promise<void>,
  options: { timeout?: number; interval?: number } = {},
) {
  await vi.waitFor(callback, { interval: 1, ...options });
}

async function waitForCalls(mock: unknown, count = 1) {
  await waitFor(() => expect(mock).toHaveBeenCalledTimes(count));
}

function delay(ms = 0) {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

type RealtimeBridgeRequest = Parameters<RealtimeVoiceProviderPlugin["createBridge"]>[0];
type RecentTalkEvent = { turnId?: string; type: string };

function makeCallHarness(
  bridge:
    | Partial<RealtimeVoiceBridge>
    | ((request: RealtimeBridgeRequest, index: number) => RealtimeVoiceBridge) = {},
  options: {
    call?: CallRecord;
    config?: Partial<VoiceCallRealtimeConfig>;
    deps?: {
      manager?: Partial<CallManager>;
      providerConfig?: Record<string, unknown>;
      capabilities?: ResolvedRealtimeVoiceProvider["capabilities"];
      realtimeProvider?: RealtimeVoiceProviderPlugin;
      resolveInstructions?: (call: CallRecord) => string;
      streamDisconnectLifecycle?: StreamDisconnectGrace;
    };
  } = {},
) {
  const call = options.call ?? makeCallRecord("CA-test");
  const calls = new Map([[call.providerCallId, call]]);
  const getCallByProviderCallId = (id: string) => {
    if (options.call) {
      return options.call;
    }
    const record = calls.get(id) ?? makeCallRecord(id);
    calls.set(id, record);
    return record;
  };
  const callbacks: RealtimeBridgeRequest[] = [];
  const processEvent = vi.fn<CallManager["processEvent"]>(async () => ({ kind: "processed" }));
  const endCall = vi.fn(async () => ({ success: true }));
  const createBridge = vi.fn((request: RealtimeBridgeRequest) => {
    callbacks.push(request);
    return typeof bridge === "function"
      ? bridge(request, callbacks.length - 1)
      : makeBridge(bridge);
  });
  const config = { ...createRealtimeConfig(), ...options.config };
  const streamDisconnectLifecycle =
    options.deps?.streamDisconnectLifecycle ?? new StreamDisconnectGrace(() => {});
  const provider = {
    ...makeRealtimeProvider(createBridge),
    ...options.deps?.realtimeProvider,
    createBridge,
  };
  const handler = new RealtimeCallHandler(
    config,
    {
      processEvent,
      endCall,
      updateCallMetadata,
      getCallForStream: vi.fn<CallManager["getCallForStream"]>(async () => undefined),
      getCallByProviderCallId,
      ...options.deps?.manager,
    } as unknown as CallManager,
    (record) => ({
      agentId: record.agentId ?? "main",
      provider,
      providerConfig: options.deps?.providerConfig ?? { apiKey: "test-key" },
      capabilities: options.deps?.capabilities,
      instructions: options.deps?.resolveInstructions?.(record) ?? config.instructions,
    }),
    "/voice/webhook",
    streamDisconnectLifecycle,
  );
  onTestFinished(async () => {
    try {
      await handler.close();
    } finally {
      streamDisconnectLifecycle.close();
    }
  });
  async function start(streamId = "MZ-test", providerCallId = call.providerCallId) {
    const count = callbacks.length;
    const ws = await connectWs((await startRealtimeServer(handler, providerCallId)).url);
    sendCarrierStart(ws, streamId, providerCallId);
    await waitFor(() => expect(callbacks).toHaveLength(count + 1));
    return { ws, callbacks: expectDefined(callbacks[count], "provider callbacks") };
  }
  return { call, handler, callbacks, createBridge, processEvent, endCall, start };
}

async function openConsult(
  run: Parameters<RealtimeCallHandler["registerToolHandler"]>[1],
  config?: Partial<VoiceCallRealtimeConfig>,
  bridge: Partial<RealtimeVoiceBridge> = {},
) {
  const submitToolResult = vi.fn<RealtimeVoiceBridge["submitToolResult"]>();
  const fixture = makeCallHarness({ submitToolResult, ...bridge }, { config });
  const consult = vi.fn(run);
  fixture.handler.registerToolHandler("openclaw_agent_consult", consult);
  return { ...fixture, ...(await fixture.start()), submitToolResult, consult };
}

function callTool(
  callbacks: RealtimeBridgeRequest | undefined,
  callId: string,
  name: string,
  args: unknown = {},
) {
  expectDefined(callbacks, "provider callbacks").onToolCall?.({
    itemId: callId,
    callId,
    name,
    args,
  });
}

function requestConsult(
  callbacks: RealtimeBridgeRequest | undefined,
  callId: string,
  question: string,
) {
  callTool(callbacks, callId, "openclaw_agent_consult", { question });
}

async function expectToolResult(
  submit: RealtimeVoiceBridge["submitToolResult"],
  id: string,
  result: unknown,
  last = false,
) {
  await waitFor(() => {
    if (last) {
      expect(submit).toHaveBeenLastCalledWith(id, result, undefined);
    } else {
      expect(submit).toHaveBeenCalledWith(id, result, undefined);
    }
  });
}

function resetContinuity(callbacks: RealtimeBridgeRequest | undefined) {
  expectDefined(callbacks, "provider callbacks").onEvent?.({
    direction: "client",
    type: "session.continuity.reset",
  });
}

function sendMedia(ws: WebSocket, audio: Buffer) {
  ws.send(JSON.stringify({ event: "media", media: { payload: audio.toString("base64") } }));
}

function parseWebSocketMessage(data: RawData): Record<string, unknown> {
  return JSON.parse(rawDataToString(data, "utf8")) as Record<string, unknown>;
}

async function syncOpeningCarrier(ws: WebSocket) {
  const pong = once(ws, "pong");
  ws.ping();
  await pong;
}

async function bargeInHarness(params: {
  direction?: CallRecord["direction"];
  initialGreeting?: string;
  handlesAgentConsult?: boolean;
  idleHangupMs?: number;
  bridge?: Pick<
    RealtimeVoiceBridge,
    "handlesInputAudioBargeIn" | "announcesResponseStart" | "outputAudioMode" | "pacesInputAudio"
  >;
  handlesProviderBargeIn?: boolean;
  interruptResponseOnInputAudio?: boolean;
  providerCallId: string;
}) {
  const triggerGreeting = vi.fn();
  const sendAudio = vi.fn();
  const handleBargeIn = vi.fn();
  const fixture = makeCallHarness(
    {
      handleBargeIn,
      sendAudio,
      triggerGreeting,
      ...params.bridge,
    },
    {
      config: params.idleHangupMs ? { idleHangupMs: params.idleHangupMs } : undefined,
      call: makeCallRecord(params.providerCallId, {
        direction: params.direction ?? "inbound",
        metadata: { initialMessage: params.initialGreeting },
      }),
      deps: {
        capabilities: params.handlesAgentConsult
          ? {
              ...PROVIDER_BARGE_IN_CAPABILITIES,
              handlesAgentConsult: true,
              supportsToolCalls: false,
            }
          : undefined,
        providerConfig: {
          apiKey: "test-key",
          interruptResponseOnInputAudio: params.interruptResponseOnInputAudio,
        },
        realtimeProvider: makeRealtimeProvider(() => makeBridge(), {
          capabilities: params.handlesProviderBargeIn
            ? PROVIDER_BARGE_IN_CAPABILITIES
            : PROVIDER_WITH_LOCAL_BARGE_IN_CAPABILITIES,
          id: params.handlesProviderBargeIn ? "openai" : "test",
        }),
      },
    },
  );
  const { ws, callbacks } = await fixture.start();
  const outboundMessages: Array<Record<string, unknown>> = [];
  ws.on("message", (data) => outboundMessages.push(parseWebSocketMessage(data)));
  return { ...fixture, ws, callbacks, triggerGreeting, sendAudio, handleBargeIn, outboundMessages };
}

function recentTalkEvents(call: CallRecord): RecentTalkEvent[] {
  return expectDefined(
    realtimeVoiceHarnessTestHooks.sessions.get(`voice-call:${call.callId}:realtime`),
    "voice-call realtime session harness",
  ).talk.recentEvents.slice(-12);
}

function talkEvents(call: CallRecord, type: string) {
  return recentTalkEvents(call).filter((event) => event.type === type);
}

function callEvents(
  processEvent: ReturnType<typeof vi.fn<CallManager["processEvent"]>>,
  type: NormalizedEvent["type"],
) {
  return processEvent.mock.calls.map(([event]) => event).filter((event) => event.type === type);
}

function transcripts(
  processEvent: ReturnType<typeof vi.fn<CallManager["processEvent"]>>,
  type: "call.speech" | "call.assistant-speech" = "call.speech",
) {
  return callEvents(processEvent, type).flatMap((event) =>
    event.type === "call.speech" || event.type === "call.assistant-speech"
      ? [event.transcript]
      : [],
  );
}

async function expectFrame(messages: Array<Record<string, unknown>>, type: string) {
  await waitFor(() => expect(messages.some((message) => message.event === type)).toBe(true));
}

function requireCancelledTurn(call: CallRecord): RecentTalkEvent & { turnId: string } {
  const cancelled = recentTalkEvents(call).find((event) => event.type === "turn.cancelled");
  if (!cancelled?.turnId) {
    throw new Error("expected barge-in to cancel the active turn");
  }
  return cancelled as RecentTalkEvent & { turnId: string };
}

describe("RealtimeCallHandler path routing", () => {
  it("finishes a failed telephony turn without closing the call", async () => {
    const { callbacks, call, ws } = await bargeInHarness({ providerCallId: "CA-response-failed" });
    callbacks.onTranscript?.("user", "first turn", true);
    callbacks.onAudio(Buffer.from([1]));
    callbacks.onResponseDone?.({
      status: "failed",
      responseId: "response-1",
      message: "provider failed",
    });
    expect(talkEvents(call, "turn.ended")).toHaveLength(1);
    expect(talkEvents(call, "output.audio.done")).toHaveLength(1);
    expect(talkEvents(call, "session.error")).toHaveLength(1);
    expect(ws.readyState).toBe(WebSocket.OPEN);
  });

  it("persists a final transcript before consulting without blocking carrier audio", async () => {
    const { callbacks, processEvent, handler, sendAudio, ws } = await bargeInHarness({
      providerCallId: "CA-pending-transcript",
    });
    const consult = vi.fn(async () => ({ text: "Deployment is healthy." }));
    handler.registerToolHandler("openclaw_agent_consult", consult);
    const persistence = createDeferred<Awaited<ReturnType<CallManager["processEvent"]>>>();
    processEvent.mockReturnValueOnce(persistence.promise);
    callbacks.onTranscript?.("user", "Check the deployment.", true);
    callbacks.onToolCall?.({
      itemId: "item-pending-store",
      callId: "consult-pending-store",
      name: "openclaw_agent_consult",
      args: { question: "Check the deployment." },
    });
    const audio = Buffer.from([0xff, 0xfe]);
    sendMedia(ws, audio);
    try {
      await waitFor(() => expect(sendAudio).toHaveBeenCalledWith(audio));
      expect(consult).not.toHaveBeenCalled();
      expect(processEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "call.speech",
          transcript: "Check the deployment.",
        }),
      );
      persistence.resolve({ kind: "processed" });
      await waitForCalls(consult);
    } finally {
      persistence.resolve({ kind: "processed" });
    }
  });

  it("preserves a public path prefix ahead of serve.path", () => {
    const { handler } = makeCallHarness({}, { config: { streamPath: "/custom/stream/realtime" } });
    handler.setPublicUrl("https://public.example:8443/api/voice/webhook");
    const payload = handler.buildTwiMLPayload(
      makeRequest("/voice/webhook", "127.0.0.1:3334"),
      new URLSearchParams(),
      "CA-prefix",
    );

    expect(handler.getStreamPathPattern()).toBe("/api/custom/stream/realtime");
    expect(payload.body).toMatch(
      /wss:\/\/public\.example:8443\/api\/custom\/stream\/realtime\/[0-9a-f-]{36}/,
    );
  });

  it("forwards caller-first outbound audio while the provider streams continuous silence", async () => {
    const call = makeCallRecord("CA-continuous", {
      direction: "outbound",
      metadata: { mode: "conversation" },
    });
    const sendAudio = vi.fn();
    const { start } = makeCallHarness(
      { sendAudio, outputAudioMode: "continuous", outputAudioTargetMs: 250 },
      {
        call,
        deps: {
          capabilities: {
            ...PROVIDER_BARGE_IN_CAPABILITIES,
            supportsPromptedSpeech: false,
            initialGreetingUnavailableReason: "Caller-first audio required.",
          },
        },
      },
    );
    const { ws, callbacks } = await start();
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(1600, 0xff));
    const mic = Buffer.alloc(160, 0x89);
    sendMedia(ws, mic);
    await waitFor(() => expect(sendAudio).toHaveBeenCalledWith(mic));
  });

  it.each(["inbound greeting", "outbound greeting", "forced consult"] as const)(
    "rejects %s before consuming the opening or creating a bridge",
    async (mode) => {
      const initialMessage = "The scheduled opening.";
      const reason = "Choose a model with a prompted greeting.";
      const call = makeCallRecord("CA-screened", {
        direction: mode === "inbound greeting" ? "inbound" : "outbound",
        metadata: { initialMessage },
      });
      const { handler, createBridge } = makeCallHarness(
        {},
        {
          call,
          config: { consultPolicy: mode === "forced consult" ? "always" : "auto" },
          deps: {
            capabilities: {
              ...PROVIDER_BARGE_IN_CAPABILITIES,
              supportsPromptedSpeech: false,
              initialGreetingUnavailableReason: reason,
            },
          },
        },
      );
      const ws = await connectWs((await startRealtimeServer(handler, call.providerCallId)).url);
      const closed = once(ws, "close");
      sendCarrierStart(ws, "MZ-screened", "CA-screened");
      const [code, closeReason] = await closed;
      expect(code).toBe(1008);
      expect(String(closeReason)).toContain(
        mode === "forced consult" ? "consultPolicy always" : reason,
      );
      expect(createBridge).not.toHaveBeenCalled();
      expect(call.metadata?.initialMessage).toBe(initialMessage);
    },
  );

  it("persists only the corrected words from replacement transcript snapshots", async () => {
    const { start, processEvent } = makeCallHarness();
    const { callbacks } = await start();
    callbacks.onTranscript?.("user", "Tuesday", false, { textMode: "snapshot" });
    callbacks.onTranscript?.("user", "Friday", false, { textMode: "snapshot" });
    callbacks.onTranscript?.("user", "Friday", true, { textMode: "snapshot" });
    await waitFor(() =>
      expect(processEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "call.speech", transcript: "Friday" }),
      ),
    );
  });

  it("normalizes Twilio outbound realtime directions", async () => {
    const triggerGreeting = vi.fn();
    const call = makeCallRecord("CA-outbound", { direction: "outbound" });
    call.metadata = { brief: { language: "cs" } };
    const { callbacks, handler, processEvent, createBridge } = makeCallHarness(
      { triggerGreeting },
      { call },
    );
    const server = await startRealtimeServer(
      handler,
      "CA-outbound",
      new URLSearchParams({
        Direction: "outbound-dial",
        From: "+15550001234",
        To: "+15550009999",
      }),
    );
    const ws = await connectWs(server.url);
    sendCarrierStart(ws, "MZ-outbound", "CA-outbound");
    await waitFor(() => expect(createBridge.mock.calls[0]?.[0].language).toBe("cs"));
    expect(createBridge.mock.calls[0]?.[0].audioFormat).toEqual({
      encoding: "g711_ulaw",
      sampleRateHz: 8000,
      channels: 1,
    });
    callbacks[0]?.onReady?.();
    expect(triggerGreeting).not.toHaveBeenCalled();
    expect(processEvent.mock.calls[0]?.[0]).toMatchObject({
      type: "call.initiated",
      direction: "outbound",
      from: "+15550001234",
      to: "+15550009999",
    });
  });

  it.each([true, false])(
    "admits Telnyx stream only when its call matches the token: %s",
    async (matches) => {
      const call = makeCallRecord("v3:call-1", {
        provider: "telnyx",
        state: "answered",
        ...(matches ? { agentId: "support", metadata: { initialMessage: "hello" } } : {}),
      });
      const resolveInstructions = vi.fn((record: CallRecord) => `instructions:${record.agentId}`);
      const triggerGreeting = vi.fn();
      const sendAudio = vi.fn();
      const { handler, callbacks, processEvent, createBridge } = makeCallHarness(
        { triggerGreeting, sendAudio },
        {
          call,
          deps: { manager: { getCallForStream: async () => call }, resolveInstructions },
        },
      );
      handler.setPublicUrl("https://public.example/voice/webhook");
      const session = handler.issueStreamSession({
        providerName: "telnyx",
        callId: "call-1",
        direction: "inbound",
        ...(matches ? { from: "+15550001234", to: "+15550009999" } : {}),
      });
      const server = await startStreamSessionServer(handler, session.streamUrl);

      const ws = await connectWs(server.url);
      ws.send(
        JSON.stringify({
          event: "start",
          stream_id: "stream-1",
          start: { call_control_id: matches ? "v3:call-1" : "v3:other" },
        }),
      );
      if (!matches) {
        expect((await waitForClose(ws)).code).toBe(1008);
        expect(createBridge).not.toHaveBeenCalled();
        expect(processEvent).not.toHaveBeenCalled();
        return;
      }
      await waitFor(() => expect(createBridge).toHaveBeenCalled());

      expect(processEvent.mock.calls).toEqual([
        [expect.objectContaining({ type: "call.answered", callId: "call-1" })],
      ]);
      expect(createBridge.mock.calls[0]?.[0]).toMatchObject({
        instructions: "instructions:support",
        agentId: "support",
      });
      sendMedia(ws, Buffer.alloc(160, 0x00));
      sendMedia(ws, Buffer.alloc(160, 0x00));
      await waitForCalls(sendAudio, 2);
      callbacks[0]?.onReady?.();
      expect(triggerGreeting).toHaveBeenCalledTimes(1);
      expect(triggerGreeting.mock.calls[0]?.[0]).toContain("hello");
      resetContinuity(callbacks[0]);
      callbacks[0]?.onReady?.();
      expect(triggerGreeting).toHaveBeenCalledTimes(1);
    },
  );

  it("cleans up realtime streams immediately and finalizes after disconnect grace", async () => {
    let callbacks: RealtimeBridgeRequest | undefined;
    const processEvent = vi.fn<CallManager["processEvent"]>(async () => ({ kind: "processed" }));
    const endCall = vi.fn(async () => ({ success: true }));
    const close = vi.fn(() => {
      callbacks?.onTranscript?.("user", "last words", true);
      callbacks?.onClose?.("completed");
      throw new Error("provider close failed");
    });
    let finalization: ReturnType<CallManager["processEvent"]> | undefined;
    onTestFinished(async () => {
      await finalization;
    });
    const streamDisconnectLifecycle = new StreamDisconnectGrace(({ providerCallId }) => {
      finalization = processEvent({
        id: "disconnect-grace-expired",
        type: "call.ended",
        callId: "call-1",
        providerCallId,
        timestamp: Date.now(),
        reason: "completed",
      });
      void finalization.catch(() => {});
    });
    const disconnected = createDeferred<void>();
    const originalDisconnect = streamDisconnectLifecycle.disconnect.bind(streamDisconnectLifecycle);
    const disconnect = vi
      .spyOn(streamDisconnectLifecycle, "disconnect")
      .mockImplementation((providerCallId, streamId) => {
        originalDisconnect(providerCallId, streamId);
        disconnected.resolve();
      });
    const { start } = makeCallHarness(
      (request) => {
        callbacks = request;
        return makeBridge({ close });
      },
      {
        call: makeCallRecord("CA-complete"),
        deps: { manager: { processEvent, endCall }, streamDisconnectLifecycle },
      },
    );
    const { ws } = await start("MZ-complete");

    vi.useFakeTimers();
    ws.send(JSON.stringify({ event: "stop" }));

    await disconnected.promise;
    expect(close).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledExactlyOnceWith("CA-complete", "MZ-complete");
    expect(endCall).not.toHaveBeenCalled();
    expect(transcripts(processEvent)).toEqual(["last words"]);
    expect(callEvents(processEvent, "call.ended")).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(processEvent.mock.calls.some(([event]) => event.type === "call.ended")).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    const endedEvents = callEvents(processEvent, "call.ended");
    expect(endedEvents).toEqual([
      expect.objectContaining({
        callId: "call-1",
        providerCallId: "CA-complete",
        reason: "completed",
      }),
    ]);

    vi.useRealTimers();
    const wsClosed = waitForClose(ws);
    ws.close();
    await wsClosed;
    expect(close).toHaveBeenCalledTimes(1);
    expect(callEvents(processEvent, "call.ended")).toHaveLength(1);
    expect(endCall).not.toHaveBeenCalled();
  });

  it("starts fresh transcript and Talk state after provider continuity resets", async () => {
    const { callbacks, call, outboundMessages, processEvent } = await bargeInHarness({
      providerCallId: "CA-continuity-reset",
      bridge: { announcesResponseStart: false },
    });
    callbacks.onTranscript?.("user", "Old caller ", false);
    callbacks.onTranscript?.("assistant", "Old assistant ", false);
    callbacks.onAudio?.(Buffer.alloc(320, 0xff));
    const oldTurnId = recentTalkEvents(call).findLast(
      (event) => event.type === "turn.started",
    )?.turnId;
    expect(oldTurnId).toBeTruthy();

    resetContinuity(callbacks);
    resetContinuity(callbacks);

    await expectFrame(outboundMessages, "clear");
    expect(requireCancelledTurn(call).turnId).toBe(oldTurnId);
    const resetEvents = recentTalkEvents(call);
    expect(resetEvents.filter((event) => event.type === "turn.cancelled")).toHaveLength(1);
    expect(resetEvents.findIndex((event) => event.type === "output.audio.done")).toBeLessThan(
      resetEvents.findIndex((event) => event.type === "turn.cancelled"),
    );

    callbacks.onTranscript?.("user", "Fresh caller", true);
    callbacks.onTranscript?.("assistant", "Fresh assistant", true);

    expect(transcripts(processEvent)).toEqual(["Fresh caller"]);
    expect(transcripts(processEvent, "call.assistant-speech")).toEqual(["Fresh assistant"]);
    const startedTurns = talkEvents(call, "turn.started");
    expect(startedTurns).toHaveLength(2);
    expect(startedTurns[1]?.turnId).not.toBe(oldTurnId);

    callbacks.onAudio(Buffer.alloc(320, 0x80));
    callbacks.onResponseDone?.({ status: "completed" });
    expect(talkEvents(call, "turn.ended").at(-1)?.turnId).toBe(startedTurns[1]?.turnId);
  });

  it("passes the disabled input-interruption policy without cancelling speech-start", async () => {
    const { callbacks, call, createBridge, outboundMessages } = await bargeInHarness({
      providerCallId: "CA-disabled-barge-in",
      handlesProviderBargeIn: true,
      interruptResponseOnInputAudio: false,
    });
    expect(createBridge.mock.calls[0]?.[0].interruptResponseOnInputAudio).toBe(false);

    callbacks?.onAudio?.(Buffer.from([1, 2, 3]));
    await expectFrame(outboundMessages, "media");

    callbacks?.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });

    await Promise.resolve();
    expect(outboundMessages.some((message) => message.event === "clear")).toBe(false);
    expect(recentTalkEvents(call).some((event) => event.type === "turn.cancelled")).toBe(false);
  });

  it("supplies item-relative telephony playout state to the provider bridge", async () => {
    const { callbacks, outboundMessages, ws } = await bargeInHarness({
      providerCallId: "CA-playback-state",
      handlesProviderBargeIn: true,
    });
    expect(callbacks.getPlaybackState).toBeTypeOf("function");
    expect(callbacks.getPlaybackState?.()).toEqual([]);

    callbacks?.onAudio?.(Buffer.alloc(8 * 160, 0xff), { itemId: "item-1" });
    await expectFrame(outboundMessages, "media");
    const drainedPlayback = callbacks.getPlaybackState?.();
    expect(drainedPlayback).toHaveLength(1);
    expect(drainedPlayback?.[0]?.itemId).toBe("item-1");
    expect(drainedPlayback?.[0]?.audioEndMs ?? 160).toBeLessThan(40);

    let markAcknowledged = false;
    callbacks?.onMark?.("mark-1", () => {
      markAcknowledged = true;
    });
    await expectFrame(outboundMessages, "mark");

    ws.send(JSON.stringify({ event: "mark", mark: { name: "mark-1" } }));
    await waitFor(() => expect(markAcknowledged).toBe(true));
    expect(callbacks.getPlaybackState?.()).toEqual([]);

    callbacks?.onClearAudio("barge-in");
    await expectFrame(outboundMessages, "clear");
    expect(callbacks.getPlaybackState?.()).toEqual([]);
  });

  it("discards provider mark acknowledgements after barge-in", async () => {
    const { callbacks, call, outboundMessages, ws } = await bargeInHarness({
      providerCallId: "CA-mark-clear",
      handlesProviderBargeIn: true,
    });
    callbacks?.onAudio?.(Buffer.alloc(8 * 160, 0xff), { itemId: "item-1" });
    await expectFrame(outboundMessages, "media");

    let markAcknowledged = false;
    callbacks?.onMark?.("mark-1", () => {
      markAcknowledged = true;
    });

    expect(recentTalkEvents(call).some((event) => event.type === "turn.cancelled")).toBe(false);
    callbacks?.onClearAudio("barge-in");
    expect(
      recentTalkEvents(call).findLast((event) => event.type === "output.audio.done")?.turnId,
    ).toBe(requireCancelledTurn(call).turnId);
    await expectFrame(outboundMessages, "clear");

    ws.send(JSON.stringify({ event: "mark", mark: { name: "mark-1" } }));
    await delay(60);
    expect(markAcknowledged).toBe(false);
  });

  it.each(["local", "provider"])(
    "ignores playback echo while preserving %s barge-in",
    async (source) => {
      const { callbacks, processEvent, outboundMessages, sendAudio, ws } = await bargeInHarness({
        providerCallId: "CA-echo-transcript",
        handlesProviderBargeIn: source === "provider",
      });
      vi.useFakeTimers({ toFake: ["Date"] });
      const startedAt = Date.now();
      const words = "Hello, how can I help you today?";
      callbacks.onTranscript?.("assistant", words, true);
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      await expectFrame(outboundMessages, "media");
      sendMedia(ws, Buffer.alloc(160, 0xfe));
      await waitForCalls(sendAudio);
      callbacks.onTranscript?.("user", words, false);
      callbacks.onTranscript?.("user", words, true);
      expect(transcripts(processEvent)).toEqual([]);

      callbacks.onEvent?.({ direction: "server", type: "response.done" });
      vi.setSystemTime(startedAt + 100);
      callbacks.onTranscript?.("user", words, true);
      expect(transcripts(processEvent)).toEqual([]);
      vi.setSystemTime(startedAt + 421);
      callbacks.onTranscript?.("user", "A real question after playback", true);
      expect(transcripts(processEvent)).toEqual(["A real question after playback"]);

      callbacks.onAudio(Buffer.alloc(160, 0x80));
      if (source === "provider") {
        callbacks.onClearAudio("barge-in");
      } else {
        sendMedia(ws, Buffer.alloc(160, 0x00));
        sendMedia(ws, Buffer.alloc(160, 0x00));
        await waitForCalls(sendAudio, 3);
      }
      callbacks.onTranscript?.("user", "Please stop", true);
      expect(transcripts(processEvent)).toEqual(["A real question after playback", "Please stop"]);
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      callbacks.onTranscript?.("user", words, true);
      expect(transcripts(processEvent)).toEqual(["A real question after playback", "Please stop"]);
    },
  );

  it.each(["local", "provider"])(
    "plays the entire opening greeting before allowing %s barge-in on later turns",
    async (source) => {
      const { callbacks, call, outboundMessages, handleBargeIn, sendAudio, ws } =
        await bargeInHarness({
          providerCallId: "CA-opening-greeting",
          initialGreeting: "Hello, how can I help?",
          handlesProviderBargeIn: source === "provider",
        });
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      const syncCarrier = async () => {
        const pong = once(ws, "pong");
        ws.ping();
        await pong;
      };
      const interrupt = async () => {
        for (let i = 0; i < 4; i++) {
          sendMedia(ws, Buffer.alloc(160, 0x00));
        }
        await syncCarrier();
        if (source === "provider") {
          callbacks.onClearAudio("barge-in");
          await syncCarrier();
        }
      };
      const greeting = Buffer.alloc(160 * 20, 0x80);
      callbacks.onAudio(greeting);
      await interrupt();
      expect(outboundMessages.filter((frame) => frame.event === "clear")).toEqual([]);
      expect(handleBargeIn).not.toHaveBeenCalled();
      expect(sendAudio).not.toHaveBeenCalled();
      expect(talkEvents(call, "turn.cancelled")).toEqual([]);

      await vi.advanceTimersByTimeAsync(401);
      await interrupt();
      expect(outboundMessages.filter((frame) => frame.event === "clear")).toEqual([]);
      callbacks.onAudio(greeting);
      callbacks.onResponseDone?.({ status: "completed" });
      await vi.advanceTimersByTimeAsync(250);
      await interrupt();
      expect(outboundMessages.filter((frame) => frame.event === "clear")).toEqual([]);
      await vi.advanceTimersByTimeAsync(151);
      await syncCarrier();
      const media = outboundMessages.filter((frame) => frame.event === "media");
      expect(media).toHaveLength(40);
      expect(media.map((frame) => (frame.media as { payload: string }).payload)).toEqual(
        Array.from({ length: 40 }, () => Buffer.alloc(160, 0x80).toString("base64")),
      );
      callbacks.onAudio(Buffer.alloc(160 * 20, 0x80));
      await interrupt();
      expect(outboundMessages.filter((frame) => frame.event === "clear")).toHaveLength(1);
      expect(handleBargeIn).toHaveBeenCalledTimes(source === "local" ? 1 : 0);
      expect(talkEvents(call, "turn.cancelled")).toHaveLength(1);
    },
  );

  it.each([false, true])(
    "ends an opening without response receipts once played-out audio goes quiet (continuous audio=%s)",
    async (continuous) => {
      const { callbacks, sendAudio, triggerGreeting, ws } = await bargeInHarness({
        providerCallId: `CA-quiet-opening-${continuous}`,
        initialGreeting: "Hello, how can I help?",
        handlesProviderBargeIn: true,
        handlesAgentConsult: continuous,
        bridge: continuous ? { outputAudioMode: "continuous" } : {},
      });
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      callbacks.onReady?.();
      expect(triggerGreeting).toHaveBeenCalledOnce();
      const callerSpeaks = async () => {
        sendMedia(ws, Buffer.alloc(160, 0x00));
        await syncOpeningCarrier(ws);
      };
      // GPT-Live streams its opening, then continuous silence, and never sends response.done.
      callbacks.onAudio(Buffer.alloc(160 * 50, 0x80));
      for (let elapsedMs = 0; elapsedMs < 3_000; elapsedMs += 100) {
        callbacks.onAudio(Buffer.alloc(800, 0xff));
        await vi.advanceTimersByTimeAsync(100);
        if (elapsedMs === 500) {
          await callerSpeaks();
          expect(sendAudio).not.toHaveBeenCalled();
        }
      }
      await callerSpeaks();
      if (continuous) {
        expect(sendAudio).toHaveBeenCalledOnce();
      } else {
        expect(sendAudio).not.toHaveBeenCalled();
      }
    },
  );

  it.each([
    { name: "replays caller audio from the quiet wait", resumes: false },
    { name: "drops caller audio held in a pause the opening resumes after", resumes: true },
  ])("$name once a continuous opening ends", async ({ resumes }) => {
    const { callbacks, sendAudio, ws } = await bargeInHarness({
      providerCallId: `CA-held-caller-audio-${resumes}`,
      initialGreeting: "Hello, how can I help?",
      handlesProviderBargeIn: true,
      bridge: { outputAudioMode: "continuous" },
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    const callerSays = async (audio: Buffer) => {
      sendMedia(ws, audio);
      await syncOpeningCarrier(ws);
    };
    const inPause = Buffer.alloc(160, 0x01);
    const afterOpening = Buffer.alloc(160, 0x02);
    // Half a second of opening speech plays out first; silence frames follow it.
    callbacks.onAudio(Buffer.alloc(160 * 25, 0x80));
    for (let elapsedMs = 0; elapsedMs < 4_000; elapsedMs += 100) {
      callbacks.onAudio(Buffer.alloc(800, 0xff));
      await vi.advanceTimersByTimeAsync(100);
      if (elapsedMs === 900) {
        await callerSays(inPause);
        if (resumes) {
          callbacks.onAudio(Buffer.alloc(160 * 25, 0x80));
        }
      }
    }
    // The caller may have finished answering. No new media frame should be needed.
    expect(sendAudio.mock.calls).toEqual(resumes ? [] : [[inPause]]);
    await callerSays(afterOpening);
    expect(sendAudio.mock.calls.map(([audio]) => audio)).toEqual(
      resumes ? [afterOpening] : [inPause, afterOpening],
    );
    expect(log.mock.calls.flat().join("\n")).toContain(
      resumes
        ? "realtime dropped held caller audio (opening resumed)"
        : "realtime replaying caller audio held during the opening",
    );
  });

  it("keeps only the last 1.5 seconds of caller audio even across a single oversized frame", async () => {
    const { callbacks, sendAudio, ws } = await bargeInHarness({
      providerCallId: "CA-bounded-opening",
      initialGreeting: "Hello, how can I help?",
      handlesProviderBargeIn: true,
      bridge: { outputAudioMode: "continuous" },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onAudio(Buffer.alloc(160, 0x80));
    await vi.advanceTimersByTimeAsync(100);
    const answer = Buffer.alloc(11_840, 0x02);
    const end = Buffer.alloc(160, 0x03);
    sendMedia(ws, Buffer.concat([Buffer.alloc(480, 0x01), answer]));
    sendMedia(ws, end);
    await syncOpeningCarrier(ws);
    expect(sendAudio).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sendAudio.mock.calls.map(([audio]) => audio)).toEqual([answer, end]);
  });

  it.each(["continuity", "host", "stop", "disconnect"])(
    "discards the held answer and cancels the opening timer on %s",
    async (reset) => {
      const { call, handler, callbacks, sendAudio, ws } = await bargeInHarness({
        providerCallId: `CA-reset-opening-${reset}`,
        initialGreeting: "Hello, how can I help?",
        handlesProviderBargeIn: true,
        bridge: { outputAudioMode: "continuous" },
      });
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      onTestFinished(() => log.mockRestore());
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      callbacks.onAudio(Buffer.alloc(160 * 5, 0x80));
      await vi.advanceTimersByTimeAsync(100);
      sendMedia(ws, Buffer.alloc(160, 0x01));
      await syncOpeningCarrier(ws);
      expect(sendAudio).not.toHaveBeenCalled();
      if (reset === "continuity") {
        resetContinuity(callbacks);
      } else if (reset === "host") {
        const voicemail = expectDefined(
          handler.playVoicemail(call.callId, "Leave a message."),
          "host speech",
        );
        callbacks.onAudio(Buffer.alloc(160, 0x80));
        await vi.advanceTimersByTimeAsync(1_600);
        await voicemail;
      } else if (reset === "stop") {
        ws.send(JSON.stringify({ event: "stop" }));
        await syncOpeningCarrier(ws);
      } else {
        const closed = waitForClose(ws);
        ws.close();
        await closed;
      }
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sendAudio).not.toHaveBeenCalled();
      expect(log.mock.calls.flat().join("\n")).not.toContain("realtime opening greeting finished");
      if (reset === "host" || reset === "continuity") {
        const fresh = Buffer.alloc(160, 0x02);
        sendMedia(ws, fresh);
        await syncOpeningCarrier(ws);
        expect(sendAudio.mock.calls).toEqual([[fresh]]);
      }
    },
  );

  it("protects an answer until replay even when the idle timeout is shorter than the pause", async () => {
    const { callbacks, sendAudio, triggerGreeting, ws } = await bargeInHarness({
      providerCallId: "CA-idle-during-opening",
      initialGreeting: "Hello, how can I help?",
      bridge: { outputAudioMode: "continuous" },
      handlesProviderBargeIn: true,
      idleHangupMs: 1_000,
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(160, 0x80));
    const answer = Buffer.alloc(160, 0x02);
    await vi.advanceTimersByTimeAsync(500);
    sendMedia(ws, answer);
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(999);
    expect(sendAudio).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(triggerGreeting).toHaveBeenCalledOnce();
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(sendAudio.mock.calls).toEqual([[answer]]);
  });

  it.each([
    { direction: "inbound", paced: true, endsAfter: 1_400 },
    { direction: "outbound", paced: true, endsAfter: 1_400 },
    { direction: "inbound", paced: false, endsAfter: 1_000 },
  ] as const)(
    "starts $direction idle after a late opening answer (paced=$paced)",
    async ({ direction, paced, endsAfter }) => {
      const { callbacks, sendAudio, triggerGreeting, endCall, ws } = await bargeInHarness({
        providerCallId: "CA-late-answer",
        direction,
        handlesAgentConsult: direction === "inbound",
        initialGreeting: "Hello, how can I help?",
        bridge: { outputAudioMode: "continuous", pacesInputAudio: paced },
        handlesProviderBargeIn: true,
        idleHangupMs: 1_000,
      });
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      callbacks.onReady?.();
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      // The caller answers 1.1 seconds into the quiet window and then stops.
      const frames = Array.from({ length: 75 }, (_, i) => Buffer.alloc(160, i < 55 ? 0xff : 0x02));
      for (const frame of frames) {
        sendMedia(ws, frame);
        await syncOpeningCarrier(ws);
        await vi.advanceTimersByTimeAsync(20);
      }
      expect(sendAudio.mock.calls.map(([audio]) => audio)).toEqual(
        paced ? frames.slice(55) : frames,
      );
      await vi.advanceTimersByTimeAsync(endsAfter - 1);
      expect(triggerGreeting).toHaveBeenCalledOnce();
      expect(endCall).not.toHaveBeenCalled();
      expect(ws.readyState).toBe(WebSocket.OPEN);
      await vi.advanceTimersByTimeAsync(1);
      if (direction === "inbound") {
        expect(triggerGreeting).toHaveBeenCalledTimes(2);
        expect(endCall).not.toHaveBeenCalled();
      } else {
        expect(endCall).toHaveBeenCalledWith("call-1", { reason: "timeout" });
      }
    },
  );

  it("counts speech queued behind replay without extending idle for silence", async () => {
    const { callbacks, triggerGreeting, ws } = await bargeInHarness({
      providerCallId: "CA-continuing-answer",
      initialGreeting: "Hello, how can I help?",
      bridge: { outputAudioMode: "continuous", pacesInputAudio: true },
      handlesProviderBargeIn: true,
      idleHangupMs: 1_000,
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(160, 0x80));
    sendMedia(ws, Buffer.alloc(12_000, 0x02));
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(1_500);

    // One more second of speech behind the replay, then only carrier silence.
    for (let elapsed = 20; elapsed <= 3_480; elapsed += 20) {
      await vi.advanceTimersByTimeAsync(20);
      sendMedia(ws, Buffer.alloc(160, elapsed <= 1_000 ? 0x02 : 0xff));
      await syncOpeningCarrier(ws);
    }
    await vi.advanceTimersByTimeAsync(19);
    expect(triggerGreeting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(triggerGreeting).toHaveBeenCalledTimes(2);
  });

  it.each([
    { name: "silence", speech: [0, 0], level: 0x02, paced: true, sent: 0 },
    { name: "a short answer", speech: [30, 40], level: 0x02, paced: true, sent: 10 },
    { name: "a soft answer", speech: [30, 40], level: 0x50, paced: true, sent: 10 },
    { name: "a short answer", speech: [30, 40], level: 0x02, paced: false, sent: 75 },
  ])(
    "replays $sent of 75 held frames for $name (paced=$paced)",
    async ({ speech, level, paced, sent }) => {
      const { callbacks, sendAudio, ws } = await bargeInHarness({
        providerCallId: "CA-trimmed-answer",
        initialGreeting: "Hello, how can I help?",
        bridge: { outputAudioMode: "continuous", pacesInputAudio: paced },
        handlesProviderBargeIn: true,
      });
      vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
      callbacks.onReady?.();
      callbacks.onAudio(Buffer.alloc(160, 0x80));
      for (let i = 0; i < 75; i += 1) {
        sendMedia(ws, Buffer.alloc(160, i >= speech[0]! && i < speech[1]! ? level : 0xff));
      }
      await syncOpeningCarrier(ws);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sendAudio).toHaveBeenCalledTimes(sent);
    },
  );

  it("waits for speech at the end of a carrier burst behind the replay", async () => {
    const { callbacks, triggerGreeting, ws } = await bargeInHarness({
      providerCallId: "CA-burst-answer",
      initialGreeting: "Hello, how can I help?",
      bridge: { outputAudioMode: "continuous", pacesInputAudio: true },
      handlesProviderBargeIn: true,
      idleHangupMs: 1_000,
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(160, 0x80));
    sendMedia(ws, Buffer.alloc(12_000, 0x02));
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(1_500);

    // 1.2 seconds arrive at once; the model hears the last words 2.7 seconds later.
    for (let i = 0; i < 60; i += 1) {
      sendMedia(ws, Buffer.alloc(160, i < 55 ? 0xff : 0x02));
    }
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(3_699);
    expect(triggerGreeting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(triggerGreeting).toHaveBeenCalledTimes(2);
  });

  it("keeps the idle deadline when a continuity reset discards paced silence", async () => {
    const { callbacks, triggerGreeting, ws } = await bargeInHarness({
      providerCallId: "CA-silent-replay",
      initialGreeting: "Hello, how can I help?",
      bridge: { outputAudioMode: "continuous", pacesInputAudio: true },
      handlesProviderBargeIn: true,
      idleHangupMs: 1_000,
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(160, 0x80));
    sendMedia(ws, Buffer.alloc(12_000, 0xff));
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(2_400);
    resetContinuity(callbacks);
    await vi.advanceTimersByTimeAsync(99);
    expect(triggerGreeting).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect(triggerGreeting).toHaveBeenCalledTimes(2);
  });

  it("keeps the opening protected across silence with speech still in the playback queue", async () => {
    const { callbacks, sendAudio, ws } = await bargeInHarness({
      providerCallId: "CA-queued-opening",
      initialGreeting: "Hello, how can I help?",
      bridge: { outputAudioMode: "continuous" },
      handlesProviderBargeIn: true,
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(160 * 260, 0xff));
    callbacks.onAudio(Buffer.alloc(160, 0x80));
    sendMedia(ws, Buffer.alloc(160, 0x01));
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(5_300);
    expect(sendAudio).not.toHaveBeenCalled();
    const answer = Buffer.alloc(160, 0x02);
    sendMedia(ws, answer);
    await syncOpeningCarrier(ws);
    expect(sendAudio).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_500);
    expect(sendAudio.mock.calls).toEqual([[answer]]);
  });

  it("releases a continuous opening that never becomes audible", async () => {
    const { callbacks, sendAudio, ws } = await bargeInHarness({
      providerCallId: "CA-silent-opening",
      initialGreeting: "Hello, how can I help?",
      handlesProviderBargeIn: true,
      bridge: { outputAudioMode: "continuous" },
    });
    vi.useFakeTimers({ toFake: ["Date", "performance", "setTimeout", "clearTimeout"] });
    callbacks.onReady?.();
    callbacks.onAudio(Buffer.alloc(160 * 260, 0xff));
    await vi.advanceTimersByTimeAsync(4_900);
    const answer = Buffer.alloc(160, 0x00);
    sendMedia(ws, answer);
    await syncOpeningCarrier(ws);
    await vi.advanceTimersByTimeAsync(99);
    expect(sendAudio).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(sendAudio.mock.calls).toEqual([[answer]]);
  });

  it("keeps the caller's turn after a bridge overrides provider barge-in", async () => {
    const { callbacks, call, handleBargeIn, outboundMessages, sendAudio, ws } =
      await bargeInHarness({
        bridge: { handlesInputAudioBargeIn: false, announcesResponseStart: false },
        handlesProviderBargeIn: true,
        providerCallId: "CA-bridge-local-barge-in",
      });
    callbacks?.onAudio?.(Buffer.from([1, 2, 3]));
    for (let i = 0; i < 4; i += 1) {
      sendMedia(ws, Buffer.alloc(160, 0x00));
    }

    await waitFor(() => {
      expect(sendAudio).toHaveBeenCalledTimes(4);
      expect(requireCancelledTurn(call).turnId).toMatch(/^turn-\d+$/);
      expect(outboundMessages.some((message) => message.event === "clear")).toBe(true);
    });
    expect(handleBargeIn).toHaveBeenCalledWith({ audioPlaybackActive: true });
    const turnId = expectDefined(talkEvents(call, "input.audio.delta").at(-1)?.turnId, "caller");
    callbacks.onAudio(Buffer.from([4, 5]));
    callbacks.onResponseDone?.({ status: "cancelled" });
    expect(talkEvents(call, "turn.cancelled")).toHaveLength(1);
    callbacks.onAudio(Buffer.from([6, 7]));
    callbacks.onResponseDone?.({ status: "completed" });
    expect(talkEvents(call, "turn.ended").at(-1)?.turnId).toBe(turnId);
  });

  it.each(["provider", "local"] as const)(
    "clears remote playback after response.done with %s barge-in",
    async (source) => {
      const { callbacks, call, handleBargeIn, outboundMessages, ws } = await bargeInHarness({
        providerCallId: source === "provider" ? "CA-late-barge-in" : "CA-late-local-barge-in",
        handlesProviderBargeIn: source === "provider",
      });
      callbacks.onAudio(source === "provider" ? Buffer.alloc(320, 0xff) : Buffer.from([1, 2, 3]));
      await expectFrame(outboundMessages, "media");
      callbacks.onEvent?.({ direction: "server", type: "response.done" });
      const clearCount = outboundMessages.filter((message) => message.event === "clear").length;
      if (source === "provider") {
        callbacks.onClearAudio("barge-in");
      } else {
        for (let i = 0; i < 4; i += 1) {
          sendMedia(ws, Buffer.alloc(160, 0x00));
        }
      }
      await waitFor(() => {
        if (source === "local") {
          expect(handleBargeIn).not.toHaveBeenCalled();
        }
        expect(outboundMessages.filter((message) => message.event === "clear")).toHaveLength(
          clearCount + 1,
        );
      });
      expect(talkEvents(call, "turn.cancelled")).toHaveLength(0);
    },
  );

  async function startEndCallHarness(
    id: string,
    endCallResult: { success: boolean; error?: string } = { success: true },
  ) {
    const closeBridge = vi.fn();
    const submitToolResult = vi.fn();
    const endCall = vi.fn(async () => endCallResult);
    const { call, start } = makeCallHarness(
      { close: closeBridge, submitToolResult },
      { call: makeCallRecord(`CA-${id}`), deps: { manager: { endCall } } },
    );
    const { ws, callbacks } = await start();
    const outboundMessages: Array<Record<string, unknown>> = [];
    ws.on("message", (data) => outboundMessages.push(parseWebSocketMessage(data)));
    const terminalMarkName = async (): Promise<string> => {
      await expectFrame(outboundMessages, "mark");
      const mark = outboundMessages.find((message) => message.event === "mark")?.mark as
        | { name?: unknown }
        | undefined;
      expect(mark?.name).toEqual(expect.any(String));
      return String(mark?.name);
    };
    const acknowledgeMark = (name: string) =>
      ws.send(JSON.stringify({ event: "mark", mark: { name } }));
    return {
      acknowledgeMark,
      call,
      callbacks,
      closeBridge,
      endCall,
      outboundMessages,
      submitToolResult,
      terminalMarkName,
      ws,
    };
  }

  it("waits for the farewell to finish playing before ending the call", async () => {
    const h = await startEndCallHarness("end-current");
    h.callbacks.onAudio(Buffer.alloc(160, 0x7f));
    const closed = waitForClose(h.ws);
    callTool(h.callbacks, "provider-end-current", "openclaw_end_call");
    const markName = await h.terminalMarkName();
    expect(h.endCall).not.toHaveBeenCalled();

    const mediaBeforeFence = h.outboundMessages.filter((m) => m.event === "media").length;
    h.callbacks.onAudio(Buffer.alloc(160, 0x55));
    h.acknowledgeMark("unrelated-mark");
    await delay(20);
    expect(h.outboundMessages.filter((m) => m.event === "media")).toHaveLength(mediaBeforeFence);
    expect(h.endCall).not.toHaveBeenCalled();

    h.acknowledgeMark(markName);
    await waitFor(() => {
      expect(h.endCall).toHaveBeenCalledExactlyOnceWith("call-1");
      expect(h.closeBridge).toHaveBeenCalledOnce();
    });
    expect(await closed).toEqual({ code: 1000, reason: "Call ended" });
    expect(h.submitToolResult).not.toHaveBeenCalled();
    expect(talkEvents(h.call, "tool.result").length).toBeGreaterThan(0);
  });

  it("reports an actionable end-call failure while leaving the current call connected", async () => {
    const h = await startEndCallHarness("end-failed", {
      success: false,
      error: "carrier rejected hangup",
    });
    callTool(h.callbacks, "provider-end-failed", "openclaw_end_call");
    h.acknowledgeMark(await h.terminalMarkName());
    await expectToolResult(h.submitToolResult, "provider-end-failed", {
      error:
        "Could not end the current phone call: carrier rejected hangup. Tell the caller the call could not be ended and they can hang up or ask you to try again.",
    });
    expect(h.endCall).toHaveBeenCalledExactlyOnceWith("call-1");
    expect(h.closeBridge).not.toHaveBeenCalled();
    expect(h.ws.readyState).toBe(WebSocket.OPEN);
    expect(talkEvents(h.call, "tool.error").length).toBeGreaterThan(0);
  });

  it("keeps the current call connected when barge-in interrupts the playback drain", async () => {
    const h = await startEndCallHarness("end-interrupted");
    h.callbacks.onAudio(Buffer.alloc(160, 0x7f));
    callTool(h.callbacks, "provider-end-interrupted", "openclaw_end_call");
    await h.terminalMarkName();

    h.callbacks.onClearAudio("barge-in");

    await waitFor(() => {
      expect(h.submitToolResult).toHaveBeenCalledWith(
        "provider-end-interrupted",
        {
          message:
            "The farewell was interrupted before playback completed. Keep the phone call connected and continue with the caller's latest request.",
          status: "cancelled",
        },
        { suppressResponse: true },
      );
    });
    expect(h.endCall).not.toHaveBeenCalled();
    expect(h.closeBridge).not.toHaveBeenCalled();
    expect(h.ws.readyState).toBe(WebSocket.OPEN);

    const clearIndex = h.outboundMessages.findIndex((message) => message.event === "clear");
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    h.callbacks.onAudio(Buffer.alloc(160, 0x44));
    await waitFor(() => {
      expect(h.outboundMessages.slice(clearIndex + 1).some((m) => m.event === "media")).toBe(true);
    });
  });

  it("ends the call after the wait when the carrier never confirms the farewell", async () => {
    const h = await startEndCallHarness("end-unconfirmed");
    const closed = waitForClose(h.ws);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      callTool(h.callbacks, "provider-end-unconfirmed", "openclaw_end_call");
      await vi.advanceTimersByTimeAsync(1_900);
      expect(h.endCall).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => {
      expect(h.endCall).toHaveBeenCalledExactlyOnceWith("call-1");
      expect(h.closeBridge).toHaveBeenCalledOnce();
    });
    expect(await closed).toEqual({ code: 1000, reason: "Call ended" });
    expect(h.submitToolResult).not.toHaveBeenCalled();
  });

  it("keeps the call connected when the caller speaks before an unconfirmed farewell times out", async () => {
    const h = await startEndCallHarness("end-unconfirmed-speech");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      callTool(h.callbacks, "provider-end-unconfirmed-speech", "openclaw_end_call");
      await vi.advanceTimersByTimeAsync(500);
      h.callbacks.onEvent?.({ direction: "server", type: "input_audio_buffer.speech_started" });
      h.callbacks.onAudio(Buffer.alloc(160, 0x44));
      await vi.advanceTimersByTimeAsync(1_600);
    } finally {
      vi.useRealTimers();
    }
    await waitFor(() => {
      expect(h.submitToolResult).toHaveBeenCalledWith(
        "provider-end-unconfirmed-speech",
        {
          message:
            "The farewell was interrupted before playback completed. Keep the phone call connected and continue with the caller's latest request.",
          status: "cancelled",
        },
        { suppressResponse: true },
      );
    });
    await expectFrame(h.outboundMessages, "media");
    expect(h.endCall).not.toHaveBeenCalled();
    expect(h.closeBridge).not.toHaveBeenCalled();
    expect(h.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("submits continuing responses only for realtime agent consult calls", async () => {
    const consultResult = createDeferred<unknown>();
    const workingSubmission = createDeferred<void>();
    const finalSubmission = createDeferred<void>();
    let receivedPartialTranscript: string | undefined;
    const submitToolResult = vi
      .fn<RealtimeVoiceBridge["submitToolResult"]>()
      .mockReturnValueOnce(workingSubmission.promise)
      .mockReturnValueOnce(undefined)
      .mockReturnValueOnce(finalSubmission.promise)
      .mockReturnValueOnce(finalSubmission.promise)
      .mockReturnValueOnce(undefined)
      .mockRejectedValueOnce(new Error("working result rejected"));
    const { call, handler, start } = makeCallHarness({
      supportsToolResultContinuation: true,
      submitToolResult,
    });
    const consultHandler = vi.fn(
      (_args: unknown, _callId: string, context: { partialUserTranscript?: string }) => {
        receivedPartialTranscript = context.partialUserTranscript;
        return consultResult.promise;
      },
    );
    handler.registerToolHandler("openclaw_agent_consult", consultHandler);
    handler.registerToolHandler("custom_lookup", async () => ({ ok: true }));
    const { callbacks } = await start();

    vi.useFakeTimers();
    callbacks?.onTranscript?.("user", "Are the basement", false);
    requestConsult(callbacks, "consult-call", "Are the basement lights on?");
    requestConsult(callbacks, "consult-call", "Are the basement lights on?");
    expect(receivedPartialTranscript).toBeUndefined();
    await waitFor(() =>
      expect(submitToolResult).toHaveBeenCalledWith(
        "consult-call",
        expect.objectContaining({
          status: "working",
          tool: "openclaw_agent_consult",
          message: expect.any(String),
        }),
        { willContinue: true },
      ),
    );
    workingSubmission.resolve();
    await vi.advanceTimersByTimeAsync(350);
    await waitFor(() => expect(receivedPartialTranscript).toBe("Are the basement"));

    expect(
      submitToolResult.mock.calls.filter(
        ([, result]) =>
          result && typeof result === "object" && "status" in result && result.status === "working",
      ),
    ).toHaveLength(2);

    consultResult.resolve({ text: "The basement lights are on." });

    await expectToolResult(
      submitToolResult,
      "consult-call",
      { text: "The basement lights are on." },
      true,
    );
    expect(recentTalkEvents(call).some((event) => event.type === "tool.result")).toBe(false);
    finalSubmission.resolve();
    await waitFor(() =>
      expect(recentTalkEvents(call).some((event) => event.type === "tool.result")).toBe(true),
    );
    expect(consultHandler).toHaveBeenCalledTimes(1);

    submitToolResult.mockClear();
    callTool(callbacks, "custom-call", "custom_lookup");

    await expectToolResult(submitToolResult, "custom-call", { ok: true });
    expect(submitToolResult.mock.calls.filter(([id]) => id === "custom-call")).toEqual([
      ["custom-call", { ok: true }, undefined],
    ]);

    submitToolResult.mockClear();
    requestConsult(callbacks, "consult-rejected", "Do not run this twice");
    await waitFor(() =>
      expect(recentTalkEvents(call).some((event) => event.type === "tool.error")).toBe(true),
    );
    expect(consultHandler).toHaveBeenCalledTimes(1);
    expect(submitToolResult.mock.calls).toEqual([
      ["consult-rejected", expect.objectContaining({ status: "working" }), { willContinue: true }],
      ["consult-rejected", { error: "working result rejected" }, undefined],
    ]);
  });

  const cancellationResult = { status: "cancelled", message: "Cancelled the active OpenClaw run." };
  it.each([
    {
      label: "cancellation",
      error: AbortSignal.abort().reason,
      result: cancellationResult,
    },
    {
      label: "failure",
      error: new Error("Host run timed out"),
      result: { error: "Host run timed out" },
    },
    { label: "empty answer", result: { text: "", canceled: true } },
    {
      path: "general",
      synchronous: true,
      label: "synchronous failure",
      error: new Error("Operation aborted"),
      result: { error: "Operation aborted" },
    },
  ])(
    "projects $label without logging tool-result content while the phone stays open",
    async ({ path = "forced", synchronous = false, ...outcome }) => {
      const submitToolResult = vi.fn();
      const sendUserMessage = vi.fn();
      const closeBridge = vi.fn();
      const { call, handler, start } = makeCallHarness(
        {
          supportsToolResultContinuation: true,
          submitToolResult,
          sendUserMessage,
          close: closeBridge,
        },
        { config: { consultPolicy: path === "forced" ? "always" : "auto" } },
      );
      const pending = createDeferred<unknown>();
      const hostTool = vi.fn((_args: unknown, _callId: string, _context: ToolHandlerContext) => {
        if (synchronous && "error" in outcome) {
          throw outcome.error;
        }
        return pending.promise;
      });
      const name = path === "general" ? "custom_lookup" : "openclaw_agent_consult";
      handler.registerToolHandler(name, hostTool);
      const { ws, callbacks: provider } = await start();
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      try {
        vi.useFakeTimers();
        const question = "Check the deployment.";
        if (path === "forced") {
          provider.onTranscript?.("user", question, true);
          await vi.advanceTimersByTimeAsync(200);
          expect(hostTool).toHaveBeenCalledOnce();
        }
        const callIds = path === "general" ? ["a"] : ["a", "b"];
        for (const callId of callIds) {
          provider.onToolCall?.({ itemId: callId, callId, name, args: { question } });
        }
        await vi.advanceTimersByTimeAsync(0);
        expect(hostTool).toHaveBeenCalledOnce();
        expect(hostTool.mock.calls[0]?.[2].abortSignal?.aborted).toBe(
          path === "general" ? undefined : false,
        );

        if ("error" in outcome && !synchronous) {
          pending.reject(outcome.error);
        } else {
          pending.resolve(outcome.result);
        }
        await vi.advanceTimersByTimeAsync(0);

        const finals = submitToolResult.mock.calls.filter(
          (submission) => !submission[2]?.willContinue,
        );
        expect(finals).toEqual(callIds.map((callId) => [callId, outcome.result, undefined]));
        if ("error" in outcome.result) {
          expect([...log.mock.calls, ...warn.mock.calls].flat().join("\n")).not.toContain(
            outcome.result.error,
          );
          if (path === "general") {
            expect(warn).toHaveBeenCalledWith(
              expect.stringMatching(
                /^\[voice-call\] realtime tool call failed callId=call-1 tool=custom_lookup elapsedMs=\d+$/,
              ),
            );
          } else {
            expect(warn).toHaveBeenCalledWith(
              "[voice-call] realtime forced agent consult failed callId=call-1 providerCallId=CA-test",
            );
          }
        }
        const terminalEvents = recentTalkEvents(call).filter((event) =>
          ["tool.result", "tool.error"].includes(event.type),
        );
        expect(terminalEvents.map((event) => event.type)).toEqual(
          callIds.map(() => ("error" in outcome.result ? "tool.error" : "tool.result")),
        );
        expect(sendUserMessage).not.toHaveBeenCalled();
        expect(closeBridge).not.toHaveBeenCalled();
        expect(ws.readyState).toBe(WebSocket.OPEN);
        expect(hostTool.mock.calls[0]?.[2].abortSignal?.aborted).toBe(
          path === "general" ? undefined : false,
        );
      } finally {
        log.mockRestore();
        warn.mockRestore();
        pending.resolve(undefined);
        ws.terminate();
      }
    },
  );

  it("keeps a different native request separate from a forced consult and preserves its retry", async () => {
    const submitToolResult = vi.fn();
    const sendUserMessage = vi.fn();
    const { handler, start } = makeCallHarness(
      { submitToolResult, sendUserMessage },
      { config: { consultPolicy: "always" } },
    );
    const first = createDeferred<unknown>();
    const consult = vi
      .fn<Parameters<RealtimeCallHandler["registerToolHandler"]>[1]>()
      .mockImplementationOnce(() => first.promise)
      .mockResolvedValue({ text: "Dataset B answer." });
    handler.registerToolHandler("openclaw_agent_consult", consult);
    const { callbacks } = await start();
    const questionA = "Read the complete annual report for Dataset A.";
    const questionB = "Read the separate quarterly report for Dataset B.";
    vi.useFakeTimers();
    callbacks.onTranscript?.("user", questionA, true);
    await vi.advanceTimersByTimeAsync(200);
    expect(consult).toHaveBeenCalledOnce();

    callbacks.onTranscript?.("user", questionB, true);
    requestConsult(callbacks, "request-b", questionB);
    await vi.advanceTimersByTimeAsync(0);
    const busy = expect.objectContaining({ status: "busy", started: false, retryable: true });
    expect(submitToolResult.mock.calls).toEqual([["request-b", busy, undefined]]);
    expect(consult).toHaveBeenCalledOnce();

    first.resolve({ text: "Dataset A answer." });
    await vi.advanceTimersByTimeAsync(0);
    expect(sendUserMessage).toHaveBeenCalledWith(expect.stringContaining("Dataset A answer."));
    expect(submitToolResult.mock.calls).toEqual([["request-b", busy, undefined]]);
    requestConsult(callbacks, "retry-b", "message");
    await vi.advanceTimersByTimeAsync(0);
    expect(consult).toHaveBeenCalledTimes(2);
    expect(consult.mock.calls[1]?.[0]).toEqual(expect.objectContaining({ question: questionB }));
    expect(submitToolResult).toHaveBeenLastCalledWith(
      "retry-b",
      { text: "Dataset B answer." },
      undefined,
    );
    callbacks.onTranscript?.("user", "Check the independent Dataset C report.", true);
    await vi.advanceTimersByTimeAsync(200);
    expect(consult).toHaveBeenCalledTimes(3);
    requestConsult(callbacks, "late-a", questionA);
    await vi.advanceTimersByTimeAsync(0);
    expect(consult).toHaveBeenCalledTimes(3);
    expect(submitToolResult).toHaveBeenLastCalledWith(
      "late-a",
      expect.objectContaining({ status: "already_delivered" }),
      undefined,
    );
  });

  it("clears cancelled consult dedupe for a fresh provider session", async () => {
    let sessionHarness: RealtimeVoiceSessionHarness | undefined;
    realtimeVoiceHarnessTestHooks.onCreate = (harness) => {
      sessionHarness = harness;
    };
    const { submitToolResult, consult, callbacks } = await openConsult(async () => ({
      text: "fresh consult answer",
    }));

    const coordinator = expectDefined(
      sessionHarness,
      "voice-call realtime session harness",
    ).forcedConsults;
    const cancelled = expectDefined(
      coordinator.prepare("same question"),
      "cancelled forced consult",
    );
    coordinator.markStarted(cancelled);
    coordinator.markCancelled(cancelled);

    requestConsult(callbacks, "native-cancelled", "same question");
    await expectToolResult(submitToolResult, "native-cancelled", {
      status: "cancelled",
      message: "OpenClaw cancelled this consult before completion. Do not restart it.",
    });
    expect(consult).not.toHaveBeenCalled();

    resetContinuity(callbacks);
    resetContinuity(callbacks);
    expect(coordinator.handles()).toEqual([]);

    requestConsult(callbacks, "native-fresh", "same question");

    await waitFor(() => {
      expect(consult).toHaveBeenCalledTimes(1);
      expect(submitToolResult).toHaveBeenCalledWith(
        "native-fresh",
        { text: "fresh consult answer" },
        undefined,
      );
    });
  });

  it("keeps a replacement session's forced consult when the old result resolves late", async () => {
    const sessionHarnesses: RealtimeVoiceSessionHarness[] = [];
    realtimeVoiceHarnessTestHooks.onCreate = (harness) => {
      sessionHarnesses.push(harness);
    };
    const oldSendUserMessage = vi.fn();
    const replacementSendUserMessage = vi.fn();
    const oldSubmitToolResult = vi.fn();
    const oldCloseBridge = vi.fn();
    const bridges = [
      makeBridge({
        close: oldCloseBridge,
        sendUserMessage: oldSendUserMessage,
        submitToolResult: oldSubmitToolResult,
      }),
      makeBridge({ sendUserMessage: replacementSendUserMessage }),
    ];
    const { handler, callbacks, start } = makeCallHarness(
      (_request, index) => expectDefined(bridges[index], "replacement bridge"),
      { config: { consultPolicy: "always" } },
    );
    const oldResult = createDeferred<{ text: string }>();
    const replacementResult = createDeferred<{ text: string }>();
    const consult = vi
      .fn<
        (_args: unknown, _callId: string, context: ToolHandlerContext) => Promise<{ text: string }>
      >()
      .mockImplementationOnce(() => oldResult.promise)
      .mockImplementationOnce(() => replacementResult.promise);
    handler.registerToolHandler("openclaw_agent_consult", consult);
    const clearAudio = vi.spyOn(RealtimeAudioPacer.prototype, "clearAudio");

    try {
      const { ws: oldWs } = await start("MZ-forced-old", "CA-forced-old");
      callbacks[0]?.onTranscript?.("user", "Check the old deployment.", true);
      await waitForCalls(consult);
      const oldCoordinator = expectDefined(
        sessionHarnesses[0],
        "old voice-call realtime session harness",
      ).forcedConsults;
      const oldForcedHandle = expectDefined(
        oldCoordinator.handles().find((handle) => handle.question === "Check the old deployment."),
        "old forced consult handle",
      );
      const stalePendingHandle = expectDefined(
        oldCoordinator.prepare("Pending work from the old session."),
        "stale pending forced consult handle",
      );
      const stalePendingRun = vi.fn();
      oldCoordinator.schedule(stalePendingHandle, 60_000, stalePendingRun);
      requestConsult(callbacks[0], "old-native-consult", "Check the old deployment.");
      expect(consult).toHaveBeenCalledTimes(1);

      await start("MZ-forced-replacement", "CA-forced-replacement");
      expect(consult.mock.calls[0]?.[2].abortSignal?.aborted).toBe(true);
      expect(oldCoordinator.handles()).not.toContainEqual(stalePendingHandle);
      expect(stalePendingRun).not.toHaveBeenCalled();
      callbacks[1]?.onTranscript?.("user", "Check the new deployment.", true);
      await waitForCalls(consult, 2);
      expect(clearAudio).toHaveBeenCalledTimes(2);

      requestConsult(callbacks[0], "stale-native-consult", "Check the old deployment.");
      await delay();
      expect(oldSubmitToolResult).not.toHaveBeenCalled();
      expect(consult).toHaveBeenCalledTimes(2);

      oldResult.resolve({ text: "The old deployment is healthy." });
      await delay();
      expect(clearAudio).toHaveBeenCalledTimes(2);
      expect(oldSendUserMessage).not.toHaveBeenCalled();
      expect(oldCoordinator.handles()).not.toContainEqual(oldForcedHandle);

      const oldClosed = waitForClose(oldWs);
      oldWs.close();
      await oldClosed;
      await waitForCalls(oldCloseBridge);

      replacementResult.resolve({ text: "The new deployment is healthy." });
      await waitForCalls(replacementSendUserMessage);
      expect(replacementSendUserMessage).toHaveBeenCalledWith(
        "Internal OpenClaw consult result is ready.\nDo not call tools for this internal result.\nSpeak the following answer to the caller now, briefly and naturally:\nThe new deployment is healthy.",
      );
      expect(consult.mock.calls[1]).toEqual([
        { question: "Check the new deployment." },
        "call-1",
        { abortSignal: expect.any(AbortSignal) },
      ]);
      expect(clearAudio).toHaveBeenCalledTimes(3);
    } finally {
      clearAudio.mockRestore();
    }
  });

  it("retires predecessor audio and isolates late bridge events from its replacement", async () => {
    const oldCloseBridge = vi.fn();
    const replacementCloseBridge = vi.fn();
    const bridges = [
      makeBridge({ close: oldCloseBridge }),
      makeBridge({ close: replacementCloseBridge }),
    ];
    const { callbacks, start, processEvent, endCall } = makeCallHarness((_request, index) =>
      expectDefined(bridges[index], "replacement bridge"),
    );
    const { ws: oldWs } = await start("MZ-continuity-old");
    callbacks[0]?.onTranscript?.("user", "Old ", false);

    const { ws: replacementWs } = await start("MZ-continuity-replacement");
    callbacks[1]?.onTranscript?.("user", "Fresh ", false);
    const replacementOutboundMessages: Array<Record<string, unknown>> = [];
    replacementWs.on("message", (data) =>
      replacementOutboundMessages.push(parseWebSocketMessage(data)),
    );
    await waitForCalls(oldCloseBridge);
    callTool(callbacks[0], "stale-end-call", "openclaw_end_call");
    await Promise.resolve();
    expect(endCall).not.toHaveBeenCalled();
    expect(replacementWs.readyState).toBe(WebSocket.OPEN);

    callbacks[0]?.onAudio(Buffer.from([0x01]));
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    expect(replacementOutboundMessages).toHaveLength(0);

    callbacks[1]?.onAudio(Buffer.from([0x02]));
    await waitFor(() =>
      expect(replacementOutboundMessages).toEqual([
        expect.objectContaining({
          event: "media",
          media: { payload: Buffer.from([0x02]).toString("base64") },
        }),
      ]),
    );

    callbacks[0]?.onTranscript?.("user", "stale partial", false);
    callbacks[0]?.onTranscript?.("user", "stale final", true);
    callbacks[0]?.onTranscript?.("assistant", "stale assistant", true);
    resetContinuity(callbacks[0]);
    resetContinuity(callbacks[0]);
    const oldClosed = waitForClose(oldWs);
    callbacks[0]?.onClose?.("error");
    await oldClosed;
    await waitForCalls(oldCloseBridge);
    expect(replacementCloseBridge).not.toHaveBeenCalled();
    expect(endCall).not.toHaveBeenCalled();
    expect(callEvents(processEvent, "call.ended")).toHaveLength(0);
    callbacks[1]?.onTranscript?.("user", "caller", true);

    await waitFor(() => expect(transcripts(processEvent, "call.speech")).toEqual(["Fresh caller"]));
    expect(callEvents(processEvent, "call.assistant-speech")).toHaveLength(0);
  });

  it("does not share a native consult with a replacement realtime session", async () => {
    const oldSubmitToolResult = vi.fn();
    const replacementSubmitToolResult = vi.fn();
    const bridges = [
      makeBridge({
        supportsToolResultContinuation: true,
        submitToolResult: oldSubmitToolResult,
      }),
      makeBridge({
        supportsToolResultContinuation: true,
        submitToolResult: replacementSubmitToolResult,
      }),
    ];
    const { handler, callbacks, start } = makeCallHarness((_request, index) =>
      expectDefined(bridges[index], "replacement bridge"),
    );
    const oldResult = createDeferred<{ text: string }>();
    const replacementResult = createDeferred<{ text: string }>();
    const consult = vi
      .fn()
      .mockImplementationOnce(() => oldResult.promise)
      .mockImplementationOnce(() => replacementResult.promise);
    handler.registerToolHandler("openclaw_agent_consult", consult);

    await start("MZ-native-old", "CA-native-old");
    requestConsult(callbacks[0], "native-old", "Check the old deployment.");
    await waitFor(() => {
      expect(consult).toHaveBeenCalledTimes(1);
      expect(oldSubmitToolResult).toHaveBeenCalledTimes(1);
    });

    await start("MZ-native-replacement", "CA-native-replacement");
    requestConsult(callbacks[1], "native-replacement", "Check the new deployment.");
    await waitForCalls(consult, 2);

    oldResult.resolve({ text: "The old deployment is healthy." });
    await delay();
    expect(oldSubmitToolResult).toHaveBeenCalledTimes(1);

    replacementResult.resolve({ text: "The new deployment is healthy." });
    await expectToolResult(
      replacementSubmitToolResult,
      "native-replacement",
      { text: "The new deployment is healthy." },
      true,
    );
  });

  it("does not carry a final transcript into the next direct voice turn", async () => {
    const { processEvent, start } = makeCallHarness();
    const { callbacks } = await start();

    callbacks?.onTranscript?.("user", "Hel", false);
    callbacks?.onTranscript?.("user", "lo there.", false);
    callbacks?.onTranscript?.("user", "Hello there.", true);
    callbacks?.onTranscript?.("user", "How are you?", true);
    callbacks?.onTranscript?.("user", "Hel", false);
    callbacks?.onTranscript?.("user", "lo", true);
    callbacks?.onTranscript?.("user", "hello", false);
    callbacks?.onTranscript?.("user", "hello", false);
    callbacks?.onTranscript?.("user", "hello", true);
    const longTranscript = `${"prefix ".repeat(200)}final words.`;
    callbacks?.onTranscript?.("user", longTranscript, false);
    callbacks?.onTranscript?.("user", longTranscript, true);

    expect(transcripts(processEvent)).toEqual([
      "Hello there.",
      "How are you?",
      "Hello",
      "hello",
      longTranscript,
    ]);
  });

  it.each([
    {
      name: "ASCII",
      first: "Send a Discord",
      second: "message.",
      text: "Send a Discord message.",
    },
    {
      name: "Unicode overlap",
      first: "Meet in İstanbul",
      second: "İstanbul tomorrow",
      text: "Meet in İstanbul tomorrow",
    },
  ])("settles $name fragments before consulting", async ({ first, second, text }) => {
    const { submitToolResult, consult, callbacks } = await openConsult(
      async () => ({ text: "I sent it." }),
      undefined,
      { supportsToolResultContinuation: true },
    );

    vi.useFakeTimers();
    callbacks?.onTranscript?.("user", first, false);
    requestConsult(callbacks, "consult-call", "message");
    await vi.advanceTimersByTimeAsync(50);
    callbacks?.onTranscript?.("user", second, false);
    await vi.advanceTimersByTimeAsync(350);

    await waitFor(() => expect(consult).toHaveBeenCalledTimes(1), { timeout: 2_000 });
    const [args, callId, context] = expectDefined(consult.mock.calls.at(0), "consult");
    expect(args).toMatchObject({
      question: text,
      context: "Realtime provider supplied a shorter consult question: message",
    });
    expect(callId).toBe("call-1");
    expect(context).toEqual({
      partialUserTranscript: text,
      abortSignal: expect.any(AbortSignal),
    });
    await expectToolResult(submitToolResult, "consult-call", { text: "I sent it." }, true);
  });

  it("does not force a duplicate consult when the realtime provider calls the consult tool", async () => {
    const { submitToolResult, consult, callbacks } = await openConsult(
      async () => ({ text: "Native consult result." }),
      { consultPolicy: "always" },
      { supportsToolResultContinuation: true },
    );

    vi.useFakeTimers();
    callbacks?.onTranscript?.("user", "Send me a Discord message.", true);
    requestConsult(callbacks, "consult-call", "Send me a Discord message.");

    await expectToolResult(
      submitToolResult,
      "consult-call",
      { text: "Native consult result." },
      true,
    );
    await vi.advanceTimersByTimeAsync(250);
    expect(consult).toHaveBeenCalledTimes(1);
  });

  it("does not submit an interim checking result when fast context is enabled", async () => {
    const { submitToolResult, callbacks } = await openConsult(
      async () => ({ text: "Fast context." }),
      {
        fastContext: { ...createRealtimeConfig().fastContext, enabled: true },
      },
      { supportsToolResultContinuation: true },
    );

    requestConsult(callbacks, "consult-call", "What do you remember?");

    await expectToolResult(submitToolResult, "consult-call", { text: "Fast context." });
    expect(submitToolResult).toHaveBeenCalledTimes(1);
  });

  it("closes realtime streams when paced outbound audio exceeds the internal queue cap", async () => {
    const { start } = makeCallHarness();
    const { callbacks, ws } = await start();
    callbacks.onAudio(Buffer.alloc(8_000 * 121, 0x7f));
    const closed = await waitForClose(ws);

    expect(closed.code).toBe(1013);
  });

  it("rejects oversized pre-start frames before bridge setup", async () => {
    const getCallByProviderCallId = vi.fn();
    const { handler, createBridge, processEvent } = makeCallHarness(
      {},
      {
        deps: { manager: { getCallByProviderCallId } },
      },
    );
    const server = await startRealtimeServer(handler);

    const ws = await connectWs(server.url);
    ws.send(
      JSON.stringify({
        event: "start",
        start: {
          streamSid: "MZ-oversized",
          callSid: "CA-oversized",
          padding: "A".repeat(300 * 1024),
        },
      }),
    );

    const closed = await waitForClose(ws);

    expect(closed.code).toBe(1009);
    expect(createBridge).not.toHaveBeenCalled();
    expect(processEvent).not.toHaveBeenCalled();
    expect(getCallByProviderCallId).not.toHaveBeenCalled();
  });
});
