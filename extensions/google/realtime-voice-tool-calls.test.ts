import { type LiveConnectParameters, LiveServerMessage, VoiceActivityType } from "@google/genai";
import {
  buildRealtimeVoiceAgentCancelProviderResult,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
  type RealtimeVoiceTool,
} from "openclaw/plugin-sdk/realtime-voice";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildGoogleRealtimeVoiceProvider } from "./realtime-voice-provider.js";
import { GoogleLivePendingCalls } from "./realtime-voice-tool-calls.js";

const CONSULT = "openclaw_agent_consult";
const ANSWER = "It starts at 3.";
const STILL_WORKING = {
  result:
    "OpenClaw is still working on this. The result will be spoken when it is ready. Do not start it again.",
};
const TURN = { spoke: false };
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
    stillWorking: (callId: string) => void bridge.submitToolResult(callId, STILL_WORKING),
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

  it("gives a repeat the answer again when the answered call overtook the end of its utterance", async () => {
    const results = await connectBridge();
    speechStarts();
    callConsult("first", ASKED);
    results.working("first");
    results.final("first");
    speechEnds();
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first"]);
    expect(answers()).toEqual([
      ["first", "WHEN_IDLE", ANSWER],
      ["repeated", "SILENT", ANSWER],
    ]);
  });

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
});

