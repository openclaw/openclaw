// @vitest-environment node
// A payload-less terminal run event still ends the working indicator for its own run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessionListResult } from "../../test-helpers/chat-model.ts";
import { createState } from "./chat-gateway.test-support.ts";
import { handleChatGatewayEvent } from "./chat-gateway.ts";
import { activeChatRunStartupStatus } from "./chat-run-startup.ts";
import { isChatRunWorking } from "./chat-run-working.ts";
import type { ChatState } from "./chat-state-contract.ts";
import { hasDirectSessionRun } from "./run-lifecycle.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

function runningSession(): ChatState {
  const runId = "run-1";
  return {
    ...createState({
      chatRunId: runId,
      chatStream: "Tool work in progress",
      chatStreamStartedAt: 100,
    }),
    knownAgentRunIds: new Set([runId]),
    sessionsResult: sessionListResult(0, [
      {
        key: "main",
        kind: "direct",
        updatedAt: 1,
        hasActiveRun: true,
        activeRunIds: [runId],
        status: "running",
        startedAt: 100,
      },
    ]),
  };
}

function working(state: ChatState): boolean {
  return isChatRunWorking({
    runActive: hasDirectSessionRun(state),
    queue: state.chatQueue,
    runStatus: state.chatRunStatus,
    sessionKey: state.sessionKey,
    startupStatus: activeChatRunStartupStatus(state.chatRunStartup),
  });
}

describe("working indicator termination", () => {
  it("clears the working indicator when the owning run ends without a payload", () => {
    // Authored silence delivers no final payload; the terminal event still has to end the turn
    // for the person watching, including any live tail left by the tools that ran before it.
    const state = runningSession();
    handleChatGatewayEvent(state, {
      runId: "run-1",
      sessionKey: "main",
      state: "status",
      phase: "starting_model",
    });
    expect(working(state)).toBe(true);

    handleChatGatewayEvent(state, { runId: "run-1", sessionKey: "main", state: "final" });

    expect(state).toMatchObject({ chatRunId: null, chatStream: null, chatStreamStartedAt: null });
    expect(state.chatRunStartup).toBeNull();
    expect(state.chatStreamSegments).toEqual([]);
    expect(state.chatRunStatus).toMatchObject({
      phase: "done",
      runId: "run-1",
      sessionKey: "main",
    });
    expect(state.sessionsResult?.sessions[0]).toMatchObject({
      hasActiveRun: false,
      status: "done",
    });
    expect(working(state)).toBe(false);
  });
});
