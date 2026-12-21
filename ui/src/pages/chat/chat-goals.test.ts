// @vitest-environment jsdom
import { createEffect, createRoot, flush } from "@solidjs/signals";
import { Value } from "typebox/value";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SessionsGoalUpdateParamsSchema } from "../../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import { createSessionGoalFixture } from "../../../../src/gateway/session-goal.test-support.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionGoal } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import {
  chatGoalOperations,
  chatGoalPresentation,
  chatGoalPending,
  mutateChatGoal,
} from "./chat-goals.ts";
import { setChatHistoryLoad } from "./chat-history-state.ts";
import { makeChatHost } from "./chat-host.test-support.ts";
import { createTestPageState } from "./chat-page-state.test-support.ts";
import { applyChatPendingInputs } from "./chat-pending-inputs.ts";
import { reconcileChatRunLifecycle } from "./run-lifecycle.ts";

const goal: SessionGoal = createSessionGoalFixture("goal-a", "Review the UI", {
  status: "paused",
  updatedAt: 2,
  tokensUsed: 10,
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function loseAck(): never {
  throw new Error("ACK lost");
}

function goalHost(requestHandlers: Record<string, unknown> = { "sessions.goal.update": loseAck }) {
  const host = createTestPageState(
    makeChatHost({
      sessionKey: "agent:main:main",
      currentSessionId: "session-a",
      chatMessage: "Unrelated draft",
      sessionsResult: {
        ...createSessionsListResult(),
        sessions: [
          {
            key: "agent:main:main",
            agentId: "main",
            sessionId: "session-a",
            kind: "direct",
            updatedAt: 2,
            goal,
          },
        ],
      },
      requestHandlers,
    }),
  );
  const sessions = host.sessions;
  const projectSessions = (state: typeof sessions.state) => {
    host.sessionsResult = state.result;
    host.sessionsResultAgentId = state.agentId;
  };
  projectSessions(sessions.state);
  const stop = sessions.subscribe(projectSessions);
  onTestFinished(() => {
    stop();
    sessions.dispose();
  });
  return host;
}

describe("Goal control requests", () => {
  it("confirms execution only from the started result and retains Goal after the run ends", async () => {
    const activeGoal: SessionGoal = { ...goal, status: "active", updatedAt: 3 };
    const pending = createDeferred<{
      status: "started";
      goalId: string;
      runId: string;
      goal: SessionGoal;
    }>();
    const host = goalHost({ "sessions.goal.update": () => pending.promise });
    host.chatRunId = "accepted-input";
    host.chatSending = true;
    expect(chatGoalPresentation(host, activeGoal)).toMatchObject({
      value: activeGoal,
      executionConfirmed: false,
    });
    host.chatSending = false;
    host.chatRunId = null;
    const submitted = mutateChatGoal(host, { action: "resume", goalId: goal.id });
    expect(chatGoalPresentation(host, activeGoal)?.executionConfirmed).toBe(false);
    pending.resolve({ status: "started", goalId: goal.id, runId: "goal-run", goal: activeGoal });
    expect(await submitted).toBe(true);
    expect(chatGoalPresentation(host, activeGoal)).toMatchObject({
      value: activeGoal,
      executionConfirmed: true,
      confirmedRunId: "goal-run",
    });
    reconcileChatRunLifecycle(host, {
      outcome: "done",
      runId: "goal-run",
      clearLocalRun: true,
      publishRunStatus: false,
    });
    expect(chatGoalPresentation(host, activeGoal)).toMatchObject({
      value: activeGoal,
      executionConfirmed: false,
    });
    for (const status of ["active", "paused", "complete", "blocked"] as const) {
      const retained = { ...activeGoal, status };
      expect(chatGoalPresentation(host, retained)?.value).toBe(retained);
    }
    expect(chatGoalPresentation(host, undefined)).toBeUndefined();
  });

  it("shows a pending action and clears it after a lost ACK fails twice", async () => {
    vi.useFakeTimers();
    const host = goalHost();
    const states: Array<string | undefined> = [];
    const dispose = createRoot((stop) => {
      const operations = projectOwner(chatGoalOperations(host), (owner) => owner);
      createEffect(
        () => {
          operations.read();
          return chatGoalPending(host)?.action;
        },
        (value) => {
          states.push(value);
        },
      );
      return stop;
    });
    onTestFinished(dispose);
    flush();
    const submitted = mutateChatGoal(host, { action: "pause", goalId: goal.id });
    expect(chatGoalPending(host)).toEqual({ goalId: goal.id, action: "pause" });
    flush();
    expect(states).toEqual([undefined, "pause"]);
    expect(await submitted).toBe(false);
    expect(chatGoalPending(host)).toBeUndefined();
    flush();
    expect(states).toEqual([undefined, "pause", undefined]);
    expect(host.chatError).toContain("ACK lost");
  });

  it("retries a lost Resume ACK once with the same request", async () => {
    vi.useFakeTimers();
    const activeGoal: SessionGoal = { ...goal, status: "active", updatedAt: 3 };
    let attempts = 0;
    const host = goalHost({
      "sessions.goal.update": () => {
        if (++attempts === 1) {
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: "ACK lost" });
        }
        return { status: "started", goalId: goal.id, runId: "goal-run", goal: activeGoal };
      },
    });
    const submitted = mutateChatGoal(host, { action: "resume", goalId: goal.id });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await submitted).toBe(true);
    const requests = host.request.mock.calls.filter(
      ([method]) => method === "sessions.goal.update",
    );
    expect(requests).toHaveLength(2);
    expect(requests[1]?.[1]).toEqual(requests[0]?.[1]);
    expect(host.sessions.state.result?.sessions[0]?.goal?.status).toBe("active");
    expect(host.chatRunId).toBe("goal-run");
    expect(host.chatError).toBeNull();
    expect(chatGoalPending(host)).toBeUndefined();
  });

  it.each(["connection", "session"])(
    "does not retry a lost ACK after its %s changes",
    async (changed) => {
      vi.useFakeTimers();
      const host = goalHost({
        "sessions.goal.update": () => {
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: "ACK lost" });
        },
      });
      const submitted = mutateChatGoal(host, { action: "resume", goalId: goal.id });
      await vi.advanceTimersByTimeAsync(0);
      if (changed === "connection") {
        host.connectionEpoch += 1;
      } else {
        host.currentSessionId = "replacement-session";
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await submitted).toBe(false);
      expect(
        host.request.mock.calls.filter(([method]) => method === "sessions.goal.update"),
      ).toHaveLength(1);
      expect(host.chatRunId).toBeNull();
    },
  );

  it.each([
    { code: "INVALID_REQUEST", outcomeUnknown: false },
    { code: "NOT_FOUND", outcomeUnknown: true },
  ])("reports a $code rejection without retrying", async ({ code, outcomeUnknown }) => {
    const host = goalHost({
      "sessions.goal.update": () => {
        throw new GatewayRequestError({ code, message: "Goal update is invalid" });
      },
    });
    expect(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
    expect(host.request).toHaveBeenCalledOnce();
    expect(host.chatError).toContain("Goal update is invalid");
    expect(host.chatError?.startsWith(t("chat.goals.outcomeUnknown"))).toBe(outcomeUnknown);
    expect(chatGoalPending(host)).toBeUndefined();
  });

  it("keeps the live wait when a goal edit receipt follows the matching session update", async () => {
    const edited: SessionGoal = {
      ...goal,
      status: "active",
      objective: "Check the release",
      updatedAt: 3,
    };
    const pending = createDeferred<{ status: string; goalId: string; goal: SessionGoal }>();
    const host = goalHost({ "sessions.goal.update": () => pending.promise });
    host.sessions.patchRowLocal(host.sessionKey, { goal: { ...goal, status: "active" } });
    const request = mutateChatGoal(host, {
      action: "edit",
      goalId: goal.id,
      objective: edited.objective,
    });
    await vi.waitFor(() => expect(host.request).toHaveBeenCalledOnce());
    const live: SessionGoal = { ...edited, continuation: { state: "waiting", childRuns: 2 } };
    host.sessions.patchRowLocal(host.sessionKey, { goal: live });
    pending.resolve({ status: "updated", goalId: goal.id, goal: edited });
    expect(await request).toBe(true);
    expect(host.sessions.state.result?.sessions[0]?.goal).toEqual(live);
  });

  it("rejects an oversized edit without blocking a corrected edit", async () => {
    const host = goalHost({
      "sessions.goal.update": (params: unknown) => {
        if (!Value.Check(SessionsGoalUpdateParamsSchema, params)) {
          throw new GatewayRequestError({ code: "INVALID_REQUEST", message: "Invalid goal edit" });
        }
        return {
          status: "updated",
          goalId: goal.id,
          goal: {
            ...goal,
            objective: "objective" in params ? params.objective : goal.objective,
            updatedAt: 3,
          },
        };
      },
    });
    expect(
      await mutateChatGoal(host, {
        action: "edit",
        goalId: goal.id,
        objective: "x".repeat(16_001),
      }),
    ).toBe(false);
    expect.soft(host.request).not.toHaveBeenCalled();
    expect.soft(chatGoalPending(host)).toBeUndefined();
    expect.soft(host.chatError).toBeTruthy();

    const objective = "x".repeat(16_000);
    expect(await mutateChatGoal(host, { action: "edit", goalId: goal.id, objective })).toBe(true);
    expect(host.sessions.state.result?.sessions[0]?.goal?.objective).toBe(objective);
    expect(host.chatError).toBeNull();
    expect(chatGoalPending(host)).toBeUndefined();
  });

  it("edits literal objective text through the typed owner and leaves the chat draft alone", async () => {
    const objective = "  /goal clear\n  is literal text ";
    const host = goalHost({
      "sessions.goal.update": {
        status: "updated",
        goalId: goal.id,
        goal: { ...goal, objective, updatedAt: 3 },
      },
    });
    setChatHistoryLoad(host, {
      phase: "pending-connection",
      sessionKey: host.sessionKey,
      requestAgentId: undefined,
      startup: true,
    });
    expect(await mutateChatGoal(host, { action: "edit", goalId: goal.id, objective })).toBe(false);
    expect(host.request).not.toHaveBeenCalled();
    expect(chatGoalPending(host)).toBeUndefined();
    setChatHistoryLoad(host, {
      phase: "committed",
      sessions: host.sessions,
      client: host.client!,
      connectionEpoch: host.connectionEpoch,
      sessionKey: host.sessionKey,
      requestAgentId: undefined,
      sessionId: host.currentSessionId,
      sessionInfo: host.sessionsResult?.sessions[0],
    });
    expect(await mutateChatGoal(host, { action: "edit", goalId: goal.id, objective })).toBe(true);
    expect(host.request).toHaveBeenCalledWith(
      "sessions.goal.update",
      expect.objectContaining({
        sessionKey: host.sessionKey,
        sessionId: "session-a",
        goalId: goal.id,
        operationId: expect.any(String),
        action: "edit",
        objective,
      }),
      { timeoutMs: 30_000 },
    );
    expect(host.sessions.state.result?.sessions[0]?.goal?.objective).toBe(objective);
    expect(host.chatMessage).toBe("Unrelated draft");
    expect(host.request.mock.calls.some(([method]) => method === "chat.send")).toBe(false);
  });

  it.each([
    { action: "resume", replacement: "none", runId: "resume-run" },
    { action: "resume", replacement: "goal", runId: "old-goal-run" },
    { action: "resume", replacement: "session", runId: "old-session-run" },
  ] as const)(
    "applies $action only to its current target ($replacement replacement)",
    async ({ action, replacement, runId }) => {
      const pending = createDeferred<{
        status: string;
        goalId: string;
        runId?: string;
        goal?: SessionGoal;
      }>();
      const updatedGoal: SessionGoal = { ...goal, status: "active", updatedAt: 3 };
      const host = goalHost({
        "sessions.goal.update": () => pending.promise,
      });
      const submitted = mutateChatGoal(host, { action, goalId: goal.id });
      await vi.waitFor(() => expect(host.request).toHaveBeenCalledOnce());
      if (replacement === "goal") {
        host.sessions.patchRowLocal(host.sessionKey, { goal: { ...goal, id: "replacement-goal" } });
      } else if (replacement === "session") {
        host.sessionKey = "agent:main:other";
        host.currentSessionId = "session-b";
      }
      pending.resolve({
        status: "started",
        goalId: goal.id,
        ...(runId ? { runId } : {}),
        ...(replacement === "none" ? { goal: updatedGoal } : {}),
      });
      expect(await submitted).toBe(true);
      expect(host.chatRunId).toBe(replacement === "none" ? runId : null);
      expect(chatGoalPresentation(host, updatedGoal)?.executionConfirmed).toBe(
        replacement === "none",
      );
      expect(host.chatMessages).toEqual([]);
      expect(host.chatMessage).toBe("Unrelated draft");
    },
  );

  it.each(["sending", "queued", "running"] as const)(
    "keeps a fresh Resume unsent while the session is %s, then admits it after settlement",
    async (busy) => {
      const host = goalHost({
        "sessions.goal.update": { status: "started", goalId: goal.id, runId: "goal-run", goal },
      });
      host.chatSending = busy === "sending";
      host.chatRunId = busy === "running" ? "current-run" : null;
      if (busy === "queued") {
        host.sessionsResult!.sessions[0] = {
          ...host.sessionsResult!.sessions[0]!,
          status: "queued",
          hasActiveRun: true,
          activeRunIds: ["waiting-human-input"],
        };
      }
      expect(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
      expect(host.request).not.toHaveBeenCalled();
      expect(chatGoalPending(host)).toBeUndefined();
      host.chatSending = false;
      host.chatRunId = null;
      host.sessionsResult!.sessions[0] = {
        ...host.sessionsResult!.sessions[0]!,
        status: "done",
        hasActiveRun: false,
        activeRunIds: [],
      };
      expect(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(true);
      expect(
        host.request.mock.calls.filter(([method]) => method === "sessions.goal.update"),
      ).toHaveLength(1);
    },
  );

  it("admits an active goal Resume only for the same idle goal with no queued input", async () => {
    const activeGoal: SessionGoal = { ...goal, status: "active" };
    const host = goalHost({
      "sessions.goal.update": {
        status: "started",
        goalId: goal.id,
        runId: "goal-run",
        goal: activeGoal,
      },
    });
    const idle = {
      ...host.sessionsResult!.sessions[0]!,
      goal: activeGoal,
      status: "running" as const,
      hasActiveRun: false,
      activeRunIds: [],
    };
    const resume = () =>
      mutateChatGoal(host, { action: "resume", goalId: goal.id, expectedResumeStatus: "active" });

    for (const row of [
      { ...idle, activeRunIds: undefined },
      { ...idle, hasActiveSubagentRun: true },
      { ...idle, sessionId: "replacement-session" },
      { ...idle, goal },
      { ...idle, goal: { ...activeGoal, id: "replacement-goal" } },
    ]) {
      host.sessionsResult!.sessions[0] = row;
      expect(await resume()).toBe(false);
    }
    host.sessionsResult!.sessions[0] = idle;
    host.chatQueue = [{ id: "follow-up", text: "Wait for this", createdAt: 1 }];
    expect(await resume()).toBe(false);
    host.chatQueue = [];

    applyChatPendingInputs(host, { items: [], total: 1, queuedCount: 1 });
    expect(await resume()).toBe(false);
    expect(host.request).not.toHaveBeenCalled();

    applyChatPendingInputs(host, { items: [], total: 0, queuedCount: 0 });
    expect(await resume()).toBe(true);
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "sessions.goal.update",
      expect.objectContaining({ action: "resume", sessionId: "session-a", goalId: goal.id }),
      expect.anything(),
    );
  });
});
