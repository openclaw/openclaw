// @vitest-environment jsdom

// Regression tests for full-duplex barge-in in the split (STT-TTS) Talk transport:
// the microphone stays armed during assistant playback, genuine speech interrupts
// playback, the interruption is captured and answered, and cancelled audio cannot
// repopulate the playback queue.

import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { GatewayBrowserClient, GatewayEventFrame } from "../../../api/gateway.ts";
import type { GatewaySpeechPlayback } from "../../../lib/speech-playback.ts";
import type { RealtimeTalkCallbacks } from "./shared.ts";
import { SplitTalkTransport } from "./split.ts";

type FakeDictation = {
  callbacks: {
    onReady: () => void;
    onError: (message: string, preservesText: boolean) => void;
    onTranscriptChange: () => void;
    onLevel?: (level: number) => void;
    onSilence?: () => void;
  };
  options: { sessionKey?: string; inputDeviceId?: string; silenceTimeoutMs?: number };
  started: boolean;
  finished: boolean;
  cancelled: boolean;
  finishText: string;
};

const registry = vi.hoisted(() => ({
  created: [] as FakeDictation[],
  failStart: false,
}));

vi.mock("../composer-dictation-session.ts", () => ({
  ComposerDictationSession: class {
    callbacks: FakeDictation["callbacks"];
    options: FakeDictation["options"];
    started = false;
    finished = false;
    cancelled = false;
    finishText = "";
    constructor(
      _client: unknown,
      callbacks: FakeDictation["callbacks"],
      options: FakeDictation["options"],
    ) {
      this.callbacks = callbacks;
      this.options = options;
      registry.created.push(this as unknown as FakeDictation);
    }
    async start(): Promise<void> {
      if (registry.failStart) {
        registry.failStart = false;
        throw new Error("barge capture unavailable");
      }
      this.started = true;
      this.callbacks.onReady();
    }
    async finish(): Promise<string> {
      this.finished = true;
      return this.finishText;
    }
    async cancel(): Promise<void> {
      this.cancelled = true;
    }
    hasEchoCancellation(): boolean {
      return true;
    }
  },
}));

const sessionKey = "agent:test:main";
const originalQuestion = "Original question";

