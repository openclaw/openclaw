import { type LiveConnectParameters, LiveServerMessage } from "@google/genai";
import {
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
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
function audio(data: string) {
  return { modelTurn: { parts: [{ inlineData: { data, mimeType: "audio/pcm;rate=24000" } }] } };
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
async function connectBridge() {
  const onAudio = vi.fn();
  const bridge = buildGoogleRealtimeVoiceProvider().createBridge({
    providerConfig: { apiKey: "test-key", model: "gemini-3.8-live" },
    audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
    tools: [CONSULT_TOOL],
    onAudio,
    onClearAudio: vi.fn(),
  });
  await bridge.connect();
  return {
    onAudio,
    working: (callId: string) =>
      void bridge.submitToolResult(callId, { status: "working" }, { willContinue: true }),
    final: (callId: string, result: object = { text: "It starts at 3." }) =>
      void bridge.submitToolResult(callId, result),
  };
}
/** Call id, scheduling and `willContinue` of every function response sent, in order. */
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
    // The final result always asks for the spoken answer.
    expect(sentScheduling()).toEqual([
      ["consult-call", scheduling, true],
      ["consult-call", "WHEN_IDLE", undefined],
    ]);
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

  it("asks for the spoken answer once when the host submits one result to several calls", async () => {
    const results = await connectBridge();
    const answer = { text: "It starts at 3." };
    callConsult("first-call");
    callConsult("repeated-call");
    callConsult("other-consult");
    results.final("first-call", answer);
    results.final("repeated-call", answer);
    // Another consult's answer is its own result, whatever it says.
    results.final("other-consult", { ...answer });
    expect(sentScheduling()).toEqual([
      ["first-call", "WHEN_IDLE", undefined],
      ["repeated-call", "SILENT", undefined],
      ["other-consult", "WHEN_IDLE", undefined],
    ]);
  });

  it.each([
    [
      "none",
      [],
      [
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "SILENT", undefined],
      ],
    ],
    ["the first", ["first"], [["repeated", "WHEN_IDLE", undefined]]],
  ] as const)(
    "asks for the answer once when it was queued for a reconnect and the provider cancels %s call",
    async (_case, cancelled, sent) => {
      vi.useFakeTimers();
      const results = await connectBridge();
      receive({ sessionResumptionUpdate: { resumable: true, newHandle: "resume-1" } });
      callConsult("first");
      callConsult("repeated");
      // The resumed transport opens but is not set up yet, so results wait in the queue.
      connect.mockImplementationOnce(async ({ callbacks }: LiveConnectParameters) => {
        callbacks.onopen?.();
        return { close: vi.fn(), sendClientContent: vi.fn(), sendToolResponse };
      });
      connect.mock.calls
        .at(-1)?.[0]
        .callbacks.onclose?.(new CloseEvent("close", { code: 1011, reason: "temporary" }));
      await vi.advanceTimersByTimeAsync(250);
      const answer = { text: "It starts at 3." };
      results.final("first", answer);
      results.final("repeated", answer);
      expect(sentScheduling()).toEqual([]);

      receive({ toolCallCancellation: { ids: [...cancelled] } });
      receive({ setupComplete: {} });

      expect(sentScheduling()).toEqual(sent);
    },
  );

  it("asks for the answer again when sending it to the first call failed", async () => {
    const results = await connectBridge();
    callConsult("first");
    callConsult("repeated");
    const answer = { text: "It starts at 3." };
    sendToolResponse.mockImplementationOnce(() => {
      throw new Error("socket closed");
    });
    expect(() => results.final("first", answer)).toThrow("socket closed");
    results.final("repeated", answer);
    expect(sentScheduling()).toEqual([
      ["first", "WHEN_IDLE", undefined],
      ["repeated", "WHEN_IDLE", undefined],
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
