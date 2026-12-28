import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { createMinimalRunAgentTurnParams } from "../../../auto-reply/reply/agent-runner-execution.test-support.js";
import { prepareReplySubagentContinuation } from "../../../auto-reply/reply/agent-runner-subagent.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../../config/config.js";
import { replaceSessionEntry } from "../../../config/sessions/session-accessor.sqlite-entry.js";
import { projectPublicSessionEntry } from "../../../config/sessions/session-entry-projection.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../../gateway/session-utils-store-worker.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { bindLaunchTurn, prepareLaunchTurn, reserveTaskLaunch } from "./subagent-launch-budget.js";

const dirs = createTempDirTracker();
const parent = { agentId: "main", sessionKey: "agent:main:fixture", sessionId: "root" };
const read = async ({ sessionKey, agentId }: typeof parent) => {
  const target = await resolveGatewaySessionStoreTargetInWorker({
    key: sessionKey,
    cfg: {},
    agentId,
    projection: "full",
  });
  const entry = target.store[target.canonicalKey];
  assert(entry);
  return entry;
};
const launch = async (caller: typeof parent, turnId: string, requestId: string) =>
  reserveTaskLaunch({ ...caller, limit: 3, turnId, requestId, entry: await read(caller) });
beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", dirs.make("native-launch-"));
  setRuntimeConfigSnapshot({});
});
afterEach(async () => {
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  resetConfigRuntimeState();
  vi.unstubAllEnvs();
  dirs.cleanup();
});

it("serializes the last slot across nested parents and preserves it for a recovered wake", async () => {
  const left = { ...parent, sessionKey: "agent:main:subagent:left", sessionId: "left" };
  const right = { ...parent, sessionKey: "agent:main:subagent:right", sessionId: "right" };
  for (const { sessionId, ...scope } of [parent, left, right]) {
    await replaceSessionEntry(scope, { sessionId, updatedAt: 1 });
  }
  for (const child of [left, right]) {
    const reserved = await launch(parent, "root-turn", child.sessionId);
    assert("origin" in reserved);
    await reserved.bindTurn({ ...child, runId: child.sessionId });
    await reserved.releaseUnsent();
    await bindLaunchTurn(reserved.origin, { ...parent, runId: "wake" });
  }
  const siblings = await Promise.all(
    [left, right].map((child) => launch(child, child.sessionId, "same-call-id")),
  );
  expect(siblings.filter((slot) => "error" in slot)).toEqual([
    { error: expect.stringContaining("maxLaunchesPerTask") },
  ]);
  const winner = siblings.find((slot) => "origin" in slot);
  assert(winner && "origin" in winner);
  winner.dispatch();
  await winner.releaseUnsent();
  await closeOpenClawAgentDatabasesAsync();
  expect(await launch(parent, "wake", "next")).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask"),
  });
  expect(await launch(parent, "root-turn", "left")).toEqual({
    error: expect.stringContaining("already reserved"),
  });
  const recorded = await read(parent);
  expect(recorded.updatedAt).toBe(1);
  expect(projectPublicSessionEntry(recorded)).not.toHaveProperty("subagentTaskLaunches");
  expect(projectPublicSessionEntry(recorded)).not.toHaveProperty("subagentLaunchTurns");
  const fresh = await launch(parent, "new-turn", "left");
  assert("origin" in fresh);
  await fresh.releaseUnsent();
  const replacement = await launch(parent, "new-turn", "left");
  assert("origin" in replacement);
  replacement.dispatch();
  await fresh.releaseUnsent();
  expect(await launch(parent, "new-turn", "left")).toEqual({
    error: expect.stringContaining("already reserved"),
  });
});

it("allows the first child after an unspent root resumes", async () => {
  await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
  await prepareLaunchTurn({ ...parent, runId: "wake" }, "original");
  const first = await launch(parent, "wake", "first");
  assert("origin" in first);
  expect(first.origin.taskId).toBe("original");
});

