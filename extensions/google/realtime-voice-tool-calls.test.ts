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
    /** Ids of the calls the host was asked to run. */
    started: () => onToolCall.mock.calls.map(([call]) => call.callId),
    /** Ids of the calls the host was told the provider cancelled. */
    cancelled: () =>
      onEvent.mock.calls
        .filter(([event]) => event.type === "tool.call.cancelled")
        .map(([event]) => event.itemId),
    working: (callId: string) =>
      void bridge.submitToolResult(callId, { status: "working" }, { willContinue: true }),
    final: (callId: string) => void bridge.submitToolResult(callId, { text: "It starts at 3." }),
  };
}
type Results = Awaited<ReturnType<typeof connectBridge>>;
/** Call id, scheduling and `willContinue` of every function response sent, in order. */
function sent(): unknown[] {
  return sendToolResponse.mock.calls.map(([params]) => {
    const { id, scheduling, willContinue } = params.functionResponses[0];
    return [id, scheduling, willContinue];
  });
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
      expect(sent()).toEqual([
        ...INTERIMS,
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "SILENT", undefined],
      ]);
    },
  );

  it("keeps the repeat silent when the host reports working again", async () => {
    const results = await connectRepeated();
    results.working("first");

    expect(sent().slice(INTERIMS.length)).toEqual(INTERIMS);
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

  it("answers the first call even when the repeat can no longer be reached", async () => {
    const results = await connectRepeated();
    sendToolResponse.mockImplementationOnce(() => undefined);
    failNextSend();

    expect(() => results.final("first")).not.toThrow();
    expect(sent().at(-2)).toEqual(["first", "WHEN_IDLE", undefined]);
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
    async (_case, cancelledIds, cancelledConsults, answers) => {
      const results = await connectRepeated();

      receive({ toolCallCancellation: { ids: [...cancelledIds] } });
      if (answers.length > 0) {
        results.final("first");
      }

      // The host is told about the call it knows, never about the repeat.
      expect(results.cancelled()).toEqual(cancelledConsults);
      expect(sent()).toEqual([...INTERIMS, ...answers]);
    },
  );

  it.each([
    ["the first call", ["first"], ["first"], [["repeated", "WHEN_IDLE", undefined]]],
    ["the repeat", ["repeated"], [], [["first", "WHEN_IDLE", undefined]]],
    ["both calls", ["first", "repeated"], ["first"], []],
    [
      "no call",
      [],
      [],
      [
        ["first", "WHEN_IDLE", undefined],
        ["repeated", "WHEN_IDLE", undefined],
      ],
    ],
  ] as const)(
    "keeps an answer that waits for a reconnect speakable when the provider cancels %s",
    async (_case, cancelledIds, cancelledConsults, answers) => {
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

      receive({ toolCallCancellation: { ids: [...cancelledIds] } });
      receive({ setupComplete: {} });

      // The host is told about the call it knows, never about the repeat.
      expect(results.cancelled()).toEqual(cancelledConsults);
      expect(sent()).toEqual([...INTERIMS, ...answers]);
    },
  );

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
