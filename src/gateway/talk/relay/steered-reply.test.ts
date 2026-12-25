import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../../shared/run-failure-notice.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import {
  createIdleRelayProvider,
  ensureActiveRelayTurnId,
  makeRelayTransport,
} from "./index.test-support.js";
import {
  cancelTalkRealtimeRelayTurn,
  followSteeredTalkConsult,
  submitTalkRealtimeRelayToolResult,
} from "./operations.js";
import type { RelayAgentRunRegistration, RelaySession } from "./state.js";

vi.mock(import("../../../talk/client-voice-session.js"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveClientVoiceRunBinding: vi.fn(),
}));

const LATER_PREFIX = "OpenClaw sent this while it is still working.";
const PLAYBACK_MS = 1_000;

describe("steered realtime relay consults", () => {
  const createRelay = useRelayFixtures();
  let request: Parameters<RealtimeVoiceProviderPlugin["createBridge"]>[0];
  let bridge: ReturnType<typeof createBridge>;
  let relay: RelaySession;
  let runId: string;
  let runs = 0;

  function createBridge() {
    return makeRelayTransport({
      sendUserMessage: vi.fn<(text: string) => void>(),
      supportsToolResultSuppression: true,
    });
  }

  beforeEach(async () => {
    vi.useFakeTimers();
    runId = `active-run-${++runs}`;
    bridge = createBridge();
    const provider = createIdleRelayProvider((input) => {
      request = input;
      return bridge;
    });
    ({ relay } = await createRelay({ provider }));
    voiceBound(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function voiceBound(bound: boolean) {
    vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(
      bound ? ({ voiceSessionId: relay.id } as never) : undefined,
    );
  }

  function startConsult(callId: string, consultRunId = `run-${callId}`) {
    ensureActiveRelayTurnId(relay.id);
    request.onToolCall?.({
      itemId: `item-${callId}`,
      callId,
      name: "openclaw_agent_consult",
      args: { question: callId },
    });
    relay.activeAgentToolCalls.set(callId, {
      run: { runId: consultRunId, sessionKey: "agent:main:main" },
    } as RelayAgentRunRegistration);
  }

  function steer(callId: string) {
    startConsult(callId);
    followSteeredTalkConsult({
      connId: relay.connId,
      consultRunId: `run-${callId}`,
      steeredRunId: runId,
    });
  }

  function emit(stream: string, data: Record<string, unknown>) {
    emitAgentEvent({ runId, stream, data });
  }

  function reply(text: string) {
    emit("assistant", { text, delta: text, itemId: text });
    emit("tool", { phase: "start", name: "exec" });
  }

  async function end(data: Record<string, unknown> = { phase: "end" }) {
    emit("lifecycle", data);
    await vi.advanceTimersByTimeAsync(0);
  }

  function submit(callId: string, result: unknown) {
    void submitTalkRealtimeRelayToolResult({
      relaySessionId: relay.id,
      connId: relay.connId,
      callId,
      result,
    });
  }

  async function playResponse() {
    request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
    request.onResponseDone?.({ status: "completed" });
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
  }

  const results = () =>
    bridge.submitToolResult.mock.calls.map(([callId, result, options]) => [
      callId,
      result,
      ...(options ? [options] : []),
    ]);
  const laterTexts = () =>
    bridge.sendUserMessage.mock.calls.map(([text]) => {
      expect(text).toContain(LATER_PREFIX);
      return text.split("\n").at(-1);
    });
  const relayErrors = () =>
    relay.harness.talk.recentEvents
      .filter(({ type }) => type === "session.error")
      .map(({ payload }) => (payload as { message: string }).message);
  const delivered = expect.objectContaining({ status: "already_delivered" });
  const silent = { suppressResponse: true };

  it("answers the consult, then speaks later replies and the closing message in turn", async () => {
    startConsult("first");
    steer("second");
    submit("second", { result: "" });
    expect(results()).toEqual([]);

    reply("The answer");
    expect(results()).toEqual([["second", { result: "The answer" }]]);
    reply("Halfway done");
    await vi.advanceTimersByTimeAsync(500);
    expect(laterTexts()).toEqual([]);

    await playResponse();
    expect(laterTexts()).toEqual(["Halfway done"]);
    emit("assistant", { text: "All done", delta: "All done", itemId: "closing" });
    await end();
    submit("first", { result: "All done" });
    await vi.advanceTimersByTimeAsync(500);
    expect(results()).toHaveLength(1);

    await playResponse();
    expect(results().slice(1)).toEqual([["first", { result: "All done" }]]);
    expect(laterTexts()).toEqual(["Halfway done"]);
    expect(relay.steeredReplies.size).toBe(0);
  });

  it("gives the reply to the newest of several consults steered into one run", async () => {
    steer("second");
    steer("third");
    reply("The answer");
    expect(results()).toEqual([
      ["second", delivered, silent],
      ["third", { result: "The answer" }],
    ]);
  });

  it("starts at the paragraph that begins after the steer", () => {
    steer("second");
    emit("assistant", { text: "Before.\n\nThe", delta: "\n\nThe" });
    emit("assistant", { text: "Before.\n\nThe answer", delta: " answer" });
    emit("tool", { phase: "start", name: "exec" });
    expect(results()).toEqual([["second", { result: "The answer" }]]);
  });

  it.each([
    [{ text: "Checking the disk", delta: " disk" }],
    [{ text: "Checking the disk", delta: " disk" }, { completedText: "Checking the disk" }],
    [{ completedText: "Checking the disk" }],
  ])("leaves out a reply that had begun before the steer (%j)", (...events) => {
    steer("second");
    for (const event of events) {
      emit("assistant", event);
    }
    emit("tool", { phase: "start", name: "exec" });
    expect(results()).toEqual([]);
    reply("The answer");
    expect(results()).toEqual([["second", { result: "The answer" }]]);
  });

  it("keeps a waiting answer with the consult it was written for", async () => {
    steer("second");
    request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
    request.onResponseDone?.({ status: "completed" });
    reply("The answer");
    steer("third");
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual([["second", { result: "The answer" }]]);
    reply("The other answer");
    await playResponse();
    expect(results().slice(1)).toEqual([["third", { result: "The other answer" }]]);
  });

  it("speaks completed CLI replies and preambles once", async () => {
    steer("second");
    emit("assistant", { text: "The answer", delta: "The answer" });
    emit("assistant", { completedText: "The answer" });
    emit("item", { kind: "preamble", phase: "end", progressText: "Checking the rest" });
    await playResponse();
    expect(results()).toEqual([["second", { result: "The answer" }]]);
    expect(laterTexts()).toEqual(["Checking the rest"]);
  });

  it.each([
    { bound: true, expected: [["second", delivered, silent]] },
    { bound: false, expected: [["second", { result: "Final text" }]] },
  ])("leaves the final text to the run's own consult (%j)", async ({ bound, expected }) => {
    voiceBound(bound);
    steer("second");
    emit("assistant", { text: "Final text", delta: "Final text" });
    await end();
    await playResponse();
    expect(results()).toEqual(expected);
  });

  it("reports a failed run when no other consult does", async () => {
    voiceBound(false);
    steer("second");
    await end({ phase: "error", error: "boom", executionSettled: true });
    expect(results()).toEqual([["second", { error: RUN_FAILURE_FALLBACK_SUMMARY }]]);
  });

  it("reports a failed run instead of an answer that was still waiting", async () => {
    voiceBound(false);
    steer("second");
    request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
    request.onResponseDone?.({ status: "completed" });
    reply("The answer");
    await end({ phase: "error", error: "boom", executionSettled: true });
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual([["second", { error: RUN_FAILURE_FALLBACK_SUMMARY }]]);
  });

  it("tells the client when a waiting closing message can't be submitted", async () => {
    startConsult("first");
    steer("second");
    reply("The answer");
    submit("first", { result: "All done" });
    bridge.submitToolResult.mockImplementation(() => {
      throw new Error("provider rejected");
    });
    await playResponse();
    expect(relayErrors()).toEqual(["Realtime provider error."]);
  });

  it("drops waiting replies when the run is aborted", async () => {
    steer("second");
    reply("The answer");
    reply("Halfway done");
    steer("third");
    await end({ phase: "end", aborted: true, stopReason: "stop" });
    await playResponse();
    expect(laterTexts()).toEqual([]);
    expect(results().slice(1)).toEqual([
      ["third", expect.objectContaining({ status: "cancelled" }), silent],
    ]);
  });

  it("stops following when the turn is cancelled", async () => {
    steer("second");
    reply("The answer");
    reply("Halfway done");
    void cancelTalkRealtimeRelayTurn({ relaySessionId: relay.id, connId: relay.connId });
    request.onResponseDone?.({ status: "cancelled" });
    reply("Never spoken");
    await vi.advanceTimersByTimeAsync(20_000);
    expect(results()).toHaveLength(1);
    expect(laterTexts()).toEqual([]);
    expect(relay.steeredReplies.size).toBe(0);
  });

  it("joins replies that arrive faster than they can be spoken", async () => {
    steer("second");
    const long = "word ".repeat(359).trim();
    for (const text of ["one", "two", "three", "four", long]) {
      reply(text);
    }
    await playResponse();
    await playResponse();
    expect(results()).toEqual([["second", { result: "one" }]]);
    const texts = bridge.sendUserMessage.mock.calls.map(([text]) => text);
    expect(texts).toEqual([
      expect.stringContaining("two\n\nthree\n\nfour"),
      expect.stringContaining(long),
    ]);
  });

  describe("closing message", () => {
    beforeEach(() => {
      startConsult("first", runId);
      steer("second");
    });

    const closing = () => results().filter(([callId]) => callId === "first");

    it("leaves out replies that were heard", async () => {
      reply("The answer");
      await playResponse();
      reply("Halfway done");
      await playResponse();
      await end();
      submit("first", { result: "Before\n\nThe answer\n\nHalfway done\n\nAll done" });
      expect(closing()).toEqual([["first", { result: "Before\n\nAll done" }]]);
    });

    it("keeps a reply that was interrupted", async () => {
      reply("The answer");
      request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
      request.onClearAudio("barge-in");
      await end();
      submit("first", { text: "The answer\n\nAll done" });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(closing()).toEqual([["first", { text: "The answer\n\nAll done" }]]);
    });

    it("keeps a reply that produced no audio", async () => {
      reply("The answer");
      await end();
      submit("first", { result: "The answer" });
      await vi.advanceTimersByTimeAsync(20_000);
      expect(closing()).toEqual([["first", { result: "The answer" }]]);
    });

    it("keeps a reply that was too long to be spoken in full", async () => {
      const long = "word ".repeat(400).trim();
      reply(long);
      await playResponse();
      await end();
      submit("first", { result: long });
      expect(closing()).toEqual([["first", { result: long }]]);
    });

    it("closes silently when everything was heard", async () => {
      reply("The answer");
      await playResponse();
      await end();
      submit("first", { result: "The answer" });
      expect(closing()).toEqual([["first", delivered, silent]]);
    });
  });

  it("submits results directly when nothing was steered", async () => {
    startConsult("first");
    request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
    submit("first", { result: "Done" });
    expect(results()).toEqual([["first", { result: "Done" }]]);
  });
});
