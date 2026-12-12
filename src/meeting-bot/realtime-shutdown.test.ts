import { setImmediate } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../config/sessions/types.js";
import type { PluginRuntime } from "../plugins/runtime/types.js";
import type {
  RealtimeTranscriptionProviderPlugin,
  RealtimeVoiceProviderPlugin,
} from "../plugins/types.js";
import { createDeferredCore } from "../shared/deferred.js";
import { convertPcmToMulaw8k, resamplePcm } from "../talk/audio-codec.js";
import { makeBridge } from "../talk/session-runtime.test-support.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { createMeetingRealtimeEngineBindings } from "./agent-consult.js";
import { TEST_MEETING_PLATFORM_METADATA } from "./observation-provenance.test-support.js";
import { startMeetingAgentRealtimeEngine } from "./realtime-agent-engine.js";
import * as audioFormat from "./realtime-audio-format.js";
import type { MeetingRealtimeAudioTransport } from "./realtime-audio-transport.js";
import { startMeetingRealtimeEngine } from "./realtime-engine.js";

type AgentTurnParams = Parameters<PluginRuntime["agent"]["runCommandFromIngress"]>[0];

let state: OpenClawTestState;
const spokenResult = {
  success: true,
  audioBuffer: Buffer.from([1, 0, 2, 0]),
  sampleRate: 24_000,
  outputFormat: "pcm16",
};

async function createFixture(
  engine: "transcription" | "voice" = "transcription",
  inputAudioIsolated = false,
  providerConfig: { audioFormat?: string } = {},
) {
  const sessionKey = "agent:main:subagent:test-meeting:meeting-1";
  let entry: SessionEntry = { sessionId: "synthetic-consult", updatedAt: 1 };
  // Meeting consults run as agent turns of the consult session.
  const runAgentTurn = vi.fn(async (_params: AgentTurnParams) => ({
    payloads: [{ text: "The synthetic answer." }],
    meta: {},
  }));
  const textToSpeechTelephony = vi.fn(async () => spokenResult);
  const runtime = {
    agent: {
      resolveAgentDir: () => state.statePath("agent"),
      resolveAgentWorkspaceDir: () => state.statePath("workspace"),
      ensureAgentWorkspace: async () => {},
      resolveAgentTimeoutMs: () => 30_000,
      session: {
        resolveStorePath: () => state.statePath("sessions.json"),
        getSessionEntry: ({ sessionKey: key }: { sessionKey: string }) =>
          key === sessionKey ? entry : undefined,
        getSessionEntryAsync: async ({ sessionKey: key }: { sessionKey: string }) =>
          key === sessionKey ? entry : undefined,
        prepareSessionEntryPatch: async ({
          prepare,
          authority,
        }: Parameters<PluginRuntime["agent"]["session"]["prepareSessionEntryPatch"]>[0]) => {
          const patch = await prepare(entry, { existingEntry: entry });
          if (authority?.kind === "host") {
            authority.assertCurrent();
          }
          entry = { ...entry, ...patch };
          return entry;
        },
      },
      runCommandFromIngress: runAgentTurn,
    },
    tts: { textToSpeechTelephony },
  } as unknown as PluginRuntime;
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const bindings = createMeetingRealtimeEngineBindings({
    platform: TEST_MEETING_PLATFORM_METADATA,
    config: { realtime: { toolPolicy: "safe-read-only" } },
    fullConfig: {},
    runtime,
    logger,
  });
  let fatal = () => {};
  let transcript = (_text: string) => {};
  let providerError = (_error: Error, _details?: { terminal: true }) => {};
  let inputAudio = (_audio: Buffer) => {};
  const sendAudio = vi.fn<(audio: Buffer) => void>();
  const closeProvider = vi.fn();
  const drainInput = vi.fn<() => Buffer | undefined>();
  const disposed = createDeferredCore();
  const sendUserMessage = vi.fn();
  const transport = {
    inputAudioIsolated,
    drainInput,
    onFatal: (handler) => {
      fatal = handler;
    },
    startInput: (handler) => {
      inputAudio = handler;
    },
    beginOutput: vi.fn(),
    stop: vi.fn(async () => {}),
    dispose: vi.fn(async () => {
      disposed.resolve();
    }),
    clearOutput: vi.fn(async () => {}),
    writeOutput: vi.fn(async (_audio: Buffer) => {}),
  } satisfies MeetingRealtimeAudioTransport;
  const common = {
    config: {
      chrome: { audioFormat: "pcm16-24khz" as const },
      realtime: { strategy: "agent", provider: "test", providers: { test: providerConfig } },
    },
    fullConfig: {},
    runtime,
    ...bindings,
    meetingSessionId: "meeting-1",
    // A different requester agent naturally uses the existing isolated consult branch.
    requesterSessionKey: "agent:requester:main",
    logger,
    transport,
  };
  const providerMetadata = { id: "test", label: "Test", isConfigured: () => true };
  let handle;
  if (engine === "transcription") {
    const provider: RealtimeTranscriptionProviderPlugin = {
      ...providerMetadata,
      createSession: (request) => {
        transcript = (text) => request.onTranscript?.(text);
        providerError = (error, details) => request.onError?.(error, details);
        return {
          connect: async () => {},
          sendAudio,
          close: closeProvider,
          isConnected: () => true,
        };
      },
    };
    handle = await startMeetingAgentRealtimeEngine({ ...common, providers: [provider] });
  } else {
    const provider: RealtimeVoiceProviderPlugin = {
      ...providerMetadata,
      createBridge: (request) => {
        transcript = (text) => request.onTranscript?.("user", text, true);
        return makeBridge({
          connect: async () => {
            request.onReady?.();
          },
          triggerGreeting: undefined,
          sendUserMessage,
          sendAudio,
          close: closeProvider,
        });
      },
    };
    handle = await startMeetingRealtimeEngine({ ...common, providers: [provider] });
  }
  return {
    handle,
    runAgentTurn,
    textToSpeechTelephony,
    writeOutput: transport.writeOutput,
    sendUserMessage,
    logger,
    transcript: (text: string) => transcript(text),
    providerError: (error: Error, details?: { terminal: true }) => providerError(error, details),
    inputAudio: (audio: Buffer) => inputAudio(audio),
    sendAudio,
    closeProvider,
    drainInput,
    stop: async (kind: "stop" | "fatal") => {
      if (kind === "fatal") {
        fatal();
        await disposed.promise;
        await setImmediate();
      } else {
        await handle.stop();
      }
    },
    eventTypes: () => handle.getHealth().recentTalkEvents.map((event) => event.type),
  };
}

