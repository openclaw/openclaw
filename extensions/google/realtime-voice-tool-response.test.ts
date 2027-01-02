import { type LiveConnectParameters, LiveServerMessage } from "@google/genai";
import {
  REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceAudioFormat,
  type RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const CONSULT = "openclaw_agent_consult";
const CONSULT_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: CONSULT,
  description: "Contract test tool",
  parameters: { type: "object", properties: {} },
};
function audio(data: string, rate = 24_000) {
  return { modelTurn: { parts: [{ inlineData: { data, mimeType: `audio/pcm;rate=${rate}` } }] } };
}
const SPEECH = audio("AQACAA==");
const DIGITAL_SILENCE = audio("AAAAAA==");

const { connect, sendToolResponse } = vi.hoisted(() => {
  const send = vi.fn();
  return {
    sendToolResponse: send,
    connect: vi.fn(async ({ callbacks }: LiveConnectParameters) => {
      callbacks.onopen?.();
      callbacks.onmessage(Object.assign(new LiveServerMessage(), { setupComplete: {} }));
      return { close: vi.fn(), sendClientContent: vi.fn(), sendToolResponse: send };
    }),
  };
});
// mock-isolation: The bridge must talk to a scripted Live session, never a real Google client.
vi.mock("./google-genai-runtime.js", () => ({
  createGoogleGenAI: () => ({ live: { connect } }),
}));

