import "../../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import type { RunEmbeddedAgentParams } from "../../agents/embedded-agent-runner/run/params.js";
import { runEmbeddedAgent } from "../../agents/embedded-agent.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { getRuntimeConfigSnapshot } from "../../config/config.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  createSessionGoal,
  getSessionGoal,
  setSessionGoalWait,
} from "../../config/sessions/goals.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION, type SessionEntry } from "../../config/sessions/types.js";
import {
  CRON_RUN_ENDED_ERROR,
  issueEndedCronRunContinuation,
  type EndedCronRunContinuation,
} from "../../infra/agent-run-registry.automation.js";
import { resetSystemEventsForTest } from "../../infra/system-events.js";
import * as gatewayWork from "../../process/gateway-work-admission.js";
import type { OpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createReplyAgentDefaults } from "./get-reply-config.test-support.js";
import {
  buildGoalWaitWakeIdentity,
  disposeGoalWaitTimers,
  GOAL_WAIT_WAKE_MARKER,
  reconcileGoalWait,
} from "./goal-wait.js";
import {
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "./session-event-handoff.js";
import {
  configureEventState,
  runEventFixture,
  startEmbeddedTurn,
} from "./session-event.test-support.js";

// mock-isolation: only the model runner is synthetic; capture, enqueue, admission,
// dispatch and the goal-wait handoff are the shipped code path.
vi.mock("../../agents/embedded-agent-runner/run.js", () => ({ runEmbeddedAgent: vi.fn() }));
const runEmbeddedAgentMock = vi.mocked(runEmbeddedAgent);
// Match Gateway startup: activate the real reply runtimes before timing turn authority.
await Promise.all([
  import("../dispatch.js"),
  import("./get-reply-from-config.runtime.js").then((runtime) =>
    runtime.prewarmConfigDrivenReplyRuntime(),
  ),
]);

afterEach(() => {
  disposeGoalWaitTimers();
  resetSystemEventsForTest();
  gatewayWork.resetGatewayWorkAdmission();
});

async function armDueWait(
  kind: "cron" | "subagent",
  sessionKey: string,
  state: OpenClawTestState,
  options: { continuation?: SessionEntry["cronRunContinuation"] } = {},
) {
  await configureEventState(state, {
    agents: {
      entries: { main: { workspace: state.workspaceDir } },
      defaults: {
        ...createReplyAgentDefaults(state.workspaceDir),
        experimental: { goalWait: true },
      },
    },
  });
  const agentId = "main";
  const storePath = resolveSessionStorePathCore(undefined, { agentId, env: state.env });
  const scope = { sessionKey, storePath };
  const sessionId = `existing-${kind}-session`;
  const now = Date.parse("2026-12-19T03:00:00Z");

  // The wait was armed during an earlier turn. That turn is over before reconciliation:
  // the wake must not depend on its caller identity.
  await withGatewayToolCallerIdentity({ agentId, sessionKey }, async () => {
    await upsertSessionEntryCore(scope, {
      sessionId,
      lifecycleRevision: "rev-1",
      ...(options.continuation ? { cronRunContinuation: options.continuation } : {}),
      updatedAt: 1,
      totalTokens: 10,
      totalTokensFresh: true,
      totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
    } as SessionEntry);
    const goal = await createSessionGoal({ ...scope, objective: "finish the waiting work" });
    const armed = await setSessionGoalWait({
      ...scope,
      goalId: goal.id,
      untilMs: now,
      kind: "duration",
      reason: "waiting for CI",
      now: now - 1_000,
      maxWaitCount: 3,
      maxTotalWaitMs: 60 * 60 * 1000,
    });
    expect(armed.status).toBe("armed");
  });
  const stored = await getSessionGoal({ ...scope, persist: false });
  const goal = stored.goal;
  const wait = goal?.wait;
  if (!goal || !wait) {
    throw new Error("fixture wait was not stored");
  }
  return { agentId, storePath, scope, sessionId, now, goal, wait };
}

const unrestrictedCronContinuation: NonNullable<SessionEntry["cronRunContinuation"]> = {
  lifecycleRevision: "rev-1",
  phase: "ready",
  toolsAllow: ["*"],
  scheduledToolPolicy: { version: 1, mode: "trusted" },
};

async function verifyReconciledWaitWake(
  kind: "cron" | "subagent",
  sessionKey: string,
  state: OpenClawTestState,
) {
  const { agentId, storePath, scope, sessionId, now } = await armDueWait(
    kind,
    sessionKey,
    state,
    kind === "cron" ? { continuation: unrestrictedCronContinuation } : undefined,
  );
  runEmbeddedAgentMock.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
    await startEmbeddedTurn(params, "goal wait wake");
    return { payloads: [{ text: "Goal continues" }], meta: { durationMs: 1 } };
  });
  expect((await getSessionGoal({ sessionKey, storePath, persist: false })).sessionId).toBe(
    sessionId,
  );

  const outcome = await reconcileGoalWait({
    sessionKey,
    storePath,
    agentId,
    enabled: true,
    now: now + 5_000,
  });
  expect(outcome).toBe("woke");

  await vi.waitFor(() => expect(runEmbeddedAgentMock).toHaveBeenCalledOnce());
  const turn = runEmbeddedAgentMock.mock.calls[0]?.[0];
  expect(turn).toMatchObject({ sessionKey, sessionId, trigger: "event" });
  if (kind === "cron") {
    // Control: an unrestricted stored continuation keeps the ordinary wake surface.
    expect(turn?.toolsAllow).toEqual(["*"]);
    expect(turn?.scheduledToolPolicy).toEqual({ version: 1, mode: "trusted" });
  } else {
    expect(turn?.toolsAllow).toBeUndefined();
    expect(turn?.scheduledToolPolicy).toBeUndefined();
  }
  expect(turn?.prompt).toContain(GOAL_WAIT_WAKE_MARKER);
  expect(turn?.prompt).toContain("waiting for CI");
  expect((await getSessionGoal({ ...scope, persist: false })).goal?.wait).toBeUndefined();

  // Let the detached event settle; the owner gets exactly one follow-up turn.
  await vi.waitFor(() => expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0));
  expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
}