describe("Google Live consult call repeated after its answer", () => {
  const ASKED = "How many legs does a spider have?";
  const FIRST_ANSWER = ["first", "WHEN_IDLE", ANSWER];

  async function connectAnswered() {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    vi.advanceTimersByTime(1_800);
    results.final("first");
    return results;
  }

  it.each([
    ["right away", 0],
    ["three seconds later", 3_000],
  ] as const)(
    "gives a repeat %s the same answer silently instead of a second consult",
    async (_case, delayMs) => {
      const results = await connectAnswered();
      vi.advanceTimersByTime(delayMs);
      callConsult("repeated", ASKED);

      expect(results.started()).toEqual(["first"]);
      expect(sent()).toEqual([
        ["first", "WHEN_IDLE", true],
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "SILENT", undefined],
      ]);
      expect(answers()).toEqual([FIRST_ANSWER, ["repeated", "SILENT", ANSWER]]);
      receive({ toolCallCancellation: { ids: ["repeated"] } });
      expect(results.cancelled()).toEqual([]);
      callConsult("after-cancel", ASKED);
      expect(results.started()).toEqual(["first", "after-cancel"]);
    },
  );

  it("gives a repeat the answer when the consult outlived a reconnect and was answered after it", async () => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    await dropTransport();
    receive({ setupComplete: {} });
    results.final("first");
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first"]);
    expect(answers()).toEqual([FIRST_ANSWER, ["repeated", "SILENT", ANSWER]]);
  });

  it("answers every repeat until three seconds after the answer went out", async () => {
    const results = await connectAnswered();
    vi.advanceTimersByTime(2_000);
    callConsult("repeated", ASKED);
    vi.advanceTimersByTime(1_000);
    callConsult("repeated-again", ASKED);
    vi.advanceTimersByTime(1);
    callConsult("late", ASKED);

    expect(results.started()).toEqual(["first", "late"]);
    expect(answers().slice(1)).toEqual([
      ["repeated", "SILENT", ANSWER],
      ["repeated-again", "SILENT", ANSWER],
    ]);
  });

  it("answers a repeat after an answer that only went out on the second try", async () => {
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    failNextSend();
    expect(() => results.final("first")).toThrow("socket closed");
    results.final("first");
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first"]);
    expect(answers().slice(-2)).toEqual([FIRST_ANSWER, ["repeated", "SILENT", ANSWER]]);
  });

  it("answers a repeat of a consult that an earlier repeat had joined", async () => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    callConsult("joined", ASKED);
    results.final("first");
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first"]);
    expect(answers()).toEqual([
      FIRST_ANSWER,
      ["joined", "SILENT", ANSWER],
      ["repeated", "SILENT", ANSWER],
    ]);
  });

  it("repeats the still-working notice of a consult that outlasted the voice limit instead of starting it again", async () => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    vi.advanceTimersByTime(120_000);
    results.stillWorking("first");
    callConsult("repeated", ASKED);

    expect(results.started()).toEqual(["first"]);
    expect(sent().slice(1)).toEqual([
      ["first", "WHEN_IDLE", undefined],
      ["repeated", "SILENT", undefined],
    ]);
    expect(sendToolResponse.mock.lastCall?.[0].functionResponses[0].response).toEqual(
      STILL_WORKING,
    );
  });

  it("gives each repeat the latest answer to its own question", async () => {
    const results = await connectAnswered();
    callConsult("other", "What is planned?");
    results.working("other");
    results.final("other", "A release.");
    failNextSend();
    callConsult("second", ASKED);
    results.working("second");
    results.final("second", "Eight.");
    callConsult("repeated", ASKED);
    callConsult("other-repeated", "What is planned?");

    expect(results.started()).toEqual(["first", "other", "second"]);
    expect(answers().slice(-2)).toEqual([
      ["repeated", "SILENT", "Eight."],
      ["other-repeated", "SILENT", "A release."],
    ]);
  });

  it.each([
    ["later than three seconds after the answer", () => vi.advanceTimersByTime(3_001)],
    [
      "after the person spoke again",
      () => receive({ serverContent: { inputTranscription: { text: ASKED } } }),
    ],
    ["after the person interrupted", () => receive({ serverContent: { interrupted: true } })],
    [
      "after the person began to speak",
      () => receive({ voiceActivity: { voiceActivityType: VoiceActivityType.ACTIVITY_START } }),
    ],
    ["after the host reported a barge-in", (results: Results) => results.bargeIn()],
    ["after a user turn was sent", (results: Results) => results.sendUserTurn("Check again.")],
    [
      "after the provider cancelled the answered call",
      () => receive({ toolCallCancellation: { ids: ["first"] } }),
    ],
    [
      "after the connection dropped and resumed",
      async () => {
        await dropTransport();
        receive({ setupComplete: {} });
      },
    ],
  ] as const)("runs a consult of its own for the same question %s", async (_case, between) => {
    const results = await connectAnswered();
    await between(results);
    callConsult("second", ASKED);
    results.working("second");
    results.final("second", "Eight.");

    expect(results.started()).toEqual(["first", "second"]);
    expect(answers()).toEqual([FIRST_ANSWER, ["second", "WHEN_IDLE", "Eight."]]);
  });

  it.each([
    [
      "the person spoke while the consult was working",
      (results: Results): void => {
        results.working("first");
        receive({ serverContent: { inputTranscription: { text: ASKED } } });
        results.final("first");
      },
    ],
    ["the consult never reported working", (results: Results): void => results.final("first")],
    [
      "the answer had to wait for a reconnect",
      async (results: Results): Promise<void> => {
        results.working("first");
        await dropTransport();
        results.final("first");
        receive({ setupComplete: {} });
      },
    ],
  ] as const)("runs a consult of its own for a repeat when %s", async (_case, answer) => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    await answer(results);
    callConsult("second", ASKED);

    expect(results.started()).toEqual(["first", "second"]);
    expect(answers()).toEqual([FIRST_ANSWER]);
  });

  it("ends a consult the host cancelled for every waiting call and runs the next one", async () => {
    vi.useFakeTimers();
    const results = await connectBridge();
    callConsult("first", ASKED);
    results.working("first");
    callConsult("joined", ASKED);
    results.cancelByHost("first");
    callConsult("second", ASKED);

    expect(results.started()).toEqual(["first", "second"]);
    expect(sent().slice(2)).toEqual([
      ["first", "WHEN_IDLE", undefined],
      ["joined", "SILENT", undefined],
    ]);
  });

  it.each([
    [
      "its answer failed to send",
      (results: Results): void => {
        failNextSend();
        expect(() => results.final("second", "Eight.")).toThrow("socket closed");
      },
    ],
    ["the provider cancelled it", () => receive({ toolCallCancellation: { ids: ["second"] } })],
  ] as const)(
    "does not repeat an older answer after a newer consult when %s",
    async (_case, end) => {
      const results = await connectBridge();
      callConsult("first", ASKED);
      callConsult("second", ASKED);
      results.working("first");
      results.working("second");
      results.final("first");
      end(results);
      callConsult("third", ASKED);

      expect(results.started()).toEqual(["first", "second", "third"]);
    },
  );

  it("runs a consult of its own for another question or another tool", async () => {
    const results = await connectAnswered();
    callConsult("other-question", "How many legs does an ant have?");
    receive({
      toolCall: {
        functionCalls: [{ id: "other-tool", name: "lookup", args: { question: ASKED } }],
      },
    });

    expect(results.started()).toEqual(["first", "other-question", "other-tool"]);
  });

  it("runs a consult of its own when the repeat cannot be given the answer", async () => {
    const results = await connectAnswered();
    failNextSend();
    callConsult("second", ASKED);
    callConsult("third", ASKED);

    expect(results.started()).toEqual(["first", "second", "third"]);
  });

  it.each([
    ["the tool calls of the session were reset", { text: ANSWER }, true],
    ["the consult failed", { error: "The agent run failed." }, false],
    ["the host cancelled the consult", buildRealtimeVoiceAgentCancelProviderResult(), false],
  ] as const)("does not answer a repeat when %s", (_case, response, reset) => {
    const calls = new GoogleLivePendingCalls(() => true);
    calls.receive("first", CONSULT, { question: ASKED }, TURN);
    calls.submit("first", { name: CONSULT, response: { status: "working" } }, false);
    calls.submit("first", { name: CONSULT, response }, true);
    if (reset) {
      calls.clear();
    }

    expect(calls.receive("second", CONSULT, { question: ASKED }, TURN)).toBe(false);
  });

  it.each([
    ["the answer of the consult that finished last", { text: "Eight." }, true],
    ["no answer when the consult that finished last failed", { error: "The run failed." }, false],
    [
      "no answer when the consult that finished last was cancelled by the host",
      buildRealtimeVoiceAgentCancelProviderResult(),
      false,
    ],
  ] as const)("gives a repeat of two consults for one question %s", (_case, last, answered) => {
    const send = vi.fn((_responses: { response?: unknown }[]) => true);
    const calls = new GoogleLivePendingCalls(send);
    calls.receive("first", CONSULT, { question: ASKED }, TURN);
    calls.receive("second", CONSULT, { question: ASKED }, TURN);
    calls.submit("first", { name: CONSULT, response: { status: "working" } }, false);
    calls.submit("second", { name: CONSULT, response: { status: "working" } }, false);
    calls.submit("first", { name: CONSULT, response: { text: ANSWER } }, true);
    calls.submit("second", { name: CONSULT, response: last }, true);

    expect(calls.receive("repeated", CONSULT, { question: ASKED }, TURN)).toBe(answered);
    expect(send.mock.lastCall?.[0][0]?.response).toEqual(last);
  });

  it("runs a consult of its own when two identical ones still work after a third was answered", () => {
    const calls = new GoogleLivePendingCalls(() => true);
    const ids = ["first", "second", "third"];
    for (const id of ids) {
      calls.receive(id, CONSULT, { question: ASKED }, TURN);
    }
    for (const id of ids) {
      calls.submit(id, { name: CONSULT, response: { status: "working" } }, false);
    }
    calls.submit("first", { name: CONSULT, response: { text: ANSWER } }, true);

    expect(calls.receive("fourth", CONSULT, { question: ASKED }, TURN)).toBe(false);
  });

  it("runs a consult of its own when two too old to join still work after a third was answered", () => {
    vi.useFakeTimers();
    const calls = new GoogleLivePendingCalls(() => true);
    for (const id of ["first", "second", "third"]) {
      expect(calls.receive(id, CONSULT, { question: ASKED }, TURN)).toBe(false);
      calls.submit(id, { name: CONSULT, response: { status: "working" } }, false);
      vi.advanceTimersByTime(11_000);
    }
    calls.submit("third", { name: CONSULT, response: { text: ANSWER } }, true);

    expect(calls.receive("fourth", CONSULT, { question: ASKED }, TURN)).toBe(false);
  });

  it("runs a consult of its own when joining a newer one fails after an older one was answered", () => {
    vi.useFakeTimers();
    const send = vi.fn(() => true);
    const calls = new GoogleLivePendingCalls(send);
    for (const id of ["first", "second"]) {
      vi.advanceTimersByTime(11_000);
      expect(calls.receive(id, CONSULT, { question: ASKED }, TURN)).toBe(false);
      calls.submit(id, { name: CONSULT, response: { status: "working" } }, false);
    }
    calls.submit("first", { name: CONSULT, response: { text: ANSWER } }, true);
    send.mockImplementationOnce(() => {
      throw new Error("socket closed");
    });

    expect(calls.receive("third", CONSULT, { question: ASKED }, TURN)).toBe(false);
  });

  it("does not answer a repeat when the answer went out after a reconnect", () => {
    const send = vi.fn(() => false);
    const calls = new GoogleLivePendingCalls(send);
    calls.receive("first", CONSULT, { question: ASKED }, TURN);
    calls.submit("first", { name: CONSULT, response: { status: "working" } }, false);
    calls.submit("first", { name: CONSULT, response: { text: ANSWER } }, true);
    send.mockReturnValue(true);
    calls.sendQueued("first", { name: CONSULT, response: { text: ANSWER } });

    expect(calls.receive("second", CONSULT, { question: ASKED }, TURN)).toBe(false);
  });
});
