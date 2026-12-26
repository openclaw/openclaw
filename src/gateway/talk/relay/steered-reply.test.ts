import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  claudeBlockStart,
  claudeMessageStart,
  claudeMessageStop,
  claudeTextDelta,
  createClaudeParser,
  joinJsonlFrames,
} from "../../../agents/cli-output.test-helpers.js";
import { cliAssistantItemId } from "../../../agents/cli-runner/assistant-identity.js";
import { createCliEventHandlers } from "../../../agents/cli-runner/execute-events.js";
import {
  buildContext,
  buildToolTracking,
} from "../../../agents/cli-runner/execute-events.tool-result-args.test-support.js";
import { createMessageTool } from "../../../agents/tools/message-tool-execution.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import type { RealtimeVoiceProviderPlugin } from "../../../plugins/types.js";
import { notifySessionRunStopped } from "../../../sessions/session-run-stopped.js";
import { emitSteeredUserInput } from "../../../sessions/steered-input-events.js";
import { emitSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { RUN_FAILURE_FALLBACK_SUMMARY } from "../../../shared/run-failure-notice.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { useRelayFixtures } from "./fixture.test-support.js";
import { buildAlreadyDeliveredToolResult } from "./forced-consults.js";
import {
  createIdleRelayProvider,
  ensureActiveRelayTurnId,
  makeRelayTransport,
} from "./index.test-support.js";
import {
  cancelTalkRealtimeRelayTurn,
  followSteeredTalkConsult,
  stopTalkRealtimeRelaySession,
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
const UNHEARD = { error: "The reply could not be spoken. It is in the chat." };
const unspoken = ({ error }: { error: string }) => ({
  status: "failed",
  message: `${error} The caller is told once. Do not repeat it.`,
});
const ALREADY_DELIVERED = buildAlreadyDeliveredToolResult();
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

  /** Gemini speaks each result at once, also while other calls are open. */
  function speaksEveryResult() {
    Object.assign(bridge, { supportsToolResultSuppression: false });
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
    speaksEveryResult();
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
    await vi.advanceTimersByTimeAsync(0);
    expect(laterTexts()).toEqual(["The answer"]);
    expect(results()).toEqual([
      ["second", delivered, silent],
      ["third", { ...ALREADY_DELIVERED, result: "The answer" }, silent],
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
    [
      { text: "Checking the disk", delta: " disk" },
      { completedText: "Checking the disk", streamedThrough: 17 },
    ],
    [{ completedText: "Checking the disk", streamedThrough: 17 }],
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
    speaksEveryResult();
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

  it.each([
    { bound: true, streamed: true },
    { bound: true, streamed: false },
    { bound: false, streamed: true },
  ])("speaks a completed CLI reply although nothing follows it (%j)", ({ bound, streamed }) => {
    voiceBound(bound);
    steer("second");
    if (streamed) {
      emit("assistant", { text: "The answer", delta: "The answer" });
    }
    emit("assistant", {
      completedText: "The answer",
      ...(streamed ? { streamedThrough: 10 } : {}),
    });
    expect(results()).toEqual([["second", { result: "The answer" }]]);
  });

  function streamCli(commentary = false) {
    const events = createCliEventHandlers({
      context: buildContext(runId),
      toolTracking: buildToolTracking(),
      getRunState: () => ({ failed: false, error: undefined }),
    });
    const parser = createClaudeParser({
      onAssistantDelta: events.emitCliAssistantDelta,
      onCompletedReply: events.emitCliCompletedReply,
      onRepeatedFinalReply: (text) => events.emitCliCompletedReply(text),
      ...(commentary ? { onCommentaryText: events.emitCliCommentaryText } : {}),
    });
    return (...frames: unknown[]) => parser.push(joinJsonlFrames(...frames, ""));
  }
  const interimResult = (result: string) => ({
    type: "result",
    result,
    openclaw_interim_result: true,
  });

  it("leaves the finished CLI reply out of the next one", () => {
    const push = streamCli();
    push(
      claudeMessageStart("first"),
      claudeTextDelta("Disk one is fine"),
      claudeMessageStop(),
      interimResult("Disk one is fine"),
    );
    steer("second");
    push(
      claudeMessageStart("next"),
      claudeTextDelta("Blue Pelican"),
      claudeBlockStart({ type: "tool_use", id: "check", name: "Bash", input: {} }, 1),
    );
    emit("tool", { phase: "start", name: "Bash" });
    expect(results()).toEqual([["second", { result: "Blue Pelican" }]]);
  });

  it.each([false, true])(
    "keeps the next CLI reply open when the finished one is reported late (steered between: %s)",
    async (between) => {
      voiceBound(false);
      const push = streamCli();
      steer("second");
      push(claudeMessageStart("first"), claudeTextDelta("Disk one is fine"), claudeMessageStop());
      if (between) {
        emit("tool", { phase: "start", name: "Bash" });
        steer("third");
      }
      push(claudeMessageStart("next"), claudeTextDelta("Blue"), interimResult("Disk one is fine"));
      expect(bridge.submitToolResult.mock.calls.length + laterTexts().length).toBe(1);
      push(claudeTextDelta(" Pelican"));
      await end();
      await playResponse();
      expect(results()).toEqual([
        ["second", { result: "Disk one is fine" }],
        ...(between ? [["third", { result: "Blue Pelican" }]] : []),
      ]);
      expect(laterTexts()).toEqual(between ? [] : ["Blue Pelican"]);
    },
  );

  it.each([
    { joined: false, finished: "Disk one is fine" },
    { joined: true, finished: "Disk one is fine" },
    { joined: false, finished: "Blue" },
  ])(
    "keeps an open CLI reply whole when one that was never streamed completes (%j)",
    async ({ joined, finished }) => {
      voiceBound(false);
      speaksEveryResult();
      const push = streamCli();
      steer("second");
      push(claudeMessageStart("next"), claudeTextDelta("Blue"));
      if (joined) {
        steer("third");
      }
      push(interimResult(finished), claudeTextDelta(" Pelican"));
      expect(results()).toEqual([["second", { result: finished }]]);
      emit("tool", { phase: "start", name: "Bash" });
      await playResponse();
      expect(laterTexts()).toEqual(["Blue Pelican"]);
      reply("All done");
      await playResponse();
      expect(results().slice(1)).toEqual(joined ? [["third", { result: "All done" }]] : []);
    },
  );

  it.each([
    { streamed: true, last: "Blue Pelican is the guest network", answer: true },
    { streamed: false, last: "Blue Pelican is the guest network", answer: true },
    { streamed: true, last: "Blue Pelican", answer: false },
    { streamed: false, last: "Blue Pelican", answer: false },
    { streamed: true, last: "Disk one is fine\n\nBlue Pelican", answer: false },
  ])(
    "speaks a last CLI reply in full unless it repeats an earlier one (%j)",
    async ({ streamed, last, answer }) => {
      voiceBound(false);
      speaksEveryResult();
      const push = streamCli();
      if (last.startsWith("Disk")) {
        push(claudeMessageStart("disk"), claudeTextDelta("Disk one is fine"), claudeMessageStop());
      }
      steer("second");
      if (streamed) {
        push(claudeMessageStart("first"), claudeTextDelta("Blue Pelican"), claudeMessageStop());
      }
      push(interimResult("Blue Pelican"));
      expect(results()).toEqual([["second", { result: "Blue Pelican" }]]);
      await playResponse();
      steer("third");
      emit("assistant", { text: last, itemId: cliAssistantItemId(runId) });
      await end();
      await playResponse();
      expect(results().slice(1)).toEqual([
        ["third", { result: answer ? last : "OpenClaw finished with no text." }],
      ]);
    },
  );

  it.each([
    { asked: true, first: "Blue Pelican" },
    { asked: true, first: "The network is\n\nBlue Pelican" },
    { asked: false, first: "Blue Pelican" },
    { asked: false, first: "The network is\n\nBlue Pelican" },
    { asked: true, first: "Blue Pelican", progress: "Checking the backup" },
    { asked: false, first: "Blue Pelican", progress: "Checking the backup" },
  ])(
    "gives a last CLI result to the question it answers, even with the same words (%j)",
    async ({ asked, first, progress }) => {
      voiceBound(false);
      speaksEveryResult();
      const push = streamCli();
      steer("second");
      push(claudeMessageStart("first"), claudeTextDelta(first), claudeMessageStop());
      push(interimResult(first));
      await playResponse();
      if (progress) {
        emit("item", { kind: "preamble", phase: "end", progressText: progress });
        await playResponse();
      }
      if (asked) {
        steer("third");
      }
      push({ type: "result", result: "Blue Pelican" });
      emit("assistant", { text: "Blue Pelican", itemId: cliAssistantItemId(runId) });
      await end();
      await playResponse();
      expect(results()).toEqual([
        ["second", { result: first }],
        ...(asked ? [["third", { result: "Blue Pelican" }]] : []),
      ]);
      expect(laterTexts()).toEqual(progress ? [progress] : []);
    },
  );

  it("keeps an open CLI reply whole when an empty result arrives", async () => {
    voiceBound(false);
    const push = streamCli();
    steer("second");
    push(claudeMessageStart("next"), claudeTextDelta("Blue"), interimResult(""));
    expect(results()).toEqual([]);
    push(claudeTextDelta(" Pelican"), claudeMessageStop(), interimResult("Blue Pelican"));
    await playResponse();
    expect(results()).toEqual([["second", { result: "Blue Pelican" }]]);
    expect(laterTexts()).toEqual([]);
  });

  it("speaks a last CLI reply that only shares its ending with the one before", async () => {
    voiceBound(false);
    const push = streamCli();
    steer("second");
    push(interimResult("Backup incomplete."));
    await playResponse();
    push({ type: "result", result: "complete." });
    emit("assistant", { text: "complete.", itemId: cliAssistantItemId(runId) });
    await end();
    await playResponse();
    expect(results()).toEqual([["second", { result: "Backup incomplete." }]]);
    expect(laterTexts()).toEqual(["complete."]);
  });

  it("leaves out an open CLI reply from before the steer when another one completes", () => {
    const push = streamCli();
    push(claudeMessageStart("next"), claudeTextDelta("Blue"));
    steer("second");
    push(interimResult("Disk one is fine"), claudeTextDelta(" Pelican"));
    emit("tool", { phase: "start", name: "Bash" });
    expect(results()).toEqual([["second", { result: "Disk one is fine" }]]);
    expect(laterTexts()).toEqual([]);
  });

  it.each([
    { alone: false, commentary: false },
    { alone: false, commentary: true },
    { alone: true, commentary: false },
    { alone: true, commentary: true },
  ])(
    "tells a late CLI reply from a next one that starts with the same words (%j)",
    async ({ alone, commentary }) => {
      voiceBound(false);
      speaksEveryResult();
      const push = streamCli(commentary);
      if (!alone) {
        steer("second");
      }
      push(claudeMessageStart("first"), claudeTextDelta("Blue Pelican"), claudeMessageStop());
      steer("third");
      push(
        claudeMessageStart("next"),
        claudeTextDelta("Blue Pelican"),
        ...(commentary ? [claudeMessageStop()] : []),
        interimResult("Blue Pelican"),
      );
      const earlier = alone ? [] : [["second", { result: "Blue Pelican" }]];
      expect(results()).toEqual(earlier);
      if (!commentary) {
        push(claudeTextDelta(" is the guest network"));
      }
      await end();
      await playResponse();
      const next = commentary ? "Blue Pelican" : "Blue Pelican is the guest network";
      expect(results()).toEqual([...earlier, ["third", { result: next }]]);
      expect(laterTexts()).toEqual([]);
    },
  );

  it("speaks completed CLI replies and preambles once", async () => {
    steer("second");
    emit("assistant", { text: "The answer", delta: "The answer" });
    emit("assistant", { completedText: "The answer", streamedThrough: 10 });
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

  describe.each([false, true])("after a refused answer (forced: %s)", (forced) => {
    const sent = () =>
      forced
        ? bridge.sendUserMessage.mock.calls.map(([text]) => text.split("\n").at(-1))
        : results().map(([, result]) => (result as { result: string }).result);

    /** Gemini reports a refusal before it throws it. */
    function refuse(): never {
      const error = new Error("provider rejected");
      request.onError?.(error);
      throw error;
    }

    function refuseAnswer() {
      startConsult("second");
      const { forcedConsults } = relay.harness;
      if (forced) {
        forcedConsults.markStarted(forcedConsults.prepare("Which Wi-Fi?", { id: "second" })!);
        bridge.sendUserMessage.mockImplementationOnce(refuse);
      } else {
        bridge.submitToolResult.mockImplementationOnce(refuse);
      }
      follow("second");
      reply("The answer");
    }

    it.each([true, false])(
      "speaks later text at once and says at the end where the answer is (bound: %s)",
      async (bound) => {
        voiceBound(bound);
        refuseAnswer();
        await vi.advanceTimersByTimeAsync(0);
        expect(sent()).toEqual(["The answer"]);
        expect(relayErrors()).toEqual([LOST_REPLY]);
        reply("Checking the rest");
        await vi.advanceTimersByTimeAsync(500);
        expect(laterTextOf(bridge.sendUserMessage.mock.lastCall?.[0])).toBe("Checking the rest");
        await playResponse();
        await end();
        if (forced) {
          expect(sent().at(-1)).toBe(UNHEARD.error);
        } else {
          expect(results().slice(1)).toEqual([["second", UNHEARD]]);
        }
      },
    );

    it("says nothing more about it once the run is stopped", async () => {
      refuseAnswer();
      await vi.advanceTimersByTimeAsync(0);
      const spoken = bridge.sendUserMessage.mock.calls.length;
      await end({ phase: "end", aborted: true, stopReason: "stop" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(bridge.sendUserMessage).toHaveBeenCalledTimes(spoken);
      if (!forced) {
        expect(results().at(-1)?.[2]).toEqual(silent);
      }
    });

    it("keeps the closing message behind the notice", async () => {
      startConsult("first");
      refuseAnswer();
      await end();
      void submit("first", { result: "All done" });
      await vi.advanceTimersByTimeAsync(500);
      expect(results().some(([callId]) => callId === "first")).toBe(false);
      await playResponse();
      expect(results().at(-1)).toEqual(["first", { result: "All done" }]);
    });
  });

  it("still reports another provider error next to a refused answer", async () => {
    steer("second");
    bridge.submitToolResult.mockImplementationOnce(() => {
      request.onError?.(new Error("connection trouble"));
      throw new Error("provider rejected");
    });
    reply("The answer");
    await vi.advanceTimersByTimeAsync(0);
    expect(relayErrors()).toEqual([LOST_REPLY, "Realtime provider error."]);
  });

  it.each([
    { bound: true, suppression: true },
    { bound: false, suppression: true },
    { bound: false, suppression: false },
  ])("records each refused answer and says it once (%j)", async ({ bound, suppression }) => {
    voiceBound(bound);
    Object.assign(bridge, { supportsToolResultSuppression: suppression });
    for (const callId of ["second", "third"]) {
      steer(callId);
      const isMessage = suppression && callId === "third";
      bridge[isMessage ? "sendUserMessage" : "submitToolResult"].mockImplementationOnce(() => {
        throw new Error("provider rejected");
      });
      reply(`Answer to ${callId}`);
      await vi.advanceTimersByTimeAsync(0);
    }
    await end();
    expect(results().slice(suppression ? 1 : 2)).toEqual([
      ["second", unspoken(UNHEARD), ...(suppression ? [silent] : [])],
      ["third", UNHEARD],
    ]);
  });

  it.each([{ refused: false }, { refused: true }])(
    "closes an older consult by what became of the shared answer (%j)",
    async ({ refused }) => {
      voiceBound(false);
      speaksEveryResult();
      steer("second");
      steer("third");
      if (refused) {
        bridge.submitToolResult.mockImplementationOnce(() => {
          throw new Error("provider rejected");
        });
      }
      reply("The answer");
      await playResponse();
      await end();
      expect(results().slice(1)).toEqual(
        refused
          ? [
              ["second", unspoken(UNHEARD)],
              ["third", UNHEARD],
            ]
          : [["second", delivered]],
      );
    },
  );

  it.each([{ refused: false }, { refused: true }])(
    "waits for a slow provider to take the shared answer before closing the rest (%j)",
    async ({ refused }) => {
      voiceBound(false);
      speaksEveryResult();
      steer("second");
      steer("third");
      const answer = Promise.withResolvers<void>();
      bridge.submitToolResult.mockReturnValueOnce(answer.promise);
      reply("The answer");
      await end();
      await vi.advanceTimersByTimeAsync(11_000);
      expect(results()).toEqual([["third", { result: "The answer" }]]);
      if (refused) {
        answer.reject(new Error("provider rejected"));
      } else {
        answer.resolve();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(results().slice(1)).toEqual(
        refused
          ? [
              ["second", unspoken(UNHEARD)],
              ["third", UNHEARD],
            ]
          : [["second", delivered]],
      );
    },
  );

  it.each([{ refused: false }, { refused: true }])(
    "keeps the closing message behind an answer the provider is slow to decide on (%j)",
    async ({ refused }) => {
      speaksEveryResult();
      startConsult("first");
      steer("second");
      const answer = Promise.withResolvers<void>();
      bridge.submitToolResult.mockReturnValueOnce(answer.promise);
      reply("The answer");
      await end();
      const closing = submit("first", { result: "All done" });
      await vi.advanceTimersByTimeAsync(11_000);
      await closing;
      expect(results()).toEqual([["second", { result: "The answer" }]]);
      if (refused) {
        answer.reject(new Error("provider rejected"));
      } else {
        answer.resolve();
      }
      await vi.advanceTimersByTimeAsync(500);
      const notice = refused ? [["second", UNHEARD]] : [];
      expect(results().slice(1)).toEqual(notice);
      await playResponse();
      expect(results().slice(1)).toEqual([...notice, ["first", { result: "All done" }]]);
    },
  );

  it.each<[string, () => unknown]>([
    ["Stop", () => cancelTalkRealtimeRelayTurn({ relaySessionId: relay.id, connId: relay.connId })],
    [
      "a continuity reset",
      () => request.onEvent?.({ direction: "client", type: "session.continuity.reset" }),
    ],
  ])("keeps a refusal that arrives after %s out of the next turn", async (_name, retire) => {
    steer("second");
    const answer = Promise.withResolvers<void>();
    bridge.submitToolResult.mockReturnValueOnce(answer.promise);
    reply("The answer");
    void retire();
    request.onResponseDone?.({ status: "cancelled" });
    ensureActiveRelayTurnId(relay.id);
    answer.reject(new Error("provider rejected"));
    await vi.advanceTimersByTimeAsync(0);
    expect(relayErrors()).toEqual([]);
  });

  describe("while another native consult is open", () => {
    it("speaks an answer as a message, then closes its consult silently", async () => {
      startConsult("first");
      steer("second");
      reply("The answer");
      expect(laterTexts()).toEqual(["The answer"]);
      await vi.advanceTimersByTimeAsync(0);
      expect(results()).toEqual([
        ["second", { ...ALREADY_DELIVERED, result: "The answer" }, silent],
      ]);
    });

    it("submits the answer as a result if the provider cannot stay silent", () => {
      speaksEveryResult();
      startConsult("first");
      steer("second");
      reply("The answer");
      expect(results()).toEqual([["second", { result: "The answer" }]]);
      expect(laterTexts()).toEqual([]);
    });

    it("submits results if the provider cannot speak a message", async () => {
      voiceBound(false);
      Object.assign(bridge, { sendUserMessage: undefined });
      startConsult("first");
      steer("second");
      reply("The answer");
      expect(results()).toEqual([["second", { result: "The answer" }]]);
      reply("Halfway done");
      steer("third");
      await playResponse();
      await end();
      expect(results().slice(1)).toEqual([
        ["third", { result: "OpenClaw finished with no text." }],
      ]);
    });

    it.each([
      { ending: { phase: "end" }, text: "OpenClaw finished with no text.", failed: false },
      {
        ending: { phase: "error", error: "boom", executionSettled: true },
        text: FAILED.error,
        failed: true,
      },
    ])("speaks how the run ended before that consult closes (%j)", async (testCase) => {
      voiceBound(false);
      startConsult("first");
      steer("second");
      await end(testCase.ending);
      expect(laterTexts()).toEqual([testCase.text]);
      expect(results()).toEqual([
        [
          "second",
          testCase.failed ? unspoken(FAILED) : { ...ALREADY_DELIVERED, result: testCase.text },
          silent,
        ],
      ]);
    });

    it.each([false, true])(
      "speaks where a refused answer is (refused again: %s)",
      async (again) => {
        startConsult("first");
        steer("second");
        bridge.sendUserMessage.mockImplementationOnce(() => {
          throw new Error("provider rejected");
        });
        reply("The answer");
        await vi.advanceTimersByTimeAsync(0);
        expect(relayErrors()).toEqual([LOST_REPLY]);
        expect(results()).toEqual([]);
        if (again) {
          bridge.sendUserMessage.mockImplementationOnce(() => {
            throw new Error("provider rejected");
          });
        }
        await end();
        expect(laterTexts()).toEqual(["The answer", UNHEARD.error]);
        expect(results()).toEqual([["second", unspoken(UNHEARD), silent]]);
        void submit("first", { result: "All done" });
        await playResponse();
        expect(results().slice(1)).toEqual([["first", { result: "All done" }]]);
      },
    );
  });

  it("speaks in the next turn although the provider never decided on an answer", async () => {
    steer("second");
    bridge.submitToolResult.mockReturnValueOnce(new Promise<void>(() => {}));
    reply("The answer");
    void cancelTalkRealtimeRelayTurn({ relaySessionId: relay.id, connId: relay.connId });
    request.onResponseDone?.({ status: "cancelled" });
    steer("third");
    reply("The other answer");
    await vi.advanceTimersByTimeAsync(0);
    expect(results().at(-1)).toEqual(["third", { result: "The other answer" }]);
  });

  describe("next to results of work that finishes late", () => {
    function trackRun(callId: string) {
      startConsult(callId);
      relay.lateResults.follow(`run-${callId}`);
      Object.assign(relay.activeAgentToolCalls.get(callId)!, {
        isRunning: () => true,
        onEnded: () => {},
      });
    }

    it("speaks a late result once the steered answer has been heard", async () => {
      trackRun("first");
      steer("second");
      void submit("first", { error: "OpenClaw tool call timed out" });
      await vi.advanceTimersByTimeAsync(0);
      expect(results()).toEqual([["first", { result: expect.stringContaining("still working") }]]);
      reply("The answer");
      emitSessionTranscriptUpdate({
        agentId: "main",
        sessionId: "session",
        sessionKey: "agent:main:main",
        runId: "run-first",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "42 tests passed" }],
        },
      });
      await playResponse();
      expect(results().slice(1)).toEqual([["second", { result: "The answer" }]]);
      expect(bridge.sendUserMessage).not.toHaveBeenCalled();
      reply("Halfway done");
      await playResponse();
      expect(laterTexts()).toEqual(["Halfway done"]);
      await playResponse();
      expect(bridge.sendUserMessage).toHaveBeenCalledTimes(2);
      expect(bridge.sendUserMessage.mock.lastCall?.[0]).toMatch(/\n42 tests passed$/);
    });

    it("promises no later result for a consult another run answers", async () => {
      voiceBound(false);
      trackRun("second");
      follow("second");
      await end({ phase: "error", error: "boom", executionSettled: true });
      expect(results()).toEqual([["second", FAILED]]);
    });
  });

  describe("when closing an older consult fails", () => {
    function answerNewest(closeOlder: (error: Error) => void) {
      speaksEveryResult();
      steer("second");
      steer("third");
      bridge.submitToolResult
        .mockImplementationOnce(() => {})
        .mockImplementationOnce(() => closeOlder(new Error("rejected")));
      reply("The answer");
      return vi.advanceTimersByTimeAsync(0);
    }

    it("shows no error, as Gemini reports a refusal it throws", async () => {
      await answerNewest((error) => {
        request.onError?.(error);
        throw error;
      });
      expect(results()[0]).toEqual(["third", { result: "The answer" }]);
      expect(relayErrors()).toEqual([]);
    });

    it.each([{ phase: "end" }, { phase: "error", error: "boom", executionSettled: true }])(
      "closes it without speech when the run ends (%j)",
      async (ending) => {
        voiceBound(false);
        await answerNewest((error) => {
          throw error;
        });
        await playResponse();
        await end(ending);
        expect(results().slice(2)).toEqual([["second", delivered]]);
      },
    );

    it("still speaks how the run ended", async () => {
      voiceBound(false);
      steer("second");
      steer("third");
      bridge.submitToolResult.mockImplementationOnce(() => {
        throw new Error("rejected");
      });
      await end({ phase: "error", error: "boom", executionSettled: true });
      expect(laterTexts()).toEqual([FAILED.error]);
      expect(results()).toEqual([
        ["second", unspoken(FAILED), silent],
        ["third", unspoken(FAILED), silent],
      ]);
    });

    it("still speaks an answer the provider would hold back until then", async () => {
      voiceBound(false);
      steer("second");
      steer("third");
      bridge.submitToolResult.mockImplementationOnce(() => {
        throw new Error("rejected");
      });
      reply("The answer");
      await playResponse();
      await end();
      expect(laterTexts()).toEqual(["The answer"]);
      expect(relayErrors()).toEqual([]);
      expect(results().slice(2)).toEqual([["second", delivered, silent]]);
    });

    it.each([
      ["another provider error", () => {}],
      [
        "a lost connection",
        (error: Error) => {
          request.onClose?.("error");
          throw error;
        },
      ],
    ])("still reports %s", async (_name, then) => {
      await answerNewest((error) => {
        request.onError?.(error);
        then(error);
      });
      expect(relayErrors()).toEqual(["Realtime provider error."]);
    });
  });

  it.each([
    { bound: true, expected: [["second", unspoken(FAILED), silent]] },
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

  it("leaves replies to a typed message in the chat until the next spoken question", async () => {
    steer("second");
    reply("The answer");
    await playResponse();
    reply("Halfway done");
    await playResponse();
    emitSteeredUserInput("another-run");
    emit("assistant", { text: "Checking", delta: "Checking", itemId: "open" });
    emitSteeredUserInput(runId);
    emit("assistant", { text: "Checking the rest", delta: " the rest", itemId: "open" });
    emit("tool", { phase: "start", name: "exec" });
    reply("Typed answer");
    emit("item", { kind: "preamble", phase: "end", progressText: "More for the chat" });
    await playResponse();
    await vi.advanceTimersByTimeAsync(500);
    expect(laterTexts()).toEqual(["Halfway done", "Checking the rest"]);

    emitSteeredUserInput(runId);
    steer("third");
    reply("The other answer");
    reply("Almost done");
    await playResponse();
    expect(results().slice(1)).toEqual([["third", { result: "The other answer" }]]);
    expect(laterTexts().slice(2)).toEqual(["Almost done"]);
  });

  it.each(["text", "preamble"])(
    "keeps an open typed reply in the chat when a spoken question joins it (%s)",
    async (kind) => {
      const isText = kind === "text";
      const write = (text: string, delta: string) =>
        isText
          ? emit("assistant", { text, delta, itemId: "typed" })
          : emit("item", { kind, phase: "update", progressText: text });
      steer("second");
      reply("The answer");
      await playResponse();
      emitSteeredUserInput(runId);
      write("Typed", "Typed");
      emitSteeredUserInput(runId);
      steer("third");
      write("Typed answer", " answer");
      emit(
        "item",
        isText ? { phase: "start" } : { kind, phase: "end", progressText: "Typed answer" },
      );
      await vi.advanceTimersByTimeAsync(500);
      expect(laterTexts()).toEqual([]);

      reply("The other answer");
      reply("Almost done");
      await playResponse();
      expect(results().slice(1)).toEqual([["third", { result: "The other answer" }]]);
      expect(laterTexts()).toEqual(["Almost done"]);
    },
  );

  it("speaks nothing for a typed message after the provider lost the conversation", async () => {
    steer("second");
    reply("The answer");
    await playResponse();
    keepSpeaking();
    emit("assistant", { completedText: "Halfway done" });
    request.onEvent?.({ direction: "client", type: "session.continuity.reset" });
    emitSteeredUserInput(runId);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(laterTexts()).toEqual([]);
  });

  it("still answers a spoken question when a typed message follows it", async () => {
    steer("second");
    emit("item", { kind: "preamble", phase: "update", progressText: "Checking" });
    emitSteeredUserInput(runId);
    emit("item", { kind: "preamble", phase: "end", progressText: "The answer" });
    reply("Typed answer");
    await playResponse();
    await end();
    expect(results()).toEqual([["second", { result: "The answer" }]]);
    expect(laterTexts()).toEqual([]);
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
    speaksEveryResult();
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
      const error = new Error("provider rejected");
      request.onError?.(error);
      throw error;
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

  it("after Stop in its chat, stays quiet but speaks a lookup kept in the queue", async () => {
    startConsult("first");
    steer("second");
    reply("The answer");
    reply("Halfway done");
    steer("third");
    startConsult("kept");
    void submit("first", { result: "All done" });
    notifySessionRunStopped({
      source: "client-session",
      sessions: [{ agentId: "main", sessionKey: "agent:main:main" }],
      runIds: [runId],
      keptQueued: true,
    });
    await playResponse();
    expect(laterTexts()).toEqual(["The answer"]);
    expect(results().slice(1)).toEqual([["first", { result: "All done" }, silent]]);

    relay.toolCalls.clearStopped("kept");
    void submit("kept", { result: "42 tests passed" });
    await vi.advanceTimersByTimeAsync(500);
    expect(results().at(-1)).toEqual(["kept", { result: "42 tests passed" }]);
    await end({ phase: "end", aborted: true, stopReason: "stop" });
    await playResponse();
    expect(laterTexts()).toEqual(["The answer"]);
    expect(results().at(-1)).toEqual([
      "third",
      expect.objectContaining({ status: "cancelled" }),
      silent,
    ]);
  });

  it("closes a consult without speech if its chat is stopped after the run has ended", async () => {
    voiceBound(false);
    steer("second");
    reply("The answer");
    keepSpeaking();
    steer("third");
    reply("Another answer");
    await end();
    notifySessionRunStopped({
      source: "client-session",
      sessions: [{ agentId: "main", sessionKey: "agent:main:main" }],
      runIds: [],
    });
    await vi.advanceTimersByTimeAsync(PLAYBACK_MS + 250);
    expect(results()).toEqual([
      ["second", { result: "The answer" }],
      ["third", expect.objectContaining({ status: "cancelled" }), silent],
    ]);
    expect(laterTexts()).toEqual([]);
    expect(relay.steeredReplies.size).toBe(0);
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

  it.each<[string, () => unknown]>([
    [
      "the call ends",
      () => stopTalkRealtimeRelaySession({ relaySessionId: relay.id, connId: relay.connId }),
    ],
    [
      "the turn is cancelled",
      () => cancelTalkRealtimeRelayTurn({ relaySessionId: relay.id, connId: relay.connId }),
    ],
    [
      "the provider lost the conversation",
      () => request.onEvent?.({ direction: "client", type: "session.continuity.reset" }),
    ],
  ])("releases the run it follows when %s", async (_name, retire) => {
    steer("second");
    const [follower] = relay.steeredReplies.values();
    const observed = vi.fn();
    const finished = vi.fn();
    Object.assign(follower!, {
      observe: observed,
      observeSentReply: observed,
      routeLaterTexts: observed,
      finish: finished,
    });
    void retire();
    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toHaveBeenCalledExactlyOnceWith(null);
    expect(relay.steeredReplies.size).toBe(0);
    emitSteeredUserInput(runId);
    sendClosing("Never spoken");
    expect(observed).not.toHaveBeenCalled();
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
