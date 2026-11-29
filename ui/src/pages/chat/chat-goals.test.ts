// @vitest-environment jsdom
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { createEffect, createRoot, flush } from "@solidjs/signals";
import { Value } from "typebox/value";
import { afterEach, assert, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { SessionsGoalUpdateParamsSchema } from "../../../../packages/gateway-protocol/src/schema/sessions-goal.js";
import { GOAL_STATE_GUARD } from "../../../../packages/gateway-protocol/src/server-capabilities.js";
import { createSessionGoalFixture } from "../../../../src/gateway/session-goal.test-support.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionsListResult, SessionGoal } from "../../api/types.ts";
import { retireStoredGoalOperations } from "../../lib/chat/goal-operation-storage.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import {
  createGatewayHarness,
  createTestSessionCapability,
} from "../../lib/sessions/session-capability.test-support.ts";
import { createSessionsListResult } from "../../test-helpers/chat-model.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { createStorageMock } from "../../test-helpers/storage.ts";
import {
  chatGoalOperations,
  chatGoalPresentation,
  chatGoalRecovery,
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

beforeEach(() => vi.stubGlobal("sessionStorage", createStorageMock()));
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
  it("confirms execution only from the accepted receipt and retains Goal after the run ends", async () => {
    const activeGoal: SessionGoal = { ...goal, status: "active", updatedAt: 3 };
    const pending = createDeferred<{
      status: "started";
      goalId: string;
      runId: string;
      goal: SessionGoal;
    }>();
    const host = goalHost({ "sessions.goal.update": () => pending.promise });
    // Input custody alone is not proof that the Goal is executing.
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

  it("publishes pending and uncertain recovery while preserving the saved operation", async () => {
    const pending = createDeferred<never>();
    const host = goalHost({ "sessions.goal.update": () => pending.promise });
    const states: Array<boolean | undefined> = [];
    const dispose = createRoot((stop) => {
      const operations = projectOwner(chatGoalOperations(host), (owner) => owner);
      createEffect(
        () => {
          operations.read();
          return chatGoalRecovery(host)?.pending;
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
    expect(chatGoalRecovery(host)?.pending).toBe(true);
    flush();
    expect(states).toEqual([undefined, true]);
    const saved = sessionStorage.getItem(sessionStorage.key(0)!);
    expect(saved).not.toBeNull();
    pending.reject(new Error("ACK lost"));
    expect(await submitted).toBe(false);
    expect(chatGoalRecovery(host)?.pending).toBe(false);
    flush();
    expect(states).toEqual([undefined, true, false]);
    expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe(saved);
  });

  it("reconciles an unavailable Resume within the original action", async () => {
    vi.useFakeTimers();
    const current = observedRoster();
    current.sessions[0]!.goal = { ...goal, status: "complete", updatedAt: 4 };
    let attempts = 0;
    const host = goalHost({
      "sessions.goal.update": () => {
        if (++attempts === 1) {
          throw new GatewayRequestError({ code: "UNAVAILABLE", message: "ACK lost" });
        }
        return {
          status: "started",
          goalId: goal.id,
          runId: "settled-run",
          replayed: true,
          goal: { ...goal, status: "active", updatedAt: 3 },
        };
      },
      "sessions.list": current,
      "sessions.describe": { session: current.sessions[0] },
    });
    host.hello!.features!.capabilities = [GOAL_STATE_GUARD];
    const submitted = mutateChatGoal(host, { action: "resume", goalId: goal.id });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await submitted).toBe(true);
    const requests = host.request.mock.calls.filter(
      ([method]) => method === "sessions.goal.update",
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]?.[1]).toMatchObject({
      expectedGoalStateHash: "71499c7f7c79032307d7dc875edecdc1a0dd68a1e39fad31f64731e7bc3e8528",
    });
    expect(requests[1]?.[1]).toEqual(requests[0]?.[1]);
    expect(host.sessions.state.result?.sessions[0]?.goal?.status).toBe("complete");
    expect(host.chatRunId).toBeNull();
    expect(chatGoalRecovery(host)).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
  });

  it.each(["connection", "session", "principal", "expiry"])(
    "does not automatically retry Resume after its %s changes",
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
      } else if (changed === "session") {
        host.currentSessionId = "replacement-session";
      } else if (changed === "principal") {
        Object.defineProperty(host.client, "recoveryScope", { get: () => "other-principal" });
      } else {
        vi.setSystemTime(Date.now() + 24 * 60 * 60 * 1_000);
      }
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await submitted).toBe(false);
      expect(
        host.request.mock.calls.filter(([method]) => method === "sessions.goal.update"),
      ).toHaveLength(1);
      expect(host.chatRunId).toBeNull();
    },
  );

  it("rejects an oversized edit without stranding recovery or blocking a corrected edit", async () => {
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
    expect.soft(sessionStorage.length).toBe(0);
    expect.soft(chatGoalRecovery(host)).toBeUndefined();
    expect.soft(host.chatError).toBeTruthy();

    const objective = "x".repeat(16_000);
    expect(await mutateChatGoal(host, { action: "edit", goalId: goal.id, objective })).toBe(true);
    expect(host.sessions.state.result?.sessions[0]?.goal?.objective).toBe(objective);
    expect(host.chatError).toBeNull();
    expect(sessionStorage.length).toBe(0);
    expect(chatGoalRecovery(host)).toBeUndefined();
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
    // A stale rendered action must not admit a new operation from cached identity alone.
    setChatHistoryLoad(host, {
      phase: "pending-connection",
      sessionKey: host.sessionKey,
      requestAgentId: undefined,
      startup: true,
    });
    expect(await mutateChatGoal(host, { action: "edit", goalId: goal.id, objective })).toBe(false);
    expect(host.request).not.toHaveBeenCalled();
    expect(sessionStorage.length).toBe(0);
    expect(chatGoalRecovery(host)).toBeUndefined();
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
        issuedAtMs: expect.any(Number),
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

  it.each([
    { action: "resume", recovery: "reconnect" },
    { action: "clear", recovery: "reload" },
  ] as const)(
    "reconciles a lost $action ACK after $recovery without resurrecting the run",
    async ({ action, recovery }) => {
      vi.useFakeTimers();
      let fail = true;
      const method = action === "clear" ? "sessions.goal.clear" : "sessions.goal.update";
      const current = observedRoster();
      current.sessions[0]!.goal =
        action === "clear" ? undefined : { ...goal, status: "active", updatedAt: 3 };
      const handlers = {
        "sessions.list": current,
        "sessions.describe": { session: current.sessions[0] },
        [method]: () => {
          if (fail) {
            if (action === "clear") {
              return loseAck();
            }
            throw new GatewayRequestError({ code: "UNAVAILABLE", message: "ACK lost" });
          }
          if (action === "clear") {
            return { status: "cleared", goalId: goal.id, replayed: true };
          }
          return {
            status: "started",
            goalId: goal.id,
            runId: "old-resume-run",
            replayed: true,
            goal: { ...goal, status: "active", updatedAt: 3 },
          };
        },
      };
      let host = goalHost(handlers);
      const submitted = mutateChatGoal(host, { action, goalId: goal.id });
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await submitted).toBe(false);
      const firstRequest = host.request.mock.calls.find(
        ([calledMethod]) => calledMethod === method,
      )?.[1];
      fail = false;
      if (recovery === "reload") {
        host = goalHost(handlers);
      } else {
        host.client = createTestGatewayClient(host.request);
        host.connectionEpoch += 1;
      }
      if (action === "resume") {
        retireStoredGoalOperations(host.settings.gatewayUrl ?? "", host.client!.recoveryScope);
      }
      expect(chatGoalRecovery(host)).toMatchObject({ pending: false });
      if (action === "clear") {
        expect(host.request).not.toHaveBeenCalled();
      }
      expect(await chatGoalRecovery(host)?.onCheck()).toBe(true);
      const requests = host.request.mock.calls.filter(([calledMethod]) => calledMethod === method);
      expect(requests.at(-1)?.[1]).toEqual(firstRequest);
      expect(requests.at(-1)?.[2]).toMatchObject({ timeoutMs: 30_000 });
      expect(host.request).toHaveBeenCalledWith(method, firstRequest, { timeoutMs: 30_000 });
      expect(sessionStorage.length).toBe(0);
      expect(host.chatRunId).toBeNull();
      expect(chatGoalPresentation(host, { ...goal, status: "active" })?.executionConfirmed).toBe(
        false,
      );
      expect(host.sessions.state.result?.sessions[0]?.goal?.status).toBe(
        action === "clear" ? undefined : "active",
      );
      expect(chatGoalRecovery(host)).toBeUndefined();
    },
  );

  it("never sends or carries a private edit across clients with no recovery owner", async () => {
    const host = goalHost();
    let renderedError: string | null | undefined;
    const dispose = createRoot((stop) => {
      createEffect(
        () => host.chatError,
        (value) => {
          renderedError = value;
        },
      );
      return stop;
    });
    onTestFinished(dispose);
    flush();
    Object.defineProperty(host.client, "recoveryScope", { get: () => "" });
    await mutateChatGoal(host, {
      action: "edit",
      goalId: goal.id,
      objective: "Private account A edit",
    });
    flush();
    const captured = chatGoalRecovery(host);
    expect
      .soft(renderedError)
      .toBe(
        "Couldn’t save the recovery request. Free browser storage and try again. Your goal update wasn’t sent.",
      );
    expect.soft(host.request).not.toHaveBeenCalled();
    expect.soft(sessionStorage.length).toBe(0);
    // Credentials changed, but both clients lack a distinguishable scope and share a session.
    host.client = createTestGatewayClient(host.request);
    Object.defineProperty(host.client, "recoveryScope", { get: () => "" });
    host.connectionEpoch += 1;
    retireStoredGoalOperations(host.settings.gatewayUrl ?? "", host.client.recoveryScope);
    expect.soft(chatGoalRecovery(host)).toBeUndefined();
    await captured?.onCheck();
    await chatGoalRecovery(host)?.onCheck();
    expect(host.request).not.toHaveBeenCalled();
  });

  it.each(["gateway", "principal", "session"])(
    "does not restore another %s's request",
    async (boundary) => {
      const first = goalHost();
      await mutateChatGoal(first, { action: "resume", goalId: goal.id });
      const original = first.request.mock.calls[0]?.[1];
      const next = goalHost({
        "sessions.goal.update": { status: "updated", goalId: goal.id, goal },
      });
      if (boundary === "gateway") {
        next.settings.gatewayUrl = "ws://another.invalid";
      }
      if (boundary === "principal") {
        Object.defineProperty(next.client, "recoveryScope", { get: () => "another-principal" });
      }
      if (boundary === "session") {
        next.currentSessionId = "replacement-session";
      }
      await mutateChatGoal(next, { action: "resume", goalId: goal.id });
      expect(next.request.mock.calls[0]?.[1]).not.toEqual(original);
    },
  );

  it("does not send if recovery storage fails, but keeps incognito recovery in memory", async () => {
    const storage = createStorageMock();
    vi.spyOn(storage, "setItem").mockImplementation(() => {
      throw new Error("Quota exceeded");
    });
    vi.stubGlobal("sessionStorage", storage);
    const host = goalHost();
    expect(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
    expect(host.request).not.toHaveBeenCalled();
    host.selectedChatSessionIncognito = true;
    await mutateChatGoal(host, { action: "resume", goalId: goal.id });
    await mutateChatGoal(host, { action: "resume", goalId: goal.id });
    expect(host.request.mock.calls[0]?.[1]).toEqual(host.request.mock.calls[1]?.[1]);
    expect(storage.length).toBe(0);
  });

  it("QA retains the expired recovery fence when the real session roster refresh fails", async () => {
    const original = await expireSavedEdit();
    const restored = goalHost({
      "sessions.list": () => {
        throw new Error("Synthetic roster unavailable");
      },
      "sessions.goal.update": { status: "updated", goalId: goal.id, goal },
    });
    expect(chatGoalRecovery(restored)).toMatchObject({ retired: "expired" });
    const outcome = await chatGoalRecovery(restored)?.onCheck();
    expect(restored.request.mock.calls.some(([method]) => method === "sessions.list")).toBe(true);
    expect(restored.sessions.state.error).toContain("Synthetic roster unavailable");
    expect.soft(outcome, "A failed authoritative read must not retire recovery").toBe(false);
    expect.soft(chatGoalRecovery(restored)).toMatchObject({ retired: "expired" });
    expect.soft(sessionStorage.length).toBe(1);
    expect.soft(await mutateChatGoal(restored, { action: "resume", goalId: goal.id })).toBe(false);
    const newMutations = restored.request.mock.calls.filter(
      ([method]) => method === "sessions.goal.update",
    );
    expect.soft(newMutations).toHaveLength(0);
    if (newMutations[0]) {
      expect(newMutations[0][1]).not.toMatchObject({ operationId: original.operationId });
    }
  });

  async function expireSavedEdit() {
    const first = goalHost();
    await mutateChatGoal(first, { action: "edit", goalId: goal.id, objective: "Private edit" });
    const original = first.request.mock.calls[0]?.[1];
    if (!isRecord(original) || typeof original.issuedAtMs !== "number") {
      throw new Error("Expected saved Goal identity");
    }
    vi.spyOn(Date, "now").mockReturnValue(original.issuedAtMs + 24 * 60 * 60 * 1000);
    return original;
  }

  const observedRoster = (): SessionsListResult => ({
    ...createSessionsListResult(),
    sessions: [
      { key: "agent:main:main", sessionId: "session-a", kind: "direct", updatedAt: 3, goal },
    ],
  });

  it.each([{ label: "page", query: { limit: 1, offset: 1 } }])(
    "retains recovery when a successful $label roster omits the target",
    async ({ query }) => {
      await expireSavedEdit();
      const host = goalHost({
        "sessions.list": {
          ...createSessionsListResult(),
          sessions: [{ key: "agent:main:another", kind: "direct", updatedAt: 3 }],
        },
        "sessions.describe": () => {
          throw new Error("Selected goal unavailable");
        },
        "sessions.goal.update": { status: "updated", goalId: goal.id, goal },
      });
      await host.sessions.refresh({ ...query, force: true });
      expect(host.sessions.state.result?.sessions.some((row) => row.key === host.sessionKey)).toBe(
        false,
      );
      expect.soft(await chatGoalRecovery(host)?.onCheck()).toBe(false);
      expect
        .soft(host.request.mock.calls.filter(([method]) => method === "sessions.describe"))
        .toHaveLength(1);
      expect.soft(chatGoalRecovery(host)).toMatchObject({ retired: "expired" });
      expect.soft(sessionStorage.length).toBe(1);
      expect.soft(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
      expect
        .soft(host.request.mock.calls.filter(([method]) => method.startsWith("sessions.goal.")))
        .toHaveLength(0);
    },
  );

  it.each([true])(
    "retires recovery only after observing the target (archived outside the page=%s)",
    async (archived) => {
      await expireSavedEdit();
      const described = archived
        ? {
            key: "agent:main:main",
            sessionId: "session-a",
            kind: "direct" as const,
            updatedAt: 4,
            archived: true,
            goal: { ...goal, objective: "Current archived goal", updatedAt: 4 },
          }
        : observedRoster().sessions[0];
      assert(described);
      const host = goalHost({
        "sessions.list": archived
          ? { ...createSessionsListResult(), sessions: [] }
          : observedRoster(),
        "sessions.describe": { session: described },
      });
      if (archived) {
        await host.sessions.refresh({ limit: 1, search: "another conversation", force: true });
      }
      const held = archived
        ? host.sessions.observeRow({ key: host.sessionKey, agentId: "main" }, () => {})
        : undefined;
      onTestFinished(() => held?.dispose());
      expect(chatGoalRecovery(host)).toMatchObject({ retired: "expired" });
      expect(sessionStorage.getItem(sessionStorage.key(0)!)).toBe('"expired"');
      expect(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
      expect(await chatGoalRecovery(host)?.onCheck()).toBe(true);
      expect(host.request).toHaveBeenCalledWith(
        "sessions.describe",
        { key: host.sessionKey },
        { timeoutMs: 30_000 },
      );
      if (held) {
        expect(held.row).toMatchObject(described);
        expect(host.sessions.state.result?.sessions).toEqual([]);
      } else {
        expect(
          host.request.mock.calls.filter(([method]) => method === "sessions.list"),
        ).toHaveLength(1);
      }
      expect(
        host.request.mock.calls.filter(([method]) => method.startsWith("sessions.goal.")),
      ).toHaveLength(0);
      expect(chatGoalRecovery(host)).toBeUndefined();
      expect(sessionStorage.length).toBe(0);
    },
  );

  it.each(["query", "target", "connection"] as const)(
    "retains expired recovery after %s changes during the roster read",
    async (invalidation) => {
      await expireSavedEdit();
      const pending = createDeferred<SessionsListResult>();
      let reads = 0;
      const host = goalHost({
        "sessions.list": () =>
          ++reads === 1 || invalidation !== "query"
            ? pending.promise
            : { ...createSessionsListResult(), sessions: [] },
        "sessions.goal.update": { status: "updated", goalId: goal.id, goal },
      });
      const originalSessionKey = host.sessionKey;
      const originalSessionId = host.currentSessionId;
      const connection =
        invalidation === "connection" ? createGatewayHarness(host.client!) : undefined;
      if (connection) {
        const sessions = createTestSessionCapability(connection.gateway);
        sessions.reconcile(observedRoster().sessions[0]);
        host.sessions = sessions;
        onTestFinished(() => sessions.dispose());
      }
      const check = chatGoalRecovery(host)?.onCheck();
      await vi.waitFor(() => expect(reads).toBe(1));
      expect(host.request.mock.calls.filter(([method]) => method === "sessions.list")).toHaveLength(
        1,
      );
      let request = host.request;
      let replacement: ReturnType<typeof host.sessions.refresh> | undefined;
      if (invalidation === "query") {
        replacement = host.sessions.refresh({ agentId: "another-agent", force: true });
      } else if (invalidation === "target") {
        host.sessionKey = "agent:main:replacement";
        host.currentSessionId = "replacement-session";
      } else if (connection) {
        const next = goalHost({
          "sessions.list": () => {
            throw new Error("Replacement unavailable");
          },
          "sessions.subscribe": { subscribed: true },
          "sessions.goal.update": { status: "updated", goalId: goal.id, goal },
        });
        request = next.request;
        host.client = next.client;
        host.connectionEpoch += 1;
        connection.publish(false);
        connection.publish(true, host.client);
      }
      pending.resolve(observedRoster());
      const outcome = await check;
      await replacement;
      if (invalidation === "query") {
        expect(host.sessions.state.agentId).toBe("another-agent");
      }
      expect.soft(outcome).toBe(false);
      expect.soft(sessionStorage.length).toBe(1);
      host.sessionKey = originalSessionKey;
      host.currentSessionId = originalSessionId;
      expect.soft(chatGoalRecovery(host)).toMatchObject({ retired: "expired" });
      expect.soft(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
      expect
        .soft(request.mock.calls.filter(([method]) => method === "sessions.goal.update"))
        .toHaveLength(0);
    },
  );

  it("retains same-principal recovery on reconnect but retires old-account payloads", async () => {
    const host = goalHost();
    await mutateChatGoal(host, {
      action: "edit",
      goalId: goal.id,
      objective: "Private literal edit",
    });
    retireStoredGoalOperations(host.settings.gatewayUrl ?? "", host.client!.recoveryScope);
    expect(chatGoalRecovery(host)).toBeDefined();
    retireStoredGoalOperations(host.settings.gatewayUrl ?? "", "different-principal");
    expect(sessionStorage.length).toBe(0);
    expect(chatGoalRecovery(host)).toBeUndefined();
    expect(host.request).toHaveBeenCalledOnce();
  });

  it("does not let a captured recovery button reconcile another conversation", async () => {
    const host = goalHost();
    await mutateChatGoal(host, { action: "resume", goalId: goal.id });
    const firstRecovery = chatGoalRecovery(host);
    host.sessionKey = "agent:main:other";
    host.currentSessionId = "session-b";
    host.hello!.features!.capabilities = [GOAL_STATE_GUARD];
    // The new chat has no Goal snapshot yet. Don't downgrade a guarded request.
    expect(await mutateChatGoal(host, { action: "resume", goalId: "goal-b" })).toBe(false);
    expect(host.request).toHaveBeenCalledOnce();
    host.hello!.features!.capabilities = [];
    await mutateChatGoal(host, { action: "resume", goalId: "goal-b" });
    expect(host.request).toHaveBeenCalledTimes(2);
    await firstRecovery?.onCheck();
    expect(host.request).toHaveBeenCalledTimes(2);
  });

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
      expect(chatGoalRecovery(host)).toBeUndefined();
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
      mutateChatGoal(host, { action: "resume", goalId: goal.id, expectedResume: activeGoal });

    for (const row of [
      { ...idle, activeRunIds: undefined },
      { ...idle, hasActiveSubagentRun: true },
      { ...idle, sessionId: "replacement-session" },
      { ...idle, goal },
      { ...idle, goal: { ...activeGoal, id: "replacement-goal" } },
      { ...idle, goal: { ...activeGoal, objective: "A different task" } },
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
    expect(sessionStorage.length).toBe(0);

    applyChatPendingInputs(host, { items: [], total: 0, queuedCount: 0 });
    expect(await resume()).toBe(true);
    expect(host.request.mock.calls[0]?.[1]).not.toHaveProperty("expectedGoalStateHash");
    expect(host.request).toHaveBeenCalledExactlyOnceWith(
      "sessions.goal.update",
      expect.objectContaining({ action: "resume", sessionId: "session-a", goalId: goal.id }),
      expect.anything(),
    );
  });

  it("requires a fresh Resume after the displayed budget is exhausted", async () => {
    const active: SessionGoal = { ...goal, status: "active", tokenBudget: 12 };
    const limited: SessionGoal = { ...active, status: "budget_limited", tokensUsed: 12 };
    const host = goalHost({
      "sessions.goal.update": {
        status: "started",
        goalId: goal.id,
        runId: "budget-run",
        goal: active,
      },
    });
    host.hello!.features!.capabilities = [GOAL_STATE_GUARD];
    host.sessionsResult!.sessions[0]!.goal = limited;
    const resume = (expectedResume: SessionGoal) =>
      mutateChatGoal(host, { action: "resume", goalId: goal.id, expectedResume });
    expect(await resume(active)).toBe(false);
    expect(host.request).not.toHaveBeenCalled();
    expect(await resume(limited)).toBe(true);
    expect(host.request.mock.calls[0]?.[1]).toHaveProperty("expectedGoalStateHash");
  });

  it("retires a busy Resume refusal without retrying and permits a distinct later Resume", async () => {
    vi.useFakeTimers();
    const pending = createDeferred<never>();
    let busy = true;
    const host = goalHost({
      "sessions.goal.update": () =>
        busy ? pending.promise : { status: "started", goalId: goal.id, runId: "new-run", goal },
    });
    const submitted = mutateChatGoal(host, { action: "resume", goalId: goal.id });
    await vi.waitFor(() => expect(host.request).toHaveBeenCalledOnce());
    const captured = chatGoalRecovery(host);
    const original = host.request.mock.calls[0]?.[1];
    pending.reject(
      new GatewayRequestError({
        code: "UNAVAILABLE",
        message: "Session is busy; wait for the active run to finish.",
        details: { reason: "goal-session-busy" },
      }),
    );
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await submitted).toBe(false);
    expect(host.chatError).toBe("Session is busy; wait for the active run to finish.");
    expect(chatGoalRecovery(host)).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
    await captured?.onCheck();
    expect(host.request).toHaveBeenCalledOnce();

    busy = false;
    expect(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(true);
    expect(host.request).toHaveBeenCalledTimes(2);
    expect(host.request.mock.calls[1]?.[1]).toMatchObject({ action: "resume", goalId: goal.id });
    assert(isRecord(original));
    expect(host.request.mock.calls[1]?.[1]).not.toMatchObject({
      operationId: original.operationId,
    });
    expect(chatGoalRecovery(host)).toBeUndefined();
    expect(sessionStorage.length).toBe(0);
  });

  it.each(["goal-invalid"])(
    "retires definitive %s rejection instead of arming a future mutation",
    async (reason) => {
      const pending = createDeferred<never>();
      const host = goalHost({ "sessions.goal.update": () => pending.promise });
      const submitted = mutateChatGoal(host, { action: "resume", goalId: goal.id });
      const captured = chatGoalRecovery(host);
      pending.reject(
        new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Goal update is invalid",
          details: reason === "invalid" ? { code: "GOAL_OPERATION_REJECTED", reason } : { reason },
        }),
      );
      expect(await submitted).toBe(false);
      expect(host.chatError).toContain("Goal update is invalid");
      expect(chatGoalRecovery(host)).toBeUndefined();
      expect(sessionStorage.length).toBe(0);
      await captured?.onCheck();
      expect(host.request).toHaveBeenCalledOnce();
    },
  );

  it.each([{ reason: "expired", crossesBoundary: true }])(
    "retains a payload-free fence on server $reason (clock crosses boundary=$crossesBoundary)",
    async ({ reason, crossesBoundary }) => {
      const pending = createDeferred<never>();
      let requests = 0;
      const host = goalHost({
        "sessions.goal.update": () => {
          if (++requests === 1) {
            throw new Error("ACK lost");
          }
          return pending.promise;
        },
      });
      await mutateChatGoal(host, { action: "edit", goalId: goal.id, objective: "Private edit" });
      const original = host.request.mock.calls[0]?.[1];
      if (!isRecord(original) || typeof original.issuedAtMs !== "number") {
        throw new Error("Expected saved Goal timestamp");
      }
      const expiresAt = original.issuedAtMs + 24 * 60 * 60 * 1000;
      const now = vi.spyOn(Date, "now").mockReturnValue(expiresAt - 1);
      const check = chatGoalRecovery(host)?.onCheck();
      await vi.waitFor(() => expect(host.request.mock.calls[1]?.[1]).toEqual(original));
      // The server can cross its receipt boundary in flight or have a clock ahead of the UI.
      if (crossesBoundary) {
        now.mockReturnValue(expiresAt + 1);
      }
      pending.reject(
        new GatewayRequestError({
          code: "INVALID_REQUEST",
          message: "Goal operation expired; review the current Goal before trying again.",
          details: reason === "expired" ? { code: "GOAL_OPERATION_REJECTED", reason } : { reason },
        }),
      );
      expect(await check).toBe(false);
      expect.soft(chatGoalRecovery(host)).toMatchObject({ retired: "expired" });
      expect.soft(sessionStorage.getItem(sessionStorage.key(0)!)).toBe('"expired"');
      expect.soft(await mutateChatGoal(host, { action: "resume", goalId: goal.id })).toBe(false);
      expect.soft(requests).toBe(2);
      const reloaded = goalHost({
        "sessions.list": () => {
          throw new Error("Current goal unavailable");
        },
      });
      expect.soft(chatGoalRecovery(reloaded)).toMatchObject({ retired: "expired" });
      expect.soft(await chatGoalRecovery(reloaded)?.onCheck()).toBe(false);
      expect.soft(chatGoalRecovery(reloaded)).toMatchObject({ retired: "expired" });
    },
  );
});
