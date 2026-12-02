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
/** The model calls the consult tool. Calls differ in wording unless a question is given. */
function callConsult(id: string, question = `question of ${id}`): void {
  receive({ toolCall: { functionCalls: [{ id, name: CONSULT, args: { question } }] } });
}
async function connectBridge(model = "gemini-3.8-live") {
  const onAudio = vi.fn();
  const onToolCall = vi.fn();
  const onEvent = vi.fn();
  const bridge = buildGoogleRealtimeVoiceProvider().createBridge({
    providerConfig: { apiKey: "test-key", model },
    audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
    tools: [CONSULT_TOOL],
    onAudio,
    onClearAudio: vi.fn(),
    onToolCall,
    onEvent,
  });
  await bridge.connect();
  return {
    onAudio,
    /** Ids of the calls the host was asked to run. */
    started: () => onToolCall.mock.calls.map(([call]) => call.callId),
    /** Ids of the calls the host was told the provider cancelled. */
    cancelled: () =>
      onEvent.mock.calls
        .filter(([event]) => event.type === "tool.call.cancelled")
        .map(([event]) => event.itemId),
    working: (callId: string) =>
      void bridge.submitToolResult(callId, { status: "working" }, { willContinue: true }),
    final: (callId: string, result: object = { text: "It starts at 3." }) =>
      void bridge.submitToolResult(callId, result),
  };
}
type Results = Awaited<ReturnType<typeof connectBridge>>;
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

describe("Google Live repeated consult call", () => {
  const ASKED = "How many tickets are open?";
  const INTERIMS = [
    ["first", "WHEN_IDLE", true],
    ["repeated", "SILENT", true],
  ];

  /** The model calls, the host starts working, the model calls again with the same question. */
  async function connectRepeated() {
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    callConsult("repeated", ASKED);
    return results;
  }

  it.each([
    ["right away", 0],
    ["seconds later", 9_000],
  ] as const)(
    "runs one consult and asks for the answer once when the model repeats a working call %s",
    async (_case, delayMs) => {
      vi.useFakeTimers();
      const results = await connectBridge();
      callConsult("first", ASKED);
      results.working("first");
      vi.advanceTimersByTime(delayMs);
      callConsult("repeated", ASKED);
      results.final("first");

      expect(results.started()).toEqual(["first"]);
      expect(sentScheduling()).toEqual([
        ...INTERIMS,
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "SILENT", undefined],
      ]);
    },
  );

  it("leaves a repeat its own call on a model that cannot schedule results", async () => {
    const results = await connectBridge("gemini-3.8-live-extended-thinking");
    callConsult("first", ASKED);
    expect(() => results.working("first")).toThrow("does not support continuing");
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first", "repeated"]);
  });

  it("asks the repeat for no acknowledgement when the host reports working again", async () => {
    const results = await connectRepeated();
    results.working("first");

    expect(sentScheduling().slice(INTERIMS.length)).toEqual(INTERIMS);
  });

  it.each([
    ["another question", (results: Results): void => results.working("first"), "What is planned?"],
    ["the same question before the host took up the first call", () => {}, ASKED],
    [
      "the same question long after the working result",
      (results: Results): void => {
        results.working("first");
        vi.advanceTimersByTime(10_001);
      },
      ASKED,
    ],
    [
      "the same question after its answer",
      (results: Results): void => {
        results.working("first");
        results.final("first");
      },
      ASKED,
    ],
    [
      "the same question after its answer failed to send",
      (results: Results): void => {
        results.working("first");
        sendToolResponse.mockImplementationOnce(() => {
          throw new Error("socket closed");
        });
        expect(() => results.final("first")).toThrow("socket closed");
      },
      ASKED,
    ],
    [
      "the same question after its answer failed to send and the host reported working again",
      (results: Results): void => {
        results.working("first");
        sendToolResponse.mockImplementationOnce(() => {
          throw new Error("socket closed");
        });
        expect(() => results.final("first")).toThrow("socket closed");
        results.working("first");
      },
      ASKED,
    ],
  ] as const)("runs a consult of its own for %s", async (_case, prepare, question) => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    prepare(results);
    callConsult("second", question);

    expect(results.started()).toEqual(["first", "second"]);
  });

  it.each([
    ["the first call", ["first"], [], [["repeated", "WHEN_IDLE", undefined]]],
    ["the repeat", ["repeated"], [], [["first", "WHEN_IDLE", undefined]]],
    ["both calls", ["first", "repeated"], ["first"], []],
  ] as const)(
    "keeps the consult until no call is left when the provider cancels %s",
    async (_case, cancelledIds, cancelledConsults, answers) => {
      const results = await connectRepeated();

      receive({ toolCallCancellation: { ids: [...cancelledIds] } });
      results.final("first");

      expect(results.cancelled()).toEqual(cancelledConsults);
      expect(sentScheduling()).toEqual([...INTERIMS, ...answers]);
    },
  );

  it.each([
    ["the first call", "first", ["first"], [["repeated", "WHEN_IDLE", undefined]]],
    ["the repeat", "repeated", [], [["first", "WHEN_IDLE", undefined]]],
  ] as const)(
    "asks for the answer once when it waits for a reconnect and the provider cancels %s",
    async (_case, cancelledId, cancelledConsults, answers) => {
      vi.useFakeTimers();
      const results = await connectRepeated();
      receive({ sessionResumptionUpdate: { resumable: true, newHandle: "resume-1" } });
      // The resumed transport opens but is not set up yet, so the answer waits in the queue.
      connect.mockImplementationOnce(async ({ callbacks }: LiveConnectParameters) => {
        callbacks.onopen?.();
        return { close: vi.fn(), sendClientContent: vi.fn(), sendToolResponse };
      });
      connect.mock.calls
        .at(-1)?.[0]
        .callbacks.onclose?.(new CloseEvent("close", { code: 1011, reason: "temporary" }));
      await vi.advanceTimersByTimeAsync(250);
      results.final("first");

      receive({ toolCallCancellation: { ids: [cancelledId] } });
      receive({ setupComplete: {} });

      // The host is told about the call it knows, never about the repeat.
      expect(results.cancelled()).toEqual(cancelledConsults);
      expect(sentScheduling()).toEqual([...INTERIMS, ...answers]);
    },
  );
});