it("does not recreate a missing origin after history eviction or session replacement", async () => {
  const scope = { agentId: "main", sessionKey: "agent:main:history" };
  const entry = { sessionId: "old", updatedAt: 1 };
  await replaceSessionEntry(scope, {
    ...entry,
    subagentTaskLaunches: Array.from({ length: 32 }, (_, i) => ({
      taskId: String(i),
      updatedAt: 0,
      requests: ["spent"],
    })),
  });
  const request = { ...scope, entry, turnId: "new-turn", requestId: "call", limit: 2 };
  const fresh = await reserveTaskLaunch(request);
  assert("origin" in fresh);
  fresh.dispatch();
  const pruned = await read({ ...scope, sessionId: entry.sessionId });
  expect(pruned).toMatchObject({ subagentLaunchHistoryPruned: true });
  expect(projectPublicSessionEntry(pruned)).not.toHaveProperty("subagentLaunchHistoryPruned");
  const evicted = { ...fresh.origin, taskId: "0" };
  const continuation = {
    ...request,
    entry: {
      ...entry,
      subagentLaunchTurns: [{ runId: request.turnId, origin: evicted, updatedAt: 1 }],
    },
  };
  expect(await reserveTaskLaunch(continuation)).toEqual({
    error: expect.stringContaining("could not verify"),
  });
  await prepareLaunchTurn({ ...scope, sessionId: entry.sessionId, runId: "resume-of-0" }, "0");
  const resumed = await reserveTaskLaunch({
    ...request,
    entry: await read({ ...scope, sessionId: entry.sessionId }),
    turnId: "resume-of-0",
  });
  expect(resumed).toEqual({ error: expect.stringContaining("could not verify") });
  await replaceSessionEntry(scope, { sessionId: "new", updatedAt: 2 });
  expect(await reserveTaskLaunch({ ...request, requestId: "late" })).toEqual({
    error: expect.stringContaining("could not verify"),
  });
  await expect(
    bindLaunchTurn(fresh.origin, { ...scope, sessionId: "old", runId: "late" }),
  ).rejects.toThrow("could not verify");
});

it("never reopens a spent root or wake after 32 later independent tasks", async () => {
  const scope = { agentId: "main", sessionKey: "agent:main:busy" };
  const entry = { sessionId: "same-chat", updatedAt: 1 };
  await replaceSessionEntry(scope, entry);
  const start = (turnId: string) =>
    reserveTaskLaunch({ ...scope, entry, turnId, requestId: "call", limit: 1 });
  const original = await start("first");
  assert("origin" in original);
  original.dispatch();
  await bindLaunchTurn(original.origin, {
    ...scope,
    sessionId: entry.sessionId,
    runId: "early-wake",
  });
  for (let i = 0; i < 32; i++) {
    const next = await start("new-" + i);
    assert("origin" in next);
    next.dispatch();
    await bindLaunchTurn(next.origin, { ...scope, sessionId: entry.sessionId, runId: "wake-" + i });
  }
  await closeOpenClawAgentDatabasesAsync();
  const target = await resolveGatewaySessionStoreTargetInWorker({
    cfg: {},
    key: scope.sessionKey,
    agentId: scope.agentId,
    projection: "full",
  });
  const reopened = target.store[target.canonicalKey];
  assert(reopened);
  expect(
    await reserveTaskLaunch({
      ...scope,
      entry: reopened,
      turnId: "early-wake",
      requestId: "new-child",
      limit: 1,
    }),
  ).toHaveProperty("error");
  expect(await start("first")).toHaveProperty("error");
  expect(
    await reserveTaskLaunch({ ...scope, entry, turnId: "first", requestId: "different", limit: 1 }),
  ).toHaveProperty("error");
  expect(await start("independent")).toHaveProperty("origin");
});

