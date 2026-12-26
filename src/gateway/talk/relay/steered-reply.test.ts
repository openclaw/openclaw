import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMessageTool } from "../../../agents/tools/message-tool-execution.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { emitSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../../shared/run-failure-notice.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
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
const FAILED = { error: `${RUN_FAILURE_FALLBACK_SUMMARY} Please try again.` };
const PLAYBACK_MS = 1_000;
const LOST_REPLY = "Realtime provider error. You can read the reply in the chat.";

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
    clearRuntimeConfigSnapshot();
  });

  function voiceBound(bound: boolean) {
    vi.mocked(resolveClientVoiceRunBinding).mockReturnValue(
      bound ? ({ voiceSessionId: relay.id } as never) : undefined,
    );
  }

  function startConsult(callId: string) {
    ensureActiveRelayTurnId(relay.id);
    request.onToolCall?.({
      itemId: `item-${callId}`,
      callId,
      name: "openclaw_agent_consult",
      args: { question: callId },
    });
    relay.activeAgentToolCalls.set(callId, {
      run: { runId: `run-${callId}`, sessionKey: "agent:main:main" },
      isCurrent: () => false,
    } as RelayAgentRunRegistration);
  }

  function steer(callId: string) {
    startConsult(callId);
    follow(callId);
  }

  function follow(callId: string) {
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

  function sendClosing(text: string) {
    emit("tool", { phase: "start", name: "message" });
    emitSessionTranscriptUpdate({
      target: { agentId: "main", sessionId: "session", sessionKey: "agent:main:main" },
      runId,
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        openclawDeliveryMirror: { kind: "message-tool-source-reply", final: true },
      },
    });
    emit("tool", { phase: "result", name: "message" });
  }

  async function end(data: Record<string, unknown> = { phase: "end" }) {
    emit("lifecycle", data);
    await vi.advanceTimersByTimeAsync(0);
  }

  function cancelConsult(callId: string) {
    request.onEvent?.({ direction: "server", type: "tool.call.cancelled", itemId: callId });
  }

  async function submit(callId: string, result: unknown) {
    await submitTalkRealtimeRelayToolResult({
      relaySessionId: relay.id,
      connId: relay.connId,
      callId,
      result,
    });
  }

  function keepSpeaking() {
    request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
    request.onResponseDone?.({ status: "completed" });
  }

  /** Gemini Live reports a refused tool result before it throws the same error. */
  function refuseResult(): never {
    const error = new Error("provider rejected");
    request.onError?.(error);
    throw error;
  }

  async function playResponse() {
    keepSpeaking();
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
  }

  const results = () =>
    bridge.submitToolResult.mock.calls.map(([callId, result, options]) => [
      callId,
      result,
      ...(options ? [options] : []),
    ]);
  const laterTextOf = (prompt?: string) => {
    expect(prompt).toContain(LATER_PREFIX);
    return prompt?.split("\n").at(-1);
  };
  const laterTexts = () => bridge.sendUserMessage.mock.calls.map(([text]) => laterTextOf(text));
  const relayErrors = () =>
    relay.harness.talk.recentEvents
      .filter(({ type }) => type === "session.error")
      .map(({ payload }) => (payload as { message: string }).message);
  const delivered = expect.objectContaining({ status: "already_delivered" });
  const silent = { suppressResponse: true };

  it("answers the consult, then speaks later replies and the closing message in turn", async () => {
    startConsult("first");
    steer("second");
    void submit("second", { result: "" });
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
    void submit("first", { result: "All done" });
    await vi.advanceTimersByTimeAsync(500);
    expect(results()).toHaveLength(1);

    await playResponse();
    expect(results().slice(1)).toEqual([["first", { result: "All done" }]]);
    expect(laterTexts()).toEqual(["Halfway done"]);
    expect(relay.steeredReplies.size).toBe(0);
  });

  it("speaks an answer the agent sends with the message tool", async () => {
    vi.useRealTimers();
    await withOpenClawTestState({ layout: "state-only", prefix: "talk-sent-" }, async (state) => {
      const sessionId = "talk-session";
      const agentSessionKey = "agent:main:main";
      const storePath = path.join(state.stateDir, "agents", "main", "sessions", "sessions.json");
      const scope = { agentId: "main", sessionKey: agentSessionKey, sessionId, storePath };
      await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
      const config = { agents: { entries: { main: {} } } };
      setRuntimeConfigSnapshot(config);
      const sendFrom = (sender: string, message: string) =>
        createMessageTool({
          config,
          preparedMessageToolCatalog: { version: 0, channels: [], getChannel: () => undefined },
          currentChannelProvider: "webchat",
          sourceReplyDeliveryMode: "automatic",
          agentSessionKey,
          runSessionKey: agentSessionKey,
          sessionId,
          agentId: "main",
          runId: sender,
        }).execute(`send-${sender}`, { action: "send", message, final: false });

      steer("second");
      await sendFrom("other-run", "Another run's message");
      expect(results()).toEqual([]);
      await sendFrom(runId, "The answer");
      expect(results()).toEqual([["second", { result: "The answer" }]]);
    });
  });

  it("leaves a closing message-tool reply to the consult that started the run", async () => {
    startConsult("first");
    steer("second");
    sendClosing("The answer");
    expect(results()).toEqual([]);
    await end();
    void submit("first", { result: "The answer" });
    await playResponse();
    expect(results()).toEqual([
      ["second", delivered, silent],
      ["first", { result: "The answer" }],
    ]);
    expect(laterTexts()).toEqual([]);
  });

  it("speaks a closing message-tool reply once when no consult started the run", async () => {
    voiceBound(false);
    steer("second");
    sendClosing("The answer");
    emit("assistant", { text: "The answer", delta: "The answer", itemId: "closing" });
    await end();
    await playResponse();
    expect(results()).toEqual([["second", { result: "The answer" }]]);
    expect(laterTexts()).toEqual([]);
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
    keepSpeaking();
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

  it.each([
    [{ error: "boom" }, FAILED.error],
    [{ error: "late", timeoutPhase: "provider", providerStarted: true }, /timed out/],
  ])("reports a failed run when no other consult does (%j)", async (data, error) => {
    voiceBound(false);
    steer("second");
    await end({ phase: "error", executionSettled: true, ...data });
    expect(results()).toEqual([["second", { error: expect.stringMatching(error) }]]);
  });

  it.each([true, false])("sends a rejected answer again at the end (bound: %s)", async (bound) => {
    voiceBound(bound);
    steer("second");
    bridge.submitToolResult.mockImplementationOnce(refuseResult);
    reply("The answer");
    await vi.advanceTimersByTimeAsync(0);
    await end();
    await playResponse();
    const answer = ["second", { result: "The answer" }];
    expect(results()).toEqual([answer, answer]);
    expect(relayErrors()).toEqual([]);
  });

  it("sends a rejected answer to a forced consult again at the end", async () => {
    startConsult("forced");
    const { forcedConsults } = relay.harness;
    forcedConsults.markStarted(forcedConsults.prepare("Which Wi-Fi?", { id: "forced" })!);
    follow("forced");
    bridge.sendUserMessage.mockImplementationOnce(() => {
      throw new Error("provider rejected");
    });
    reply("The answer");
    await end();
    await playResponse();
    const answer = [expect.stringMatching(/\nThe answer$/)];
    expect(bridge.sendUserMessage.mock.calls).toEqual([answer, answer]);
  });

  describe.each([false, true])("after a refused send (forced: %s)", (forced) => {
    const sent = () =>
      forced
        ? bridge.sendUserMessage.mock.calls.map(([text]) => text.split("\n").at(-1))
        : results().map(([, result]) => (result as { result: string }).result);

    function steerSecond() {
      startConsult("second");
      const { forcedConsults } = relay.harness;
      if (forced) {
        forcedConsults.markStarted(forcedConsults.prepare("Which Wi-Fi?", { id: "second" })!);
      }
      follow("second");
    }

    function refuse(times: number) {
      for (let i = 0; i < times; i += 1) {
        if (forced) {
          bridge.sendUserMessage.mockImplementationOnce(() => {
            throw new Error("provider rejected");
          });
        } else {
          bridge.submitToolResult.mockImplementationOnce(refuseResult);
        }
      }
    }

    it("repeats the answer without waiting for audio and keeps later text whole", async () => {
      steerSecond();
      refuse(2);
      const answer = "a".repeat(1_750);
      const progress = "b".repeat(150);
      reply(answer);
      reply(progress);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(sent()).toEqual([answer, answer, answer]);
      expect(relayErrors()).toEqual([]);
      await playResponse();
      expect(laterTextOf(bridge.sendUserMessage.mock.lastCall?.[0])).toBe(progress);
      expect(bridge.sendUserMessage).toHaveBeenCalledTimes(forced ? 4 : 1);
    });

    it("keeps the answer to a later question behind it", async () => {
      steerSecond();
      refuse(1);
      reply("The answer");
      steer("third");
      reply("The third answer");
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sent()).toEqual(["The answer", "The answer"]);
      expect(results().some(([callId]) => callId === "third")).toBe(false);
      await playResponse();
      expect(results().at(-1)).toEqual(["third", { result: "The third answer" }]);
    });

    it("does not repeat it once the run is stopped", async () => {
      steerSecond();
      refuse(1);
      reply("The answer");
      await vi.advanceTimersByTimeAsync(0);
      await end({ phase: "end", aborted: true, stopReason: "stop" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(sent().filter((text) => text === "The answer")).toHaveLength(1);
    });

    it("moves on when the provider keeps refusing, and tries once more at the end", async () => {
      steerSecond();
      refuse(5);
      reply("The answer");
      reply("Checking the rest");
      await vi.advanceTimersByTimeAsync(6_000);
      expect(sent().filter((text) => text === "The answer")).toHaveLength(5);
      expect(laterTextOf(bridge.sendUserMessage.mock.lastCall?.[0])).toBe("Checking the rest");
      await end();
      await playResponse();
      expect(sent().at(-1)).toBe("The answer");
      expect(relayErrors()).toEqual([]);
    });

    it("reports an answer that is still refused at the end", async () => {
      steerSecond();
      refuse(10);
      reply("The answer");
      await vi.advanceTimersByTimeAsync(6_000);
      expect(relayErrors()).toEqual([]);
      await end();
      await vi.advanceTimersByTimeAsync(6_000);
      expect(sent()).toHaveLength(10);
      expect(relayErrors()).toEqual([LOST_REPLY]);
    });

    it("keeps the closing message behind the last recovered answer", async () => {
      startConsult("first");
      steerSecond();
      refuse(5);
      reply("The answer");
      await vi.advanceTimersByTimeAsync(6_000);
      await end();
      expect(sent().at(-1)).toBe("The answer");
      void submit("first", { result: "All done" });
      await vi.advanceTimersByTimeAsync(500);
      expect(results().some(([callId]) => callId === "first")).toBe(false);
      await playResponse();
      expect(results().at(-1)).toEqual(["first", { result: "All done" }]);
    });

    it("speaks recovered answers one after another when the run ends", async () => {
      steerSecond();
      refuse(5);
      reply("The answer");
      await vi.advanceTimersByTimeAsync(6_000);
      bridge.submitToolResult.mockImplementation(refuseResult);
      steer("third");
      reply("The third answer");
      await vi.advanceTimersByTimeAsync(6_000);
      bridge.submitToolResult.mockReset();
      bridge.sendUserMessage.mockClear();
      await end();
      expect(sent()).toEqual(["The answer"]);
      await playResponse();
      expect(results().at(-1)).toEqual(["third", { result: "The third answer" }]);
      expect(relayErrors()).toEqual([]);
    });
  });

  it("repeats refused later text before the text after it", async () => {
    steer("second");
    reply("The answer");
    await playResponse();
    bridge.sendUserMessage.mockImplementationOnce(() => {
      throw new Error("provider rejected");
    });
    reply("Checking the rest");
    reply("Almost done");
    await vi.advanceTimersByTimeAsync(1_500);
    await playResponse();
    expect(laterTexts()).toEqual(["Checking the rest", "Checking the rest", "Almost done"]);
  });

  it("still reports other provider errors while it submits an answer", async () => {
    steer("second");
    bridge.submitToolResult.mockImplementationOnce(() => {
      request.onError?.(new Error("something else"));
    });
    reply("The answer");
    await vi.advanceTimersByTimeAsync(0);
    expect(relayErrors()).toEqual(["Realtime provider error."]);
  });

  it("reports the error when a refused answer ends the connection", async () => {
    steer("second");
    bridge.submitToolResult.mockImplementationOnce(() => {
      const error = new Error("connection lost");
      request.onError?.(error);
      request.onClose?.("error");
      throw error;
    });
    reply("The answer");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(relayErrors()).toEqual(["Realtime provider error."]);
    expect(results()).toHaveLength(1);
  });

  it("drops refused later text when the run fails", async () => {
    voiceBound(false);
    steer("second");
    reply("The answer");
    await playResponse();
    bridge.sendUserMessage.mockImplementationOnce(() => {
      throw new Error("provider rejected");
    });
    reply("Checking the rest");
    await vi.advanceTimersByTimeAsync(0);
    await end({ phase: "error", error: "boom", executionSettled: true });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(laterTexts()).toEqual(["Checking the rest"]);
    expect(relayErrors()).toEqual([]);
  });

  it("answers the newest consult when the provider rejects closing an older one", async () => {
    steer("second");
    steer("third");
    bridge.submitToolResult.mockImplementationOnce(refuseResult);
    reply("The answer");
    await vi.advanceTimersByTimeAsync(0);
    expect(results().slice(1)).toEqual([["third", { result: "The answer" }]]);
    expect(relayErrors()).toEqual([]);
  });

  it.each([
    { bound: true, expected: [["second", FAILED, silent]] },
    { bound: false, expected: [["second", FAILED]] },
  ])("drops an answer that was still waiting when the run fails (%j)", async (testCase) => {
    voiceBound(testCase.bound);
    steer("second");
    keepSpeaking();
    reply("The answer");
    reply("Halfway done");
    await end({ phase: "error", error: "boom", executionSettled: true });
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual(testCase.expected);
    expect(laterTexts()).toEqual([]);
  });

  it("leaves out a waiting answer when its consult is cancelled", async () => {
    steer("second");
    keepSpeaking();
    reply("The answer");
    reply("Halfway done");
    cancelConsult("second");
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual([]);
    expect(bridge.sendUserMessage.mock.calls.slice(1)).toEqual([
      [expect.stringMatching(/\n\nHalfway done$/)],
    ]);
  });

  it("does not give a withdrawn answer to an older question", async () => {
    steer("second");
    steer("third");
    keepSpeaking();
    reply("The answer");
    cancelConsult("third");
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual([]);
    reply("The other answer");
    expect(results()).toEqual([["second", { result: "The other answer" }]]);
  });

  it("gives an older question the reply written while a withdrawn answer waits", async () => {
    steer("second");
    steer("third");
    keepSpeaking();
    reply("The answer");
    cancelConsult("third");
    reply("The other answer");
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual([["second", { result: "The other answer" }]]);
    expect(bridge.sendUserMessage).toHaveBeenCalledOnce();
  });

  it.each([
    ["assistant", { text: "Checking the backup", delta: "Checking the backup", itemId: "open" }],
    ["item", { kind: "preamble", phase: "update", progressText: "Checking the backup" }],
  ])("does not answer a later question with %s text already in progress", async (stream, data) => {
    steer("second");
    reply("The answer");
    await playResponse();
    emit(stream, data);
    steer("third");
    if (stream === "item") {
      emit(stream, { ...data, phase: "end" });
    }
    reply("The other answer");
    await playResponse();
    await playResponse();
    expect(laterTexts()).toEqual(["Checking the backup"]);
    expect(results()).toEqual([
      ["second", { result: "The answer" }],
      ["third", { result: "The other answer" }],
    ]);
  });

  it("waits for a response that has started without audio yet", async () => {
    steer("second");
    request.onResponseDone?.({ status: "completed" });
    request.onEvent?.({ direction: "server", type: "response.created" });
    reply("The answer");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(results()).toEqual([]);
    await playResponse();
    expect(results()).toEqual([["second", { result: "The answer" }]]);
  });

  it("gives the same answer to two separate questions", async () => {
    steer("second");
    reply("Yes.");
    await playResponse();
    steer("third");
    emit("assistant", { text: "Yes.", delta: "Yes.", itemId: "other" });
    emit("tool", { phase: "start", name: "exec" });
    expect(results()).toEqual([
      ["second", { result: "Yes." }],
      ["third", { result: "Yes." }],
    ]);
  });

  it("fails the request when a waiting closing message is rejected", async () => {
    startConsult("first");
    steer("second");
    reply("The answer");
    const submission = expect(submit("first", { result: "All done" })).rejects.toThrow(
      "provider rejected",
    );
    bridge.submitToolResult.mockImplementation(() => {
      throw new Error("provider rejected");
    });
    await playResponse();
    await submission;
    expect(relayErrors()).toEqual([]);
  });

  it("stops waiting for a closing message the provider is slow to take", async () => {
    startConsult("first");
    steer("second");
    reply("The answer");
    request.onAudio(Buffer.alloc(48 * 8_000));
    request.onResponseDone?.({ status: "completed" });
    const submission = submit("first", { result: "All done" });
    let rejectSubmission: (error: Error) => void = () => {};
    bridge.submitToolResult.mockImplementation(
      () =>
        new Promise<void>((_, reject) => {
          rejectSubmission = reject;
        }),
    );
    await vi.advanceTimersByTimeAsync(10_000);
    await submission;
    expect(results().at(-1)).toEqual(["first", { result: "All done" }]);
    rejectSubmission(new Error("provider rejected"));
    await vi.advanceTimersByTimeAsync(0);
    expect(relayErrors()).toEqual([LOST_REPLY]);
  });

  it("reports a rejected closing message after the request stopped waiting", async () => {
    startConsult("first");
    steer("second");
    reply("The answer");
    request.onAudio(Buffer.alloc(48 * 12_000));
    request.onResponseDone?.({ status: "completed" });
    const submission = submit("first", { result: "All done" });
    await vi.advanceTimersByTimeAsync(10_000);
    await submission;
    bridge.submitToolResult.mockImplementation(() => {
      throw new Error("provider rejected");
    });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(relayErrors()).toEqual([LOST_REPLY]);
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

  it("limits the later replies that wait, but not answers or the closing message", async () => {
    voiceBound(false);
    steer("second");
    reply("The answer");
    const long = (index: number) => `${index} ${"word ".repeat(359).trim()}`;
    for (let index = 1; index <= 9; index++) {
      reply(long(index));
    }
    steer("third");
    reply("The other answer");
    emit("assistant", { text: "All done", delta: "All done", itemId: "closing" });
    await end();
    for (let index = 0; index < 8; index++) {
      await playResponse();
    }
    expect(results()).toEqual([
      ["second", { result: "The answer" }],
      ["third", { result: "The other answer\n\nAll done" }],
    ]);
    expect(laterTexts()).toEqual([
      expect.stringMatching(/^1 /),
      expect.stringMatching(/^2 /),
      expect.stringMatching(/^3 /),
      "There are more messages in the chat.",
    ]);
  });

  it("submits results directly when nothing was steered", async () => {
    startConsult("first");
    request.onAudio(Buffer.alloc(48 * PLAYBACK_MS));
    void submit("first", { result: "Done" });
    expect(results()).toEqual([["first", { result: "Done" }]]);
  });
});