describe("meeting shutdown", () => {
  beforeEach(async () => {
    state = await createOpenClawTestState({
      label: "meeting-shutdown",
      layout: "state-only",
      scenario: "minimal",
    });
    vi.useFakeTimers();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await state.cleanup();
  });

  it("keeps transcribing through provider errors until the provider session stops", async () => {
    const fixture = await createFixture();
    fixture.providerError(new Error("Unexpected server response: 503"));
    await setImmediate();

    expect(fixture.closeProvider).not.toHaveBeenCalled();
    expect(fixture.eventTypes()).not.toContain("session.error");

    fixture.providerError(new Error("reconnect limit reached"), { terminal: true });
    await setImmediate();

    expect(fixture.eventTypes()).toContain("session.error");
    expect(fixture.closeProvider).toHaveBeenCalledOnce();
  });

  it.each([undefined, "pcm_8000"])("drains split capture as %s", async (format) => {
    const fixture = await createFixture("transcription", false, { audioFormat: format });
    const pcm = Buffer.alloc(384 * 2);
    for (let i = 0; i < 384; i++) {
      pcm.writeInt16LE(((i % 32) - 16) * 700, i * 2);
    }
    try {
      fixture.inputAudio(pcm.subarray(0, 1));
      fixture.inputAudio(pcm.subarray(1, 256));
      fixture.inputAudio(pcm.subarray(256, 512));
      fixture.inputAudio(pcm.subarray(512));
    } finally {
      await fixture.handle.stop();
    }
    fixture.inputAudio(pcm);
    await fixture.handle.stop();
    expect(Buffer.concat(fixture.sendAudio.mock.calls.map(([audio]) => audio))).toEqual(
      format === "pcm_8000" ? resamplePcm(pcm, 24_000, 8_000) : convertPcmToMulaw8k(pcm, 24_000),
    );
    expect(fixture.closeProvider).toHaveBeenCalledOnce();
    expect(fixture.sendAudio.mock.invocationCallOrder.at(-1)).toBeLessThan(
      fixture.closeProvider.mock.invocationCallOrder[0]!,
    );
  });

  it("delivers buffered capture to the voice provider before closing it", async () => {
    const fixture = await createFixture("voice");
    const tail = Buffer.from([0x31, 0x25]);
    fixture.drainInput.mockReturnValue(tail);
    await fixture.handle.stop();
    fixture.inputAudio(Buffer.from([0xff]));
    await fixture.handle.stop();
    expect(fixture.sendAudio.mock.calls).toEqual([[tail]]);
    expect(fixture.sendAudio).toHaveBeenCalledBefore(fixture.closeProvider);
  });

  it.each([true, false])(
    "admits participant audio and repeated words during TTS only when input is isolated=%s",
    async (isolated) => {
      const fixture = await createFixture("transcription", isolated);
      const playback = createDeferredCore();
      const playbackStarted = createDeferredCore();
      const secondRunStarted = createDeferredCore();
      const answer = "The synthetic project is ready.";
      fixture.runAgentTurn
        .mockResolvedValueOnce({ payloads: [{ text: answer }], meta: {} })
        .mockImplementationOnce(async () => {
          secondRunStarted.resolve();
          return { payloads: [{ text: "Acknowledged." }], meta: {} };
        });
      fixture.writeOutput.mockImplementationOnce(() => {
        playbackStarted.resolve();
        return playback.promise;
      });
      try {
        fixture.transcript("Please give me a project status update.");
        await vi.advanceTimersByTimeAsync(900);
        await playbackStarted.promise;
        expect(fixture.runAgentTurn).toHaveBeenCalledOnce();
        expect(fixture.writeOutput).toHaveBeenCalledOnce();
        fixture.inputAudio(Buffer.alloc(960, 1));
        fixture.transcript(answer);
        await vi.advanceTimersByTimeAsync(900);
        expect(fixture.sendAudio).toHaveBeenCalledTimes(isolated ? 1 : 0);
        if (isolated) {
          await secondRunStarted.promise;
        }
        expect(fixture.runAgentTurn).toHaveBeenCalledTimes(isolated ? 2 : 1);
        expect(fixture.handle.getHealth().suppressedInputBytes).toBe(isolated ? 0 : 960);
      } finally {
        playback.resolve();
        await fixture.handle.stop();
      }
    },
  );

  it.each(["transcription", "voice"] as const)(
    "delivers a completed %s consult once",
    async (engine) => {
      const fixture = await createFixture(engine);
      const delivered = createDeferredCore();
      fixture.textToSpeechTelephony.mockImplementation(async () => {
        delivered.resolve();
        return spokenResult;
      });
      fixture.sendUserMessage.mockImplementation(() => {
        delivered.resolve();
      });
      try {
        fixture.transcript("Please answer this meeting question.");
        await vi.advanceTimersByTimeAsync(900);
        await delivered.promise;
        await setImmediate();
        expect(fixture.runAgentTurn).toHaveBeenCalledOnce();
        const run = fixture.runAgentTurn.mock.calls[0]?.[0];
        expect(run?.abortSignal?.aborted).toBe(false);
        expect(
          engine === "transcription" ? fixture.textToSpeechTelephony : fixture.sendUserMessage,
        ).toHaveBeenCalledOnce();
        await fixture.handle.stop();
        expect(run?.abortSignal?.aborted).toBe(false);
      } finally {
        await fixture.handle.stop();
      }
    },
  );

  it.each([
    ["transcription", "stop"],
    ["voice", "fatal"],
  ] as const)("cancels the generic agent run from %s %s", async (engine, shutdown) => {
    const fixture = await createFixture(engine);
    const started = createDeferredCore<AgentTurnParams>();
    const settled = createDeferredCore();
    const result = createDeferredCore<Awaited<ReturnType<typeof fixture.runAgentTurn>>>();
    fixture.runAgentTurn.mockImplementationOnce((params) => {
      const abort = () => {
        result.reject(params.abortSignal?.reason);
      };
      params.abortSignal?.addEventListener("abort", abort, { once: true });
      started.resolve(params);
      return result.promise.finally(() => {
        params.abortSignal?.removeEventListener("abort", abort);
        settled.resolve();
      });
    });
    try {
      fixture.transcript("Please check this for the meeting.");
      await vi.advanceTimersByTimeAsync(900);
      const run = await started.promise;
      const aborted = vi.fn();
      run.abortSignal?.addEventListener("abort", aborted, { once: true });
      expect(run.abortSignal?.aborted).toBe(false);
      await fixture.stop(shutdown);
      expect(run.abortSignal?.aborted).toBe(true);
      expect(aborted).toHaveBeenCalledOnce();
      await settled.promise;
      await setImmediate();
      expect(fixture.textToSpeechTelephony).not.toHaveBeenCalled();
      expect(fixture.sendUserMessage).not.toHaveBeenCalled();
    } finally {
      result.resolve({ payloads: [], meta: {} });
      await fixture.handle.stop();
      await setImmediate();
    }
  });

  it.each([
    ["tts", "resolve", "stop"],
    ["tts", "reject", "stop"],
    ["sink", "resolve", "fatal"],
    ["sink", "reject", "fatal"],
  ] as const)("seals %s spans before %s settles after %s", async (stage, settlement, shutdown) => {
    const fixture = await createFixture();
    const synthesis = createDeferredCore<typeof spokenResult>();
    const sink = createDeferredCore();
    const conversion = vi.spyOn(audioFormat, "convertMeetingTtsAudioForBridge");
    fixture.textToSpeechTelephony.mockReturnValueOnce(synthesis.promise);
    fixture.writeOutput.mockReturnValueOnce(sink.promise);
    try {
      fixture.handle.speak("A synthetic spoken answer.");
      await setImmediate();
      if (stage === "sink") {
        synthesis.resolve(spokenResult);
        await setImmediate();
        expect(fixture.writeOutput).toHaveBeenCalledOnce();
      }
      await fixture.stop(shutdown);
      const ended = fixture.eventTypes();
      expect
        .soft(ended.slice(stage === "sink" ? -3 : -2))
        .toEqual([
          ...(stage === "sink" ? ["output.audio.done"] : []),
          "turn.ended",
          "session.closed",
        ]);
      const conversions = conversion.mock.calls.length;
      const writes = fixture.writeOutput.mock.calls.length;
      const warnings = fixture.logger.warn.mock.calls.length;
      const pending = stage === "tts" ? synthesis : sink;
      if (settlement === "reject") {
        pending.reject(new Error("late failure"));
      } else if (stage === "tts") {
        synthesis.resolve(spokenResult);
      } else {
        sink.resolve();
      }
      await setImmediate();
      expect.soft(fixture.eventTypes()).toEqual(ended);
      expect.soft(conversion).toHaveBeenCalledTimes(conversions);
      expect.soft(fixture.writeOutput).toHaveBeenCalledTimes(writes);
      expect.soft(fixture.logger.warn).toHaveBeenCalledTimes(warnings);
    } finally {
      synthesis.resolve(spokenResult);
      sink.resolve();
      await fixture.handle.stop();
      await setImmediate();
    }
  });

  it.each(["tts failure", "sink failure"] as const)(
    "preserves active speech completion for %s",
    async (outcome) => {
      const fixture = await createFixture();
      let eventsAtWarning: string[] | undefined;
      fixture.logger.warn.mockImplementation(() => {
        eventsAtWarning = fixture.eventTypes();
      });
      if (outcome === "tts failure") {
        fixture.textToSpeechTelephony.mockRejectedValueOnce(new Error("active synthesis failed"));
      } else if (outcome === "sink failure") {
        fixture.writeOutput.mockRejectedValueOnce(new Error("active sink failed"));
      }
      try {
        fixture.handle.speak("A synthetic answer.");
        await setImmediate();
        expect(fixture.eventTypes()).toEqual([
          "session.started",
          "session.ready",
          "turn.started",
          "output.text.done",
          ...(outcome === "tts failure"
            ? []
            : ["output.audio.started", "output.audio.delta", "output.audio.done"]),
          "turn.ended",
        ]);
        expect(fixture.logger.warn).toHaveBeenCalledOnce();
        expect(eventsAtWarning).toEqual(fixture.eventTypes());
        await fixture.handle.stop();
        expect(fixture.eventTypes().slice(-2)).toEqual(["turn.ended", "session.closed"]);
      } finally {
        await fixture.handle.stop();
      }
    },
  );
});