it("keeps the same root through successive host-bound resumptions", async () => {
  await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
  const root = await launch(parent, "start", "first");
  assert("origin" in root);
  root.dispatch();
  for (const [turnId, resumesRunId] of [
    ["second", "start"],
    ["third", "second"],
  ] as const) {
    const claim = claimAgentRunContext(turnId, { ...parent, resumesRunId }, { trackOwner: true });
    assert(claim);
    try {
      const next = await launch(parent, turnId, "launch");
      assert("origin" in next);
      expect(next.origin).toEqual(root.origin);
      next.dispatch();
    } finally {
      releaseAgentRunContext(turnId, claim);
    }
  }
  expect(await launch(parent, "third", "more")).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask"),
  });
});

async function prepareTurn(runId: string, resumesRunId?: string) {
  const cfg = { agents: { defaults: { subagents: { maxLaunchesPerTask: 1 } } } };
  const entry = await read(parent);
  const turn = createMinimalRunAgentTurnParams();
  turn.sessionKey = parent.sessionKey;
  turn.getActiveSessionEntry = () => entry;
  turn.followupRun.run.agentId = parent.agentId;
  turn.followupRun.run.sessionId = parent.sessionId;
  if (resumesRunId) {
    turn.followupRun.run.internalEventExecution = {
      resumesRunId,
      onStarted: vi.fn(),
      onTerminal: vi.fn(),
    };
  }
  const admission = prepareSystemAgentRunAdmission(cfg, runId, parent.agentId, "fixture");
  const claim = claimAgentRunContext(runId, { ...parent, resumesRunId }, { trackOwner: true });
  try {
    await prepareReplySubagentContinuation(turn, runId, cfg, admission);
  } finally {
    admission.close();
    releaseAgentRunContext(runId, claim);
  }
  await closeOpenClawAgentDatabasesAsync();
}

it("retains a spent budget through a resume that starts no children", async () => {
  const entry = { sessionId: parent.sessionId, updatedAt: 1 };
  await replaceSessionEntry(parent, entry);
  const first = await reserveTaskLaunch({
    ...parent,
    entry,
    limit: 1,
    turnId: "A",
    requestId: "only",
  });
  assert("origin" in first);
  first.dispatch();
  await prepareTurn("A");
  await prepareTurn("B", "A");
  await prepareTurn("C", "B");
  expect(
    await reserveTaskLaunch({
      ...parent,
      entry: await read(parent),
      limit: 1,
      turnId: "C",
      requestId: "next",
    }),
  ).toEqual({ error: expect.stringContaining("maxLaunchesPerTask") });
});

it("keeps a fresh root's first launch available after unrelated history was pruned", async () => {
  await replaceSessionEntry(parent, {
    sessionId: parent.sessionId,
    updatedAt: 1,
    subagentLaunchHistoryPruned: true,
  });
  await prepareTurn("new-task");
  await prepareTurn("resumed-task", "new-task");
  const request = { ...parent, entry: await read(parent), limit: 1, turnId: "resumed-task" };
  const first = await reserveTaskLaunch({ ...request, requestId: "first" });
  expect(first).toMatchObject({ origin: { taskId: "new-task" } });
  expect(await reserveTaskLaunch({ ...request, requestId: "second" })).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask"),
  });
});

it("retains the original budget while a nested descendant is still active", async () => {
  await replaceSessionEntry(parent, {
    sessionId: parent.sessionId,
    updatedAt: 1,
    subagentTaskLaunches: Array.from({ length: 32 }, (_, i) => ({
      taskId: String(i),
      updatedAt: 0,
      requests: ["used"],
    })),
  });
  const origin = { ...parent, taskId: "0" };
  const leaf = createSubagentRunRecord({
    runId: "active-leaf",
    createdAt: Date.now(),
    requesterSessionKey: "agent:main:subagent:middle",
    childAgentId: "main",
    childSessionKey: "agent:main:subagent:leaf",
    childSessionIdentity: { sessionId: "leaf" },
    launchOrigin: origin,
    execution: { status: "running", startedAt: Date.now() },
  });
  subagentRuns.set(leaf.runId, leaf);
  try {
    const other = await launch(parent, "new-turn", "fresh");
    assert("origin" in other);
    const request = {
      agentId: "main",
      sessionKey: leaf.childSessionKey,
      entry: { sessionId: "leaf" },
      turnId: leaf.runId,
      limit: 2,
    };
    const nested = await reserveTaskLaunch({ ...request, requestId: "next" });
    expect(nested).toMatchObject({ origin });
    expect(await reserveTaskLaunch({ ...request, requestId: "extra" })).toEqual({
      error: expect.stringContaining("maxLaunchesPerTask"),
    });
  } finally {
    subagentRuns.delete(leaf.runId);
  }
});

