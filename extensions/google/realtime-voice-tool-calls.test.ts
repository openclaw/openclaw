import { type LiveConnectParameters, LiveServerMessage, VoiceActivityType } from "@google/genai";
import {
  buildRealtimeVoiceAgentCancelProviderResult,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";

const CONSULT = "openclaw_agent_consult";
const ANSWER = "It starts at 3.";
const CONSULT_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: CONSULT,
  description: "Contract test tool",
  parameters: { type: "object", properties: {} },
};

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
function callConsult(id: string, question: string): void {
  receive({ toolCall: { functionCalls: [{ id, name: CONSULT, args: { question } }] } });
}
function failNextSend(): void {
  sendToolResponse.mockImplementationOnce(() => {
    throw new Error("socket closed");
  });
}
async function connectBridge(model = "gemini-3.8-live") {
  const onToolCall = vi.fn();
  const onEvent = vi.fn();
  const bridge = buildGoogleRealtimeVoiceProvider().createBridge({
    providerConfig: { apiKey: "test-key", model },
    audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
    tools: [CONSULT_TOOL],
    onAudio: vi.fn(),
    onClearAudio: vi.fn(),
    onToolCall,
    onEvent,
  });
  await bridge.connect();
  return {
    started: () => onToolCall.mock.calls.map(([call]) => call.callId),
    cancelled: () =>
      onEvent.mock.calls
        .filter(([event]) => event.type === "tool.call.cancelled")
        .map(([event]) => event.itemId),
    working: (callId: string) =>
      void bridge.submitToolResult(callId, { status: "working" }, { willContinue: true }),
    final: (callId: string, text = ANSWER) => void bridge.submitToolResult(callId, { text }),
    cancelByHost: (callId: string) =>
      void bridge.submitToolResult(callId, buildRealtimeVoiceAgentCancelProviderResult()),
    progress: (callId: string, text: string) =>
      void bridge.submitToolResult(callId, { result: text }, { willContinue: true }),
    sendUserTurn: (text: string) => bridge.sendUserMessage?.(text),
    bargeIn: () => bridge.handleBargeIn?.({ audioPlaybackActive: true }),
  };
}
type Results = Awaited<ReturnType<typeof connectBridge>>;
function sent(): unknown[] {
  return sendToolResponse.mock.calls
    .flatMap(([params]) => params.functionResponses)
    .map(({ id, scheduling, willContinue }) => [id, scheduling, willContinue]);
}
function answers(): unknown[] {
  return sendToolResponse.mock.calls
    .flatMap(([params]) => params.functionResponses)
    .filter((response) => response.willContinue !== true)
    .map((response) => [response.id, response.scheduling, response.response.text]);
}
async function dropTransport(): Promise<void> {
  receive({ sessionResumptionUpdate: { resumable: true, newHandle: "resume-1" } });
  connect.mockImplementationOnce(async ({ callbacks }: LiveConnectParameters) => {
    callbacks.onopen?.();
    return { close: vi.fn(), sendClientContent: vi.fn(), sendToolResponse };
  });
  connect.mock.calls
    .at(-1)?.[0]
    .callbacks.onclose?.(new CloseEvent("close", { code: 1011, reason: "temporary" }));
  await vi.advanceTimersByTimeAsync(250);
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("Google Live repeated consult call", () => {
  const ASKED = "How many tickets are open?";
  const INTERIMS = [
    ["first", "WHEN_IDLE", true],
    ["repeated", "SILENT", true],
  ];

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
      expect(sent()).toEqual([
        ...INTERIMS,
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "SILENT", undefined],
      ]);
    },
  );

  it("asks only for the answer when the model spoke before the call it repeats", async () => {
    const results = await connectBridge();
    const inlineData = { data: "AQACAA==", mimeType: "audio/pcm;rate=24000" };
    receive({ serverContent: { modelTurn: { parts: [{ inlineData }] } } });
    callConsult("first", ASKED);
    results.working("first");
    callConsult("repeated", ASKED);
    results.final("first");

    expect(results.started()).toEqual(["first"]);
    expect(sent()).toEqual([
      ["first", "SILENT", true],
      ["repeated", "SILENT", true],
      ["first", "WHEN_IDLE", undefined],
      ["repeated", "SILENT", undefined],
    ]);
  });

  it("joins a repeat after the end marker of the transcript, which brings no new speech", async () => {
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    receive({ serverContent: { inputTranscription: { finished: true } } });
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first"]);
    expect(sent()).toEqual(INTERIMS);
  });

  it("keeps the repeat silent when the host reports working again", async () => {
    const results = await connectRepeated();
    results.working("first");

    expect(sent().slice(INTERIMS.length)).toEqual(INTERIMS);
    for (const [params] of sendToolResponse.mock.calls) {
      expect(params.functionResponses[0].response).toEqual({ status: "working" });
    }
  });

  it.each([
    ["another question", (results: Results): void => results.working("first"), "What is planned?"],
    ["the same question before the host took up the first call", () => {}, ASKED],
    [
      "the same question when the host only sent progress",
      (results: Results): void => results.progress("first", "Checking the tracker."),
      ASKED,
    ],
    [
      "the same question long after the working result",
      (results: Results): void => {
        results.working("first");
        vi.advanceTimersByTime(10_001);
      },
      ASKED,
    ],
    [
      "the same question long after the working result, even if the host sent progress since",
      (results: Results): void => {
        results.working("first");
        vi.advanceTimersByTime(9_000);
        results.progress("first", "Checking the tracker.");
        vi.advanceTimersByTime(2_000);
      },
      ASKED,
    ],
    [
      "the same question after the host reported a barge-in",
      (results: Results): void => {
        results.working("first");
        results.bargeIn();
      },
      ASKED,
    ],
    [
      "the same question after its answer failed to send, even if the host reports working again",
      (results: Results): void => {
        results.working("first");
        failNextSend();
        expect(() => results.final("first")).toThrow("socket closed");
        results.working("first");
      },
      ASKED,
    ],
    [
      "the same question after the person spoke again",
      (results: Results): void => {
        results.working("first");
        receive({ serverContent: { inputTranscription: { text: ASKED } } });
      },
      ASKED,
    ],
    [
      "the same question when the repeat cannot be told that the consult is working",
      (results: Results): void => {
        results.working("first");
        failNextSend();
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

  type Activity = (type: VoiceActivityType) => LiveServerMessage["voiceActivity"];
  const geminiApi: Activity = (type) => {
    const asSent = { type, audioOffset: "4.440s" };
    return asSent;
  };
  const vertexAi: Activity = (voiceActivityType) => ({ voiceActivityType });
  const speechStarts = (activity = geminiApi): void =>
    receive({ voiceActivity: activity(VoiceActivityType.ACTIVITY_START) });
  const speechEnds = (activity = geminiApi): void => {
    receive({ serverContent: { inputTranscription: { text: ASKED } } });
    receive({ voiceActivity: activity(VoiceActivityType.ACTIVITY_END) });
  };

  it.each([
    ["the Gemini API", geminiApi],
    ["Vertex AI", vertexAi],
  ] as const)(
    "runs one consult when the first call overtook the end of the utterance %s reports",
    async (_api, activity) => {
      const results = await connectBridge();
      speechStarts(activity);
      callConsult("first", ASKED);
      results.working("first");
      speechEnds(activity);
      callConsult("repeated", ASKED);
      results.final("first");

      expect(results.started()).toEqual(["first"]);
      expect(sent()).toEqual([
        ...INTERIMS,
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "SILENT", undefined],
      ]);
    },
  );

  it.each([
    ["began to speak again", speechStarts],
    [
      "was transcribed again",
      () => receive({ serverContent: { inputTranscription: { text: ASKED } } }),
    ],
    ["interrupted", () => receive({ serverContent: { interrupted: true } })],
  ] as const)(
    "runs a consult of its own when the person %s after the utterance the call overtook",
    async (_case, heardAgain) => {
      const results = await connectBridge();
      speechStarts();
      callConsult("first", ASKED);
      results.working("first");
      speechEnds();
      heardAgain();
      callConsult("second", ASKED);

      expect(results.started()).toEqual(["first", "second"]);
    },
  );

  it("runs a consult of its own when the person spoke on after a call that came before they began", async () => {
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    speechStarts();
    speechEnds();
    callConsult("second", ASKED);

    expect(results.started()).toEqual(["first", "second"]);
  });

  it("runs a consult of its own when two identical consults are already working", async () => {
    const results = await connectBridge();
    callConsult("first", ASKED);
    callConsult("second", ASKED);
    results.working("first");
    results.working("second");
    callConsult("third", ASKED);

    expect(results.started()).toEqual(["first", "second", "third"]);
  });

  it("runs a consult of its own when an older identical consult is still working too", async () => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    vi.advanceTimersByTime(11_000);
    callConsult("second", ASKED);
    results.working("second");
    callConsult("third", ASKED);

    expect(results.started()).toEqual(["first", "second", "third"]);
  });

  it("runs a consult of its own when the answer of an older identical consult failed to send", async () => {
    const results = await connectRepeated();
    failNextSend();
    expect(() => results.final("first")).toThrow("socket closed");
    callConsult("second", ASKED);
    results.working("second");
    callConsult("third", ASKED);

    expect(results.started()).toEqual(["first", "second", "third"]);
  });

  it("runs a consult of its own after an interruption whose transcript only follows the call", async () => {
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    receive({ serverContent: { interrupted: true } });
    callConsult("second", ASKED);
    receive({ serverContent: { inputTranscription: { text: ASKED } } });
    results.final("first", "Three.");
    results.final("second", "Four by now.");

    expect(results.started()).toEqual(["first", "second"]);
    expect(answers()).toEqual([
      ["first", "WHEN_IDLE", "Three."],
      ["second", "WHEN_IDLE", "Four by now."],
    ]);
  });

  it("gives both calls the answer when the host sends it again after a failed send", async () => {
    const results = await connectRepeated();
    failNextSend();
    expect(() => results.final("first", "Three.")).toThrow("socket closed");
    sendToolResponse.mockClear();
    results.final("first");

    expect(sendToolResponse).toHaveBeenCalledOnce();
    expect(answers()).toEqual([
      ["first", "WHEN_IDLE", ANSWER],
      ["repeated", "SILENT", ANSWER],
    ]);
  });

  it("leaves a repeat its own call on a model that cannot continue tool results", async () => {
    const results = await connectBridge("gemini-3.8-live-extended-thinking");
    callConsult("first", ASKED);
    expect(() => results.working("first")).toThrow("does not support continuing");
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first", "repeated"]);
  });

  it.each([
    ["the first call", ["first"], [], [["repeated", "WHEN_IDLE", undefined]]],
    ["the repeat", ["repeated"], [], [["first", "WHEN_IDLE", undefined]]],
    ["both calls", ["first", "repeated"], ["first"], []],
  ] as const)(
    "keeps the consult until no call is left when the provider cancels %s",
    async (_case, cancelledIds, cancelledConsults, expected) => {
      const results = await connectRepeated();

      receive({ toolCallCancellation: { ids: [...cancelledIds] } });
      if (expected.length > 0) {
        results.final("first");
      }

      expect(results.cancelled()).toEqual(cancelledConsults);
      expect(sent()).toEqual([...INTERIMS, ...expected]);
    },
  );

  it.each([
    ["the first call", ["first"], [], [["repeated", "WHEN_IDLE", ANSWER]]],
    ["the repeat", ["repeated"], [], [["first", "WHEN_IDLE", ANSWER]]],
    ["both calls", ["first", "repeated"], ["first"], []],
    [
      "no call",
      [],
      [],
      [
        ["first", "WHEN_IDLE", ANSWER],
        ["repeated", "SILENT", ANSWER],
      ],
    ],
  ] as const)(
    "asks one remaining call to speak an answer that waited for a reconnect when the provider cancels %s",
    async (_case, cancelledIds, cancelledConsults, expected) => {
      vi.useFakeTimers();
      const results = await connectRepeated();
      await dropTransport();
      results.final("first");
      results.working("first");

      receive({ toolCallCancellation: { ids: [...cancelledIds] } });
      receive({ setupComplete: {} });

      expect(results.cancelled()).toEqual(cancelledConsults);
      expect(sent().slice(0, INTERIMS.length)).toEqual(INTERIMS);
      expect(answers()).toEqual(expected);
      expect(sent()).toHaveLength(INTERIMS.length + expected.length);
    },
  );

  it("asks the remaining call to speak progress that waited for a reconnect when the provider cancels the first", async () => {
    vi.useFakeTimers();
    const results = await connectRepeated();
    await dropTransport();
    results.progress("first", "Forty-two so far.");

    receive({ toolCallCancellation: { ids: ["first"] } });
    receive({ setupComplete: {} });
    results.final("first");

    expect(sent().slice(INTERIMS.length)).toEqual([
      ["repeated", "WHEN_IDLE", true],
      ["repeated", "WHEN_IDLE", undefined],
    ]);
  });

  it("gives the repeat the answer when the reconnect queue had room for one copy and the first call is cancelled", async () => {
    vi.useFakeTimers();
    const results = await connectRepeated();
    callConsult("other", "What is planned?");
    await dropTransport();
    for (let queued = 0; queued < 1_023; queued += 1) {
      results.working("other");
    }
    results.final("first");

    receive({ toolCallCancellation: { ids: ["first"] } });
    receive({ setupComplete: {} });

    expect(results.cancelled()).toEqual([]);
    expect(answers()).toEqual([["repeated", "WHEN_IDLE", ANSWER]]);
  });

  it("sends each answer that waited for a reconnect to the calls of its own consult", async () => {
    vi.useFakeTimers();
    const results = await connectRepeated();
    callConsult("other", "What is planned?");
    results.working("other");
    callConsult("other-repeated", "What is planned?");
    await dropTransport();
    results.final("other", "A release.");
    results.final("first", "Three.");

    receive({ toolCallCancellation: { ids: ["other"] } });
    receive({ setupComplete: {} });

    expect(results.cancelled()).toEqual([]);
    expect(answers()).toEqual([
      ["other-repeated", "WHEN_IDLE", "A release."],
      ["first", "WHEN_IDLE", "Three."],
      ["repeated", "SILENT", "Three."],
    ]);
  });

  it("frees the reconnect queue slot of an answer whose calls are all cancelled", async () => {
    vi.useFakeTimers();
    const results = await connectRepeated();
    callConsult("other", "What is planned?");
    await dropTransport();
    results.final("first");
    for (let queued = 0; queued < 1_023; queued += 1) {
      results.working("other");
    }
    receive({ toolCallCancellation: { ids: ["first", "repeated"] } });

    expect(() => results.final("other", "A release.")).not.toThrow();
    receive({ setupComplete: {} });
    expect(answers()).toEqual([["other", "WHEN_IDLE", "A release."]]);
  });

  it("does not join a repeat to a call from before a reconnect without resumption", async () => {
    vi.useFakeTimers();
    const results = await connectRepeated();
    connect.mock.calls
      .at(-1)?.[0]
      .callbacks.onclose?.(new CloseEvent("close", { code: 1011, reason: "temporary" }));
    await vi.advanceTimersByTimeAsync(2_000);
    callConsult("after-reconnect", ASKED);

    expect(results.started()).toEqual(["first", "after-reconnect"]);
  });

  it("runs a consult of its own once the answer went out, so the repeat cannot swallow it", async () => {
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    results.final("first");
    callConsult("second", ASKED);

    expect(results.started()).toEqual(["first", "second"]);
    expect(answers()).toEqual([["first", "WHEN_IDLE", ANSWER]]);
  });

  it("ends a consult the host cancelled for every waiting call and runs the next one", async () => {
    const results = await connectRepeated();
    results.cancelByHost("first");
    callConsult("second", ASKED);

    expect(results.started()).toEqual(["first", "second"]);
    expect(sent()).toEqual([
      ...INTERIMS,
      ["first", "WHEN_IDLE", undefined],
      ["repeated", "SILENT", undefined],
    ]);
  });
});