it("reconciliation wakes a cron goal wait on its own existing session through the production handoff", async ({
  onTestFinished,
}) => {
  // Native SQLite fixture for the cron path; the wait itself lives in the real agent store.
  await runEventFixture("goal-wait-wake-cron", onTestFinished, (state) =>
    verifyReconciledWaitWake("cron", "agent:main:cron:job:run:id", state),
  );
});

it("reconciliation wakes a subagent goal wait on its own existing session through the production handoff", async ({
  onTestFinished,
}) => {
  await runEventFixture("goal-wait-wake-subagent", onTestFinished, (state) =>
    verifyReconciledWaitWake("subagent", "agent:main:subagent:child", state),
  );
});

it("refuses an ordinary or spoofed session event on an ended cron run session", async ({
  onTestFinished,
}) => {
  await runEventFixture("goal-wait-negative-cron", onTestFinished, async (state) => {
    const sessionKey = "agent:main:cron:job:run:id";
    const { agentId, storePath, sessionId, now, goal, wait } = await armDueWait(
      "cron",
      sessionKey,
      state,
      { continuation: unrestrictedCronContinuation },
    );
    runEmbeddedAgentMock.mockReset();
    const target = await captureSessionEventTargetForHost(agentId, sessionKey, {});
    expect(target.sessionId).toBe(sessionId);
    const sourceTurnId = buildGoalWaitWakeIdentity({
      agentId,
      sessionKey,
      goalId: goal.id,
      wait,
      sessionId,
    });
    const text = `Advance the active goal: ${goal.objective} ${GOAL_WAIT_WAKE_MARKER} (reason: waiting for CI)`;
    const options = {
      agentId,
      sessionKey,
      source: "session_state" as const,
      replyExpectation: "optional" as const,
      expectedTarget: target,
      sourceTurnId,
    };
    expect(() => enqueueSessionEventForHost(text, options)).toThrow(CRON_RUN_ENDED_ERROR);
    const spoofed = { assertCurrent: () => {} } as unknown as EndedCronRunContinuation;
    expect(() =>
      enqueueSessionEventForHost(text, { ...options, endedCronRunContinuation: spoofed }),
    ).toThrow(CRON_RUN_ENDED_ERROR);
    const foreign = issueEndedCronRunContinuation({
      sessionKey: "agent:main:cron:other:run:other",
      assertCurrent: () => {},
      policy: { toolsAllow: ["*"] },
    });
    expect(() =>
      enqueueSessionEventForHost(text, { ...options, endedCronRunContinuation: foreign }),
    ).toThrow(CRON_RUN_ENDED_ERROR);
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    const stored = await getSessionGoal({ sessionKey, storePath, persist: false, now });
    expect(stored.goal?.wait?.setAtMs).toBe(wait.setAtMs);
  });
});