function createHarness() {
  const listeners = new Set<(event: GatewayEventFrame) => void>();
  const request = vi.fn(async (_method: string, _params?: unknown) => ({}));
  const client = {
    connected: true,
    request,
    addEventListener: (listener: (event: GatewayEventFrame) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as GatewayBrowserClient;
  const sendMessage = vi.fn(async (_message: string, _runId: string) => ({
    runId: `run-${sendMessage.mock.calls.length}`,
    status: "started" as const,
  }));
  const isCurrentGuards: Array<() => boolean> = [];
  const playback = {
    stop: vi.fn(),
    speak: vi.fn(async (...args: unknown[]) => {
      isCurrentGuards.push(args[3] as () => boolean);
    }),
  } as unknown as GatewaySpeechPlayback;
  const onStatus = vi.fn();
  const onInputLevel = vi.fn();
  const callbacks: RealtimeTalkCallbacks = {
    onStatus,
    onInputLevel,
    onVideoCapability: vi.fn(),
  };
  const transport = new SplitTalkTransport(client, sessionKey, callbacks, {
    silenceTimeoutMs: 100,
    speechMethod: "tts.speak",
    sendMessage,
    playback,
  });
  const settle = () => vi.advanceTimersByTimeAsync(0);
  // Drives the transport through its first utterance into reply playback, where the
  // barge-in capture becomes active. Returns the barge capture.
  const beginReply = async () => {
    await transport.start();
    const main = expectDefined(registry.created[0], "main capture");
    main.finishText = originalQuestion;
    main.callbacks.onSilence?.();
    await settle();
    return expectDefined(registry.created[1], "barge-in capture");
  };
  return {
    transport,
    request,
    sendMessage,
    playback,
    onStatus,
    onInputLevel,
    isCurrentGuards,
    settle,
    beginReply,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  registry.created.length = 0;
  registry.failStart = false;
});

afterEach(() => {
  for (const session of registry.created.splice(0)) {
    session.cancelled = true;
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("interrupts playback on two consecutive hits and aborts only the current run", async () => {
  const h = createHarness();
  const barge = await h.beginReply();
  barge.callbacks.onLevel?.(0.5);
  barge.callbacks.onLevel?.(0.5);
  expect(h.playback.stop).toHaveBeenCalledOnce();
  expect(h.request).toHaveBeenCalledWith("chat.abort", { sessionKey, runId: "run-1" });
  expect(h.onStatus).toHaveBeenLastCalledWith("listening");
  await h.settle();
  expect(h.sendMessage).toHaveBeenCalledTimes(1);
});

it("ignores isolated and sub-threshold levels", async () => {
  const h = createHarness();
  const barge = await h.beginReply();
  barge.callbacks.onLevel?.(0.5);
  barge.callbacks.onLevel?.(0.1);
  barge.callbacks.onLevel?.(0.5);
  barge.callbacks.onLevel?.(0.39);
  expect(h.playback.stop).not.toHaveBeenCalled();
  expect(h.request.mock.calls.filter(([method]) => method === "chat.abort")).toHaveLength(0);
  barge.callbacks.onLevel?.(0.4);
  barge.callbacks.onLevel?.(0.4);
  expect(h.playback.stop).toHaveBeenCalledOnce();
});

it("captures the interrupting utterance and answers it", async () => {
  const h = createHarness();
  const barge = await h.beginReply();
  barge.callbacks.onLevel?.(0.5);
  barge.callbacks.onLevel?.(0.5);
  // Let the aborted reply's rejection settle before the interrupting utterance
  // completes (in production onSilence arrives a macrotask later, after the abort
  // microtask chain has resolved while `interrupted` is still true).
  await h.settle();
  barge.finishText = "Actually, ask about the moon.";
  barge.callbacks.onSilence?.();
  await h.settle();
  expect(barge.finished).toBe(true);
  expect(h.sendMessage.mock.calls.map(([message]) => message)).toEqual([
    originalQuestion,
    "Actually, ask about the moon.",
  ]);
  expect(h.onStatus).toHaveBeenLastCalledWith("thinking");
  // The interruption reply arms its own barge capture.
  expect(registry.created).toHaveLength(3);
});

it("closes the playback guard so cancelled audio cannot repopulate", async () => {
  const h = createHarness();
  const barge = await h.beginReply();
  expect(h.isCurrentGuards).toHaveLength(1);
  expect(h.isCurrentGuards[0]?.()).toBe(true);
  barge.callbacks.onLevel?.(0.5);
  barge.callbacks.onLevel?.(0.5);
  await h.settle();
  expect(h.isCurrentGuards[0]?.()).toBe(false);
});

it("contains a barge capture start failure without failing the conversation", async () => {
  const h = createHarness();
  await h.transport.start();
  const main = expectDefined(registry.created[0], "main capture");
  main.finishText = originalQuestion;
  registry.failStart = true;
  main.callbacks.onSilence?.();
  await h.settle();
  expect(expectDefined(registry.created[1], "barge-in capture").started).toBe(false);
  expect(h.sendMessage).toHaveBeenCalledTimes(1);
  expect(h.onStatus.mock.calls.map(([status]) => status)).not.toContain("error");
});

it("cancels the barge capture when talk stops", async () => {
  const h = createHarness();
  const barge = await h.beginReply();
  h.transport.stop();
  expect(barge.cancelled).toBe(true);
  expect(h.playback.stop).toHaveBeenCalledOnce();
});

it("supports repeated interruptions across turns", async () => {
  const h = createHarness();
  await h.beginReply();
  const first = expectDefined(registry.created[1], "first barge capture");
  first.callbacks.onLevel?.(0.5);
  first.callbacks.onLevel?.(0.5);
  await h.settle();
  first.finishText = "First interruption.";
  first.callbacks.onSilence?.();
  await h.settle();
  const second = expectDefined(registry.created[2], "second barge capture");
  second.callbacks.onLevel?.(0.5);
  second.callbacks.onLevel?.(0.5);
  await h.settle();
  expect(h.playback.stop).toHaveBeenCalledTimes(2);
  expect(h.request.mock.calls.filter(([method]) => method === "chat.abort")).toEqual([
    ["chat.abort", { sessionKey, runId: "run-1" }],
    ["chat.abort", { sessionKey, runId: "run-2" }],
  ]);
});

it("forwards barge capture levels to the conversation meter", async () => {
  const h = createHarness();
  const barge = await h.beginReply();
  expect(expectDefined(registry.created[0], "main capture").finished).toBe(true);
  barge.callbacks.onLevel?.(0.2);
  expect(h.onInputLevel).toHaveBeenCalledWith(0.2);
  expect(h.playback.stop).not.toHaveBeenCalled();
});
