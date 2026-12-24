import { expect, it, onTestFinished } from "vitest";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { readInlineToolExpansion } from "./chat-activity-segments.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import type { ChatHistoryResult } from "./chat-history-snapshot.ts";
import { getChatHistoryLoadState } from "./chat-history-state.ts";
import { syncSelectedSessionMessageSubscription } from "./chat-history-subscription.ts";
import { makeChatHost, requestCalls } from "./chat-host.test-support.ts";
import { groupedToolOutputReader, requestsLiveToolOutput } from "./chat-live-tool-output-demand.ts";
import { agentEvent } from "./tool-stream.test-helpers.ts";
import { handleAgentEvent } from "./tool-stream.ts";

it.each(["quiet", "newer output", "terminal", "grouped disclosure"] as const)(
  "recovers stdout after admission while preserving %s during the read",
  async (duringRead) => {
    const key = "main";
    const runId = "output-recovery-run";
    const admission = createDeferred<{ key: string }>();
    const requested = createDeferred();
    const snapshot = createDeferred<ChatHistoryResult>();
    const start = agentEvent(runId, 1, "tool", {
      toolCallId: "call",
      name: "exec",
      phase: "start",
      args: { command: "quiet-command" },
    });
    const progress = (seq: number, text: string) =>
      agentEvent(runId, seq, "tool", {
        toolCallId: "call",
        name: "exec",
        phase: "update",
        partialResult: text,
      });
    const state = makeChatHost({
      sessionKey: key,
      currentSessionId: "output-recovery-session",
      chatRunId: runId,
      settings: { chatInlineCommands: false },
      requestHandlers: {
        "sessions.messages.subscribe": (params: { includeLiveToolOutput?: boolean }) =>
          params.includeLiveToolOutput ? admission.promise : { key },
        "chat.history": () => {
          requested.resolve();
          return snapshot.promise;
        },
      },
    });
    onTestFinished(() => state.sessions.dispose());
    await expect(syncSelectedSessionMessageSubscription(state)).resolves.toBe(true);
    handleAgentEvent(state, start);
    const compact = progress(2, "not sent");
    const { partialResult: _omitted, ...data } = compact.data;
    handleAgentEvent(state, { ...compact, data });
    if (duringRead === "grouped disclosure") {
      const release = groupedToolOutputReader(state, () => {})();
      if (release) {
        onTestFinished(release);
      }
    } else {
      state.settings.chatInlineCommands = true;
      state.inlineCommandPresentation = { readInlineToolExpansion };
    }
    const ready = syncSelectedSessionMessageSubscription(state);
    await expect
      .poll(() => requestCalls(state.request, "sessions.messages.subscribe").length)
      .toBe(2);
    expect(requestCalls(state.request, "chat.history")).toHaveLength(0);
    admission.resolve({ key });
    await expect(ready).resolves.toBe(true);
    await requested.promise;
    if (duringRead === "newer output") {
      handleAgentEvent(state, progress(3, "Newer live stdout"));
    } else if (duringRead === "terminal") {
      handleChatGatewayEvent(state, { sessionKey: key, runId, seq: 4, state: "aborted" });
    }
    snapshot.resolve({
      sessionId: "output-recovery-session",
      messages: [],
      sessionInfo: {
        key,
        kind: "direct",
        sessionId: "output-recovery-session",
        updatedAt: 1,
        hasActiveRun: true,
        activeRunIds: [runId],
        status: "running",
      },
      inFlightRun: { runId, text: "", events: [start, progress(2, "Quiet recovered stdout")] },
    });
    await expect.poll(() => getChatHistoryLoadState(state).phase).toBe("committed");
    if (duringRead === "terminal") {
      expect(state.chatRunId).toBeNull();
      expect(JSON.stringify(state.chatToolMessages)).not.toContain("Quiet recovered stdout");
    } else {
      await expect
        .poll(() => JSON.stringify(state.chatToolMessages))
        .toContain(duringRead === "newer output" ? "Newer live stdout" : "Quiet recovered stdout");
      expect(state.chatRunId).toBe(runId);
      if (duringRead === "grouped disclosure") {
        expect(state.chatSessionMessageSubscription?.includeLiveToolOutput).toBe(true);
        const full = progress(3, "Subsequent grouped stdout");
        handleAgentEvent(state, { ...full, data: { ...full.data, outputOnly: true } });
        await expect
          .poll(() => JSON.stringify(state.chatToolMessages))
          .toContain("Subsequent grouped stdout");
      }
    }
  },
);

it("keeps grouped readers independent across selection, agent, and connection changes", () => {
  const state = { sessionKey: "global", assistantAgentId: "a", connectionEpoch: 1 };
  const readA = groupedToolOutputReader(state, () => {});
  const closeA = readA();
  state.sessionKey = "agent:b:two";
  expect(readA()).toBeUndefined();
  expect(requestsLiveToolOutput(state)).toBe(false);
  const readB = groupedToolOutputReader(state, () => {});
  const closeB = readB();
  const closeOtherB = readB();
  closeB?.();
  expect(requestsLiveToolOutput(state)).toBe(true);
  state.sessionKey = "global";
  closeOtherB?.();
  expect(requestsLiveToolOutput(state)).toBe(true);
  state.assistantAgentId = "b";
  expect(requestsLiveToolOutput(state)).toBe(false);
  state.assistantAgentId = "a";
  state.connectionEpoch++;
  expect(requestsLiveToolOutput(state)).toBe(false);
  closeA?.();
});