it("runs a cron goal-wait wake under the stored continuation tool policy", async ({
  onTestFinished,
}) => {
  await runEventFixture("goal-wait-wake-cron-policy", onTestFinished, async (state) => {
    const sessionKey = "agent:main:cron:job:run:id";
    const continuation: NonNullable<SessionEntry["cronRunContinuation"]> = {
      lifecycleRevision: "rev-1",
      phase: "ready",
      toolsAllow: ["read"],
      scheduledToolPolicy: {
        version: 1,
        mode: "account",
        ownerSessionKey: "agent:main:main",
        ownerAccountId: "acct-1",
      },
      scheduledToolCallerOrigin: { kind: "external", channel: "whatsapp" },
    };
    const { agentId, storePath, now } = await armDueWait("cron", sessionKey, state, {
      continuation,
    });
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
      await startEmbeddedTurn(params, "goal wait wake");
      return { payloads: [{ text: "Goal continues" }], meta: { durationMs: 1 } };
    });

    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath,
      agentId,
      enabled: true,
      now: now + 5_000,
    });
    expect(outcome).toBe("woke");

    await vi.waitFor(() => expect(runEmbeddedAgentMock).toHaveBeenCalledOnce());
    const turn = runEmbeddedAgentMock.mock.calls[0]?.[0];
    expect(turn?.toolsAllow).toEqual(["read"]);
    expect(turn?.scheduledToolPolicy).toEqual({
      version: 1,
      mode: "account",
      ownerSessionKey: "agent:main:main",
      ownerAccountId: "acct-1",
      ownerOrigin: { kind: "external", channel: "whatsapp" },
    });
    expect(
      (await getSessionGoal({ sessionKey, storePath, persist: false })).goal?.wait,
    ).toBeUndefined();
    await vi.waitFor(() => expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0));
    expect(runEmbeddedAgentMock).toHaveBeenCalledOnce();
  });
});

it("fails closed when the cron continuation marker is missing", async ({ onTestFinished }) => {
  await runEventFixture("goal-wait-wake-cron-missing-marker", onTestFinished, async (state) => {
    const sessionKey = "agent:main:cron:job:run:id";
    const { agentId, storePath, now, wait } = await armDueWait("cron", sessionKey, state);
    runEmbeddedAgentMock.mockReset();

    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath,
      agentId,
      enabled: true,
      now: now + 5_000,
    });
    expect(outcome).toBe("unaccepted");
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    const stored = await getSessionGoal({ sessionKey, storePath, persist: false, now });
    expect(stored.goal?.wait?.setAtMs).toBe(wait.setAtMs);
  });
});

it("fails closed when the stored continuation policy cannot be normalized", async ({
  onTestFinished,
}) => {
  await runEventFixture("goal-wait-wake-cron-bad-policy", onTestFinished, async (state) => {
    const sessionKey = "agent:main:cron:job:run:id";
    const continuation = {
      lifecycleRevision: "rev-1",
      phase: "ready",
      toolsAllow: ["read"],
      scheduledToolPolicy: { version: 99, mode: "trusted" },
    } as unknown as NonNullable<SessionEntry["cronRunContinuation"]>;
    const { agentId, storePath, now, wait } = await armDueWait("cron", sessionKey, state, {
      continuation,
    });
    runEmbeddedAgentMock.mockReset();

    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath,
      agentId,
      enabled: true,
      now: now + 5_000,
    });
    expect(outcome).toBe("unaccepted");
    expect(runEmbeddedAgentMock).not.toHaveBeenCalled();
    const stored = await getSessionGoal({ sessionKey, storePath, persist: false, now });
    expect(stored.goal?.wait?.setAtMs).toBe(wait.setAtMs);
  });
});