it.each(["spent", "fresh", "expired", "resumed"] as const)(
  "binds an owned persistent child follow-up before dispatch (%s sender)",
  async (sender) => {
    const { dispatchSessionsSendFollowup } = await import("../../tools/sessions-send-followup.js");
    const cfg = { agents: { defaults: { subagents: { maxLaunchesPerTask: 1 } } } };
    const child = {
      agentId: "main",
      sessionKey: "agent:main:subagent:persistent",
      sessionId: "persistent",
    };
    for (const scope of [parent, child]) {
      await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
    }
    const only = await reserveTaskLaunch({
      ...parent,
      entry: await read(parent),
      turnId: sender === "spent" ? "top" : "earlier",
      limit: 1,
      requestId: "only",
    });
    assert("origin" in only);
    await only.bindTurn({ ...child, runId: "original-child" });
    if (sender === "resumed") {
      const claim = claimAgentRunContext(
        "top",
        { ...parent, resumesRunId: "earlier" },
        { trackOwner: true },
      );
      assert(claim);
      onTestFinished(() => releaseAgentRunContext("top", claim));
    }
    if (sender === "expired") {
      await bindLaunchTurn({ ...parent, taskId: "pruned-task" }, { ...parent, runId: "top" });
    }
    const runId = "parent-followup";
    const target = await resolveGatewaySessionStoreTargetInWorker({
      key: child.sessionKey,
      cfg,
      agentId: child.agentId,
      projection: "full",
    });
    let outcome: string | undefined;
    const callGateway = async () => {
      const attempt = await reserveTaskLaunch({
        ...child,
        entry: await read(child),
        turnId: runId,
        limit: 1,
        requestId: "nested",
      });
      outcome = "error" in attempt ? attempt.error : "accepted";
      throw new Error("fixture ends at dispatch");
    };
    const requester = { requesterSessionKey: parent.sessionKey, requesterAgentId: parent.agentId };
    await dispatchSessionsSendFollowup(
      {
        cfg,
        callGateway,
        runId,
        sessionKey: child.sessionKey,
        sessionStoreTarget: target,
        sendParams: {
          agentId: child.agentId,
          message: "continue",
          idempotencyKey: runId,
          inputProvenance: { kind: "inter_session", sourceSessionKey: parent.sessionKey },
          sourceReplyDeliveryMode: "message_tool_only",
        },
      },
      {
        ...requester,
        callGateway,
        displayKey: child.sessionKey,
        replyTimeoutMs: 0,
        replyMode: "one-way",
        requesterSession: { sessionId: parent.sessionId },
        targetAgentId: child.agentId,
        targetSessionKey: child.sessionKey,
      },
      {
        ...requester,
        message: "continue",
        ownChild: true,
        nativeChild: true,
        requesterTurnRunId: "top",
        targetSession: { sessionId: child.sessionId },
      },
    );
    if (sender === "fresh") {
      expect(outcome).toBe("accepted");
      expect(
        await reserveTaskLaunch({
          ...parent,
          entry: await read(parent),
          turnId: "top",
          limit: 1,
          requestId: "another",
        }),
      ).toEqual({ error: expect.stringContaining("maxLaunchesPerTask") });
    } else {
      expect(outcome).toContain(sender === "expired" ? "could not verify" : "maxLaunchesPerTask");
    }
    expect(await launch(child, "new-user", "nested")).toHaveProperty("origin");
  },
);