function receive(message: Partial<LiveServerMessage>): void {
  const params = connect.mock.calls.at(-1)?.[0];
  if (!params) {
    throw new Error("Expected Google Live connection");
  }
  params.callbacks.onmessage(Object.assign(new LiveServerMessage(), message));
}
function callConsult(id: string): void {
  receive({ toolCall: { functionCalls: [{ id, name: CONSULT, args: { question: "hi" } }] } });
}
async function connectBridge(
  audioFormat: RealtimeVoiceAudioFormat = REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
) {
  const onAudio = vi.fn();
  const bridge = buildGoogleRealtimeVoiceProvider().createBridge({
    providerConfig: { apiKey: "test-key", model: "gemini-3.8-live" },
    audioFormat,
    tools: [CONSULT_TOOL],
    onAudio,
    onClearAudio: vi.fn(),
  });
  await bridge.connect();
  return {
    onAudio,
    working: (callId: string) =>
      void bridge.submitToolResult(callId, { status: "working" }, { willContinue: true }),
    submit: (callId: string, result: unknown, willContinue?: boolean) =>
      void bridge.submitToolResult(callId, result, { willContinue }),
    final: (callId: string) => void bridge.submitToolResult(callId, { text: "It starts at 3." }),
  };
}
function sentScheduling(): unknown[] {
  return sendToolResponse.mock.calls.map(([params]) => {
    const { id, scheduling, willContinue } = params.functionResponses[0];
    return [id, scheduling, willContinue];
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Google Live consult result scheduling", () => {
  it.each([
    ["without speech", [], "WHEN_IDLE"],
    ["after speech in the same turn", [SPEECH], "SILENT"],
    ["after digital silence in the same turn", [DIGITAL_SILENCE], "WHEN_IDLE"],
    ["after an earlier spoken turn completed", [SPEECH, { turnComplete: true }], "WHEN_IDLE"],
    ["after a barge-in cut its speech off", [SPEECH, { interrupted: true }], "WHEN_IDLE"],
  ] as const)("answers a call issued %s", async (_case, before, scheduling) => {
    const results = await connectBridge();
    for (const serverContent of before) {
      receive({ serverContent });
    }
    callConsult("consult-call");
    results.working("consult-call");
    results.final("consult-call");
    expect(sentScheduling()).toEqual([
      ["consult-call", scheduling, true],
      ["consult-call", "WHEN_IDLE", undefined],
    ]);
  });

  it.each([
    [
      "phone audio that encodes to digital silence",
      "AQABAAEAAQABAAEAAQABAAEAAQABAAEA",
      "WHEN_IDLE",
    ],
    ["audible phone audio", "AED/vwBA/78AQP+/AED/vwBA/78AQP+/", "SILENT"],
  ] as const)(
    "schedules a call after %s by the emitted mu-law bytes",
    async (_case, data, scheduling) => {
      const results = await connectBridge(REALTIME_VOICE_AUDIO_FORMAT_G711_ULAW_8KHZ);
      receive({ serverContent: audio(data, 8_000) });
      callConsult("consult-call");
      results.working("consult-call");
      expect(results.onAudio).toHaveBeenCalled();
      expect(sentScheduling()).toEqual([["consult-call", scheduling, true]]);
    },
  );

  it.each([
    ["an interim answer", { result: "Blue Pelican." }, true],
    [
      "an interim answer that serializes itself",
      { status: "working", toJSON: () => ({ result: "Blue Pelican." }) },
      true,
    ],
    ["an already delivered result", { status: "already_delivered" }, undefined],
  ])("lets Gemini respond to %s after a spoken filler", async (_case, result, willContinue) => {
    const results = await connectBridge();
    receive({ serverContent: SPEECH });
    callConsult("consult-call");
    results.working("consult-call");
    results.submit("consult-call", result, willContinue);
    expect(sentScheduling()).toEqual([
      ["consult-call", "SILENT", true],
      ["consult-call", "WHEN_IDLE", willContinue],
    ]);
  });

  it("does not ask Gemini to respond when an answered follow-up closes", async () => {
    const results = await connectBridge();
    callConsult("follow-up");
    results.submit("follow-up", { status: "already_delivered", reason: "steered_follow_up" });
    expect(sentScheduling()).toEqual([["follow-up", "SILENT", undefined]]);
  });

  it("counts speech that follows the call in the same turn", async () => {
    const results = await connectBridge();
    callConsult("consult-call");
    receive({ serverContent: SPEECH });
    results.working("consult-call");
    expect(sentScheduling()).toEqual([["consult-call", "SILENT", true]]);
  });

  it("does not count audio the resampler has not passed on to the caller", async () => {
    const results = await connectBridge();
    const heldBack = { data: "AQA=", mimeType: "audio/pcm;rate=48000" };
    receive({ serverContent: { modelTurn: { parts: [{ inlineData: heldBack }] } } });
    callConsult("consult-call");
    results.working("consult-call");
    expect(results.onAudio).not.toHaveBeenCalled();
    expect(sentScheduling()).toEqual([["consult-call", "WHEN_IDLE", true]]);
  });

  it("schedules by the turn that issued the call, not by when the interim arrives", async () => {
    const results = await connectBridge();
    receive({ serverContent: SPEECH });
    callConsult("spoken-turn");
    receive({ serverContent: { turnComplete: true } });
    callConsult("silent-turn");
    receive({ serverContent: { turnComplete: true } });
    receive({ serverContent: SPEECH });
    results.working("spoken-turn");
    results.working("silent-turn");
    expect(sentScheduling()).toEqual([
      ["spoken-turn", "SILENT", true],
      ["silent-turn", "WHEN_IDLE", true],
    ]);
  });

  it("does not carry spoken-turn state into a resumed transport", async () => {
    vi.useFakeTimers();
    const results = await connectBridge();
    receive({
      sessionResumptionUpdate: { resumable: true, newHandle: "resume-1" },
      serverContent: SPEECH,
    });
    connect.mock.calls
      .at(-1)?.[0]
      .callbacks.onclose?.(new CloseEvent("close", { code: 1011, reason: "temporary" }));
    await vi.advanceTimersByTimeAsync(250);
    expect(connect.mock.calls.at(-1)?.[0].config?.sessionResumption).toEqual({
      handle: "resume-1",
    });
    callConsult("consult-call");
    results.working("consult-call");
    expect(sentScheduling()).toEqual([["consult-call", "WHEN_IDLE", true]]);
  });
});