it("re-admits an accepted cron goal-wait wake after a config publication", async ({
  onTestFinished,
}) => {
  await runEventFixture("goal-wait-wake-cron-readmission", onTestFinished, async (state) => {
    const sessionKey = "agent:main:cron:job:run:id";
    const { agentId, storePath, sessionId, now } = await armDueWait("cron", sessionKey, state, {
      continuation: unrestrictedCronContinuation,
    });
    const target = await captureSessionEventTargetForHost(agentId, sessionKey, {});
    expect(target.sessionId).toBe(sessionId);
    const blockerPermit = issueEndedCronRunContinuation({
      sessionKey,
      assertCurrent: () => {},
      policy: { toolsAllow: ["*"] },
    });
    const blockerStarted = createDeferred();
    const releaseBlocker = createDeferred();
    const prompts: string[] = [];
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
      prompts.push(params.prompt);
      if (prompts.length === 1) {
        await startEmbeddedTurn(params, "blocking turn");
        blockerStarted.resolve();
        await releaseBlocker.promise;
      } else {
        await startEmbeddedTurn(params, "goal wait wake");
      }
      return { payloads: [{ text: "NO_REPLY" }], meta: { durationMs: 1 } };
    });
    const blocker = enqueueSessionEventForHost("First admitted work", {
      agentId,
      sessionKey,
      source: "task",
      expectedTarget: target,
      deliver: false,
      endedCronRunContinuation: blockerPermit,
    });
    try {
      await expect(blocker.accepted).resolves.toEqual({ ok: true });
      await blockerStarted.promise;

      const outcome = await reconcileGoalWait({
        sessionKey,
        storePath,
        agentId,
        enabled: true,
        now: now + 5_000,
      });
      expect(outcome).toBe("woke");
      expect(
        (await getSessionGoal({ sessionKey, storePath, persist: false })).goal?.wait,
      ).toBeUndefined();

      setRuntimeConfigSnapshot({
        ...getRuntimeConfigSnapshot(),
        tools: { deny: ["exec"] },
      });
      releaseBlocker.resolve();
      await vi.waitFor(() => expect(prompts.length).toBe(2), { timeout: 5_000 });
      expect(prompts[1]).toContain(GOAL_WAIT_WAKE_MARKER);
      await vi.waitFor(() => expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0), {
        timeout: 5_000,
      });
    } finally {
      releaseBlocker.resolve();
      await Promise.allSettled([blocker.settled]);
    }
  });
});

async function runCronWakeWithContinuation(
  label: string,
  onTestFinished: Parameters<typeof runEventFixture>[1],
  continuation: SessionEntry["cronRunContinuation"],
) {
  let turn: (typeof runEmbeddedAgentMock.mock.calls)[number][0] | undefined;
  await runEventFixture(label, onTestFinished, async (state) => {
    const sessionKey = "agent:main:cron:job:run:id";
    const { agentId, storePath, now } = await armDueWait("cron", sessionKey, state, {
      continuation,
    });
    runEmbeddedAgentMock.mockReset().mockImplementation(async (params: RunEmbeddedAgentParams) => {
      await startEmbeddedTurn(params, "goal wait wake");
      return { payloads: [{ text: "Goal continues" }], meta: { durationMs: 1 } };
    });
    const outcome = await reconcileGoalWait({
      sessionKey,
      storePath,
      agentId,
      enabled: true,
      now: now + 5_000,
    });
    expect(outcome).toBe("woke");
    await vi.waitFor(() => expect(runEmbeddedAgentMock).toHaveBeenCalledOnce());
    turn = runEmbeddedAgentMock.mock.calls[0]?.[0];
    await vi.waitFor(() => expect(gatewayWork.getActiveGatewayRootWorkCount()).toBe(0));
  });
  return turn;
}

it("does not restore a pinned exec grant when the wake cannot enforce the exec target", async ({
  onTestFinished,
}) => {
  const target = { version: 1 as const, host: "gateway" as const };
  const turn = await runCronWakeWithContinuation(
    "goal-wait-wake-cron-exec-pin-unenforced",
    onTestFinished,
    {
      lifecycleRevision: "rev-1",
      phase: "ready",
      toolsAllow: ["read"],
      toolsAllowExecTarget: target,
      toolsAllowExecTargetRequirement: { version: 1, target, grantIndex: 1 },
    },
  );
  expect(turn?.toolsAllow).toEqual(["read"]);
  expect(turn?.scheduledToolPolicy).toBeUndefined();
});

it("restores a pinned exec grant when the scheduled tool policy carries its exec target", async ({
  onTestFinished,
}) => {
  const target = { version: 1 as const, host: "gateway" as const };
  const turn = await runCronWakeWithContinuation(
    "goal-wait-wake-cron-exec-pin-enforced",
    onTestFinished,
    {
      lifecycleRevision: "rev-1",
      phase: "ready",
      toolsAllow: ["read"],
      toolsAllowExecTarget: target,
      toolsAllowExecTargetRequirement: { version: 1, target, grantIndex: 1 },
      scheduledToolPolicy: { version: 1, mode: "trusted" },
    },
  );
  expect(turn?.toolsAllow).toEqual(["read", "exec"]);
  expect(turn?.scheduledToolPolicy).toMatchObject({
    version: 1,
    mode: "trusted",
    execTarget: { host: "gateway" },
  });
});
