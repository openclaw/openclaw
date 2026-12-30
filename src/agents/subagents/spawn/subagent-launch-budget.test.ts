import path from "node:path";
import { afterEach, assert, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { createTempDirTracker } from "../../../../test/helpers/temp-dir.js";
import { createMinimalRunAgentTurnParams } from "../../../auto-reply/reply/agent-runner-execution.test-support.js";
import { prepareReplySubagentContinuation } from "../../../auto-reply/reply/agent-runner-subagent.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../../../config/config.js";
import {
  applySessionEntryOperation,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.sqlite-entry.js";
import {
  projectExecutionSessionEntry,
  projectPublicSessionEntry,
  projectPublicSessionEntryPatch,
} from "../../../config/sessions/session-entry-projection.js";
import { DEDUPE_MAX, DEDUPE_TTL_MS } from "../../../gateway/server-constants.js";
import { resolveGatewaySessionStoreTargetInWorker } from "../../../gateway/session-utils-store-worker.js";
import { claimAgentRunContext, releaseAgentRunContext } from "../../../infra/agent-run-registry.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../../../state/openclaw-state-db.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import {
  createDurableSessionsSendTestRun,
  createSessionsSendTestCaller,
  setSessionsSendTestActiveRun,
} from "../../openclaw-tools.sessions-steering.test-support.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { withGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import {
  bindLaunchTurn,
  prepareLaunchContinuation,
  prepareLaunchTurn,
  reserveTaskLaunch,
} from "./subagent-launch-budget.js";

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
const launch = async (caller: typeof parent, turnId: string, requestId: string, limit = 3) =>
  reserveTaskLaunch({ ...caller, limit, turnId, requestId, entry: await read(caller) });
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
    expect(reserved.wasDispatched()).toBe(false);
    reserved.dispatch();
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
  expect(projectPublicSessionEntry(recorded)).not.toHaveProperty("$subagentTaskLaunches");
  expect(projectPublicSessionEntry(recorded)).not.toHaveProperty("$subagentLaunchTurns");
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

it("keeps native launch accounting separate from saved plugin values", async () => {
  const plugin = {
    subagentLaunchTurns: [{ runId: "root-turn", origin: null, updatedAt: 1 }],
    subagentTaskLaunches: [{ taskId: "root-turn", requests: ["spent"], updatedAt: 1 }],
    subagentLaunchHistoryPruned: "untracked-turn",
  };
  await replaceSessionEntry(parent, {
    sessionId: parent.sessionId,
    updatedAt: 1,
    ...plugin,
    $subagentLaunchHistoryPruned: true,
  });
  const first = await launch(parent, "root-turn", "first", 1);
  expect(first).toMatchObject({ origin: { taskId: "root-turn" } });
  assert("origin" in first);
  first.dispatch();
  await bindLaunchTurn(first.origin, { ...parent, runId: "wake" });
  await applySessionEntryOperation(parent, { kind: "public-fields", patch: { label: "renamed" } });
  const saved = await read(parent);
  expect(saved).toMatchObject({
    ...plugin,
    label: "renamed",
    $subagentLaunchHistoryPruned: true,
    $subagentTaskLaunches: [{ taskId: "root-turn", requests: [expect.any(String)] }],
    $subagentLaunchTurns: [{ runId: "wake", origin: first.origin }],
  });
  for (const project of [
    projectPublicSessionEntry,
    projectExecutionSessionEntry,
    projectPublicSessionEntryPatch,
  ]) {
    const entry = project(saved);
    expect(entry).toMatchObject(plugin);
    for (const slot of Object.keys(plugin)) {
      expect(entry).not.toHaveProperty(`$${slot}`);
    }
  }
  expect(await launch(parent, "wake", "extra", 1)).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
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
    $subagentTaskLaunches: Array.from({ length: 32 }, (_, i) => ({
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
  expect(pruned).toMatchObject({ $subagentLaunchHistoryPruned: true });
  expect(projectPublicSessionEntry(pruned)).not.toHaveProperty("$subagentLaunchHistoryPruned");
  const evicted = { ...fresh.origin, taskId: "0" };
  const continuation = {
    ...request,
    entry: {
      ...entry,
      $subagentLaunchTurns: [{ runId: request.turnId, origin: evicted, updatedAt: 1 }],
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

it("protects replayable tasks, then refuses a wake after the original budget actually ages out", async () => {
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
  const { loadSessionEntry } = await import("../../../config/sessions/session-accessor.js");
  expect(
    loadSessionEntry(scope)?.$subagentTaskLaunches?.some((row) => row.taskId === "first"),
  ).toBe(true);
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(Date.now() + DEDUPE_TTL_MS + 1);
  expect(await start("after-window")).toHaveProperty("origin");
  const old = loadSessionEntry(scope);
  expect(old?.$subagentLaunchHistoryPruned).toBe(true);
  expect(old?.$subagentTaskLaunches?.some((row) => row.taskId === "first")).toBe(false);
  await prepareLaunchTurn({ ...scope, sessionId: entry.sessionId, runId: "late-wake" }, "first");
  const late = loadSessionEntry(scope);
  expect(
    await reserveTaskLaunch({
      ...scope,
      entry: late,
      turnId: "late-wake",
      requestId: "late",
      limit: 1,
    }),
  ).toEqual({ error: expect.stringContaining("could not verify") });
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

async function prepareTurn(
  runId: string,
  resumesRunId?: string,
  whileAdmitted?: () => Promise<void>,
) {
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
    await whileAdmitted?.();
  } finally {
    admission.close();
    releaseAgentRunContext(runId, claim);
  }
  await closeOpenClawAgentDatabasesAsync();
}

it("prepares an internal resume at full link capacity without granting it a new task", async () => {
  const scope = { agentId: parent.agentId, sessionKey: parent.sessionKey };
  const origin = { ...parent, taskId: "original" };
  const links = Array.from({ length: DEDUPE_MAX }, (_, index) => ({
    runId: "retained-" + index,
    origin,
    updatedAt: Date.now(),
  }));
  await replaceSessionEntry(scope, {
    sessionId: parent.sessionId,
    updatedAt: 1,
    $subagentLaunchTurns: links,
  });
  const reserve = async (turnId: string, requestId = "attempt") =>
    reserveTaskLaunch({ ...parent, entry: await read(parent), turnId, requestId, limit: 1 });
  const first = await reserve(origin.taskId);
  assert("origin" in first);
  first.dispatch();
  const untracked = { error: expect.stringContaining("cannot safely track this continuation") };
  await prepareTurn("resumed", origin.taskId, async () => {
    expect(await reserve("resumed")).toEqual(untracked);
  });
  await applySessionEntryOperation(scope, { kind: "public-fields", patch: { label: "renamed" } });
  const updated = await read(parent);
  expect(updated.label).toBe("renamed");
  expect(projectPublicSessionEntry(updated)).not.toHaveProperty("$subagentLaunchHistoryPruned");
  expect(await reserve("resumed")).toEqual(untracked);
  expect(await prepareLaunchTurn({ ...parent, runId: "resumed" })).toBeUndefined();
  await prepareTurn("chained", "resumed");
  expect(await reserve("chained")).toEqual(untracked);
  expect(await reserve(origin.taskId)).toEqual({
    error: expect.stringContaining("already reserved"),
  });
  expect(await reserve(origin.taskId, "another")).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
  });
  expect((await read(parent)).$subagentLaunchTurns).toEqual(links);
  await prepareTurn("user-after-full");
  expect(await reserve("user-after-full")).toMatchObject({ origin: { taskId: "user-after-full" } });
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(Date.now() + DEDUPE_TTL_MS + 1);
  await bindLaunchTurn(first.origin, { ...parent, runId: "after-window" });
  expect((await read(parent)).$subagentLaunchTurns).toHaveLength(32);
  expect(await reserve("resumed", "again")).toEqual(untracked);
  await prepareTurn("after-pruning", "chained");
  expect(await reserve("after-pruning")).toEqual(untracked);
  expect(await reserve("after-pruning", "retry")).toEqual(untracked);
  expect(await reserve("unknown-after-pruning")).toEqual(untracked);
  expect(await reserve(origin.taskId, "after-pruning")).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
  });
});

it("funds the first delegated launch from an unspent verified local resume", async () => {
  const child = {
    agentId: "main",
    sessionKey: "agent:main:subagent:idle-peer",
    sessionId: "peer-child",
  };
  for (const scope of [parent, child]) {
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  }
  await prepareTurn("resuming", "peer-input", async () => {
    const owner = await prepareLaunchTurn({ ...parent, runId: "resuming" });
    assert(owner);
    await bindLaunchTurn(owner, { ...child, runId: "forwarded" });
  });
  const launchChild = async (requestId: string) =>
    reserveTaskLaunch({
      ...child,
      entry: await read(child),
      turnId: "forwarded",
      limit: 1,
      requestId,
    });
  const first = await launchChild("first");
  expect(first).toMatchObject({ origin: { ...parent, taskId: "peer-input" } });
  assert("origin" in first);
  first.dispatch();
  await prepareTurn("retry", "peer-input");
  expect(await launchChild("second")).toEqual({
    error: expect.stringContaining("maxLaunchesPerTask (1/1)"),
  });
  expect((await read(child)).$subagentTaskLaunches).toBeUndefined();
  expect(
    (await read(parent)).$subagentTaskLaunches?.map((row) => [row.taskId, row.requests.length]),
  ).toEqual([["peer-input", 1]]);
});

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
    $subagentLaunchHistoryPruned: true,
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

it("deduplicates no-spawn user turns and refuses launches without growing a full replay window", async () => {
  const retained = Array.from({ length: DEDUPE_MAX - 1 }, (_, i) => ({
    taskId: "recent-" + i,
    updatedAt: Date.now(),
    requests: [],
  }));
  await replaceSessionEntry(parent, {
    sessionId: parent.sessionId,
    updatedAt: 1,
    $subagentTaskLaunches: retained,
  });
  const prepare = (runId: string) => prepareLaunchTurn({ ...parent, runId, userTurn: true });
  await prepare("last");
  await prepare("last");
  await prepare("over");
  const atCap = await read(parent);
  expect(atCap.$subagentTaskLaunches).toHaveLength(DEDUPE_MAX);
  expect(atCap.$subagentTaskLaunches?.at(-1)).toMatchObject({ taskId: "last", requests: [] });
  expect(atCap.$subagentLaunchHistoryPruned).toBeUndefined();
  expect(await launch(parent, "over", "extra")).toEqual({
    error: expect.stringContaining("cannot safely track another task"),
  });
  expect((await read(parent)).$subagentTaskLaunches).toEqual(atCap.$subagentTaskLaunches);
  using clock = vi.spyOn(Date, "now");
  clock.mockReturnValue(Date.now() + DEDUPE_TTL_MS + 1);
  await prepare("next");
  const expired = await read(parent);
  expect(expired.$subagentTaskLaunches).toHaveLength(32);
  expect(expired.$subagentLaunchHistoryPruned).toBe(true);
  expect(expired.$subagentTaskLaunches?.every((row) => row.requests.length === 0)).toBe(true);
});

it("retains the original budget while a nested descendant is still active", async () => {
  await replaceSessionEntry(parent, {
    sessionId: parent.sessionId,
    updatedAt: 1,
    $subagentTaskLaunches: Array.from({ length: 32 }, (_, i) => ({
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

it.each([
  "siblings",
  "branches",
  "cross-agent",
  "blocked",
  "resumed",
  "from root",
  "to root",
  "different root",
  "different task",
  "peer",
  "stale send",
  "unset",
  "steered",
] as const)("shares a launch budget only for a new same-task follow-up (%s)", async (kind) => {
  const { createSessionsSendTool } = await import("../../tools/sessions-send-tool.js");
  const crossAgent = kind === "cross-agent" || kind === "blocked";
  const branches = crossAgent || ["branches", "resumed", "from root", "to root"].includes(kind);
  const limit = branches ? 3 : 2;
  const config = {
    agents: {
      entries: { main: {}, other: {} },
      defaults: { subagents: kind === "unset" ? {} : { maxLaunchesPerTask: limit } },
    },
    tools: {
      sessions: { visibility: crossAgent ? ("all" as const) : ("agent" as const) },
      ...(crossAgent ? { agentToAgent: { enabled: kind !== "blocked" } } : {}),
    },
  };
  setRuntimeConfigSnapshot(config);
  const session = (id: string, agentId = "main") => ({
    agentId,
    sessionKey: `agent:${agentId}:dashboard:${id}`,
    sessionId: id,
  });
  const create = async (child: typeof parent, owner?: typeof parent) => {
    await replaceSessionEntry(child, {
      sessionId: child.sessionId,
      updatedAt: Date.now(),
      ...(owner
        ? {
            spawnedBy: owner.sessionKey,
            parentSessionKey: owner.sessionKey,
            parentSessionId: owner.sessionId,
            spawnDepth: owner === branch ? 2 : 1,
          }
        : {}),
    });
  };
  const start = async (owner: typeof parent, turnId: string, child: typeof parent) => {
    await create(child, owner);
    const slot = await reserveTaskLaunch({
      ...owner,
      entry: await read(owner),
      limit,
      turnId,
      requestId: child.sessionId,
    });
    assert("origin" in slot);
    await slot.bindTurn({ ...child, runId: child.sessionId });
    slot.dispatch();
    return slot.origin;
  };
  const branch = session("branch");
  const other = session("independent");
  const source = session("sender", crossAgent ? "other" : "main");
  const recipient = session("target");
  await create(parent);
  if (branches) {
    await start(parent, "root-task", branch);
  }
  const shared = await start(parent, "root-task", source);
  if (branches) {
    await start(branch, branch.sessionId, recipient);
  } else if (kind === "peer") {
    await create(recipient);
  } else if (kind === "different root") {
    await create(other);
    await start(other, "root-task", recipient);
  } else {
    await start(parent, kind === "different task" ? "other-task" : "root-task", recipient);
  }
  const sender = kind === "from root" ? parent : kind === "to root" ? recipient : source;
  const target = kind === "to root" ? parent : recipient;
  const senderRun =
    kind === "resumed" ? "resume" : sender === parent ? "root-task" : sender.sessionId;
  if (kind === "resumed") {
    const claim = claimAgentRunContext(
      senderRun,
      { ...sender, resumesRunId: sender.sessionId },
      { trackOwner: true },
    );
    assert(claim);
    onTestFinished(() => releaseAgentRunContext(senderRun, claim));
  }
  const before = (await read(parent)).$subagentTaskLaunches;
  const followup = "branch-message";
  const gateway = vi
    .fn()
    .mockResolvedValueOnce({ key: target.sessionKey, agentId: target.agentId })
    .mockResolvedValue({ status: "accepted", runId: followup });
  if (kind === "steered") {
    const delivery = await import("../../tools/sessions-send-tool.delivery.js");
    const steer = vi.spyOn(delivery, "trySessionsSendActiveRunDelivery").mockResolvedValueOnce({
      ok: true,
      runId: followup,
      targetDisposition: "steered",
      steeredRunId: "active",
    });
    onTestFinished(() => {
      steer.mockRestore();
    });
  }
  const send = (assertSourceCurrent?: () => void) =>
    createSessionsSendTool({
      config,
      agentId: sender.agentId,
      agentSessionKey: sender.sessionKey,
      agentSessionId: sender.sessionId,
      requesterTurnRunId: senderRun,
      assertSourceCurrent,
      idempotencyKey: followup,
      ...(kind === "branches" ? { completionOwner: "caller" as const } : {}),
      callGateway: gateway,
    }).execute("send", {
      sessionKey: target.sessionKey,
      message: "delegate",
      mode: kind === "steered" ? "steer" : "followup",
      timeoutSeconds: 0,
    });
  if (kind === "stale send") {
    const sessions = await import("../../../config/sessions/session-accessor.sqlite-entry.js");
    const original = await read(target);
    using patch = vi.spyOn(sessions, "patchSessionEntryCore");
    const stale = new Error("Send expired during target write");
    const result = await send(() => {
      if (patch.mock.calls.some(([scope]) => scope.sessionKey === target.sessionKey)) {
        throw stale;
      }
    }).catch((error: unknown) => error);
    expect(await read(target)).toEqual(original);
    expect(result).toBe(stale);
    expect(gateway.mock.calls.map(([request]) => request.method)).not.toContain("agent");
    expect((await read(parent)).$subagentTaskLaunches).toEqual(before);
    return;
  }
  const sent = await send();
  const methods = gateway.mock.calls.map(([request]) => request.method);
  if (kind === "blocked") {
    expect(sent.details).toMatchObject({ status: "forbidden" });
    expect(methods).not.toContain("agent");
  } else {
    expect(sent.details).not.toHaveProperty("error");
    expect(sent.details).toMatchObject({ status: "accepted", runId: followup });
    expect(methods).toEqual(
      kind === "steered" ? ["sessions.resolve"] : ["sessions.resolve", "agent"],
    );
  }
  expect(subagentRuns.has(followup)).toBe(false);
  const entry = await read(target);
  const binding = entry.$subagentLaunchTurns?.find((turn) => turn.runId === followup);
  if (kind === "siblings" || (branches && kind !== "blocked")) {
    expect(
      await reserveTaskLaunch({ ...target, entry, limit, turnId: followup, requestId: "over" }),
    ).toEqual({
      error: expect.stringContaining(`maxLaunchesPerTask (${limit}/${limit})`),
    });
    expect(binding?.origin).toEqual(shared);
    if (target !== parent) {
      expect((await read(target)).$subagentTaskLaunches).toBeUndefined();
    }
  } else {
    expect(binding).toBeUndefined();
  }
  expect((await read(parent)).$subagentTaskLaunches).toEqual(before);
});

it("steers a capped self-send once without opening another launch turn", async () => {
  const { createSessionsSendTool } = await import("../../tools/sessions-send-tool.js");
  const config = { agents: { defaults: { subagents: { maxLaunchesPerTask: 1 } } } };
  setRuntimeConfigSnapshot(config);
  await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
  const { handle, queueMessage } = createDurableSessionsSendTestRun("active");
  const close = await setSessionsSendTestActiveRun(
    parent.sessionId,
    handle,
    parent.sessionKey,
    parent.sessionKey,
    config,
  );
  try {
    const gateway = vi.fn().mockResolvedValue({ key: parent.sessionKey, agentId: parent.agentId });
    const tool = createSessionsSendTool({
      config,
      agentId: parent.agentId,
      agentSessionKey: parent.sessionKey,
      agentSessionId: parent.sessionId,
      requesterTurnRunId: "active",
      callGateway: gateway,
    });
    const sent = await withGatewayToolCallerIdentity(
      createSessionsSendTestCaller(parent.sessionKey),
      () =>
        tool.execute("steer", {
          sessionKey: parent.sessionKey,
          message: "update",
          mode: "steer",
          timeoutSeconds: 0,
        }),
    );
    expect(sent.details).toMatchObject({ status: "accepted", targetDisposition: "steered" });
    expect(queueMessage).toHaveBeenCalledOnce();
    expect(gateway.mock.calls.map(([request]) => request.method)).toEqual(["sessions.resolve"]);
    const entry = await read(parent);
    expect(entry.$subagentLaunchTurns).toBeUndefined();
    expect(entry.$subagentTaskLaunches).toBeUndefined();
  } finally {
    await close();
  }
});

it("uses retained restrictions for matching in either direction, never as a grant", async () => {
  const child = { ...parent, sessionKey: "agent:main:dashboard:older", sessionId: "older" };
  await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
  const slot = await launch(parent, "task", "first");
  assert("origin" in slot);
  slot.dispatch();
  await replaceSessionEntry(parent, {
    ...(await read(parent)),
    $subagentLaunchHistoryPruned: "untracked-turn",
  });
  await replaceSessionEntry(child, {
    sessionId: child.sessionId,
    updatedAt: 1,
    $subagentLaunchHistoryPruned: "untracked-turn",
    $subagentLaunchTurns: [
      { runId: "old", origin: null, restrictedOrigin: slot.origin, updatedAt: Date.now() },
    ],
  });
  const match = async (sender: typeof parent, peer: typeof parent, runId: string) =>
    prepareLaunchContinuation({
      ...sender,
      runId,
      sharedWith: { ...peer, entry: await read(peer) },
    });
  expect([
    (await match(parent, child, "missing"))?.origin,
    (await match(child, parent, "missing"))?.origin,
    (await match(parent, child, "task"))?.origin,
  ]).toEqual([null, null, null]);
  expect(await launch(parent, "task", "spare")).toMatchObject({ origin: slot.origin });
  expect((await read(child)).$subagentTaskLaunches).toBeUndefined();
});

const senderHistoryCases = [
  "owned",
  "sibling",
  "missing predecessor",
  "disjoint",
  "other-root",
  "unrelated",
  "tracked",
  "missing",
  "stale",
  "unset",
] as const;

it.each(senderHistoryCases)(
  "forwards an untracked sender without a fresh allowance (%s)",
  async (kind) => {
    const { createSessionsSendTool } = await import("../../tools/sessions-send-tool.js");
    const cfg = {
      agents: {
        entries: { main: {} },
        defaults: { subagents: kind === "unset" ? {} : { maxLaunchesPerTask: 5 } },
      },
      tools: { sessions: { visibility: "agent" as const } },
    };
    setRuntimeConfigSnapshot(cfg);
    const session = (id: string) => ({
      ...parent,
      sessionKey: `agent:main:dashboard:${id}`,
      sessionId: id,
    });
    const sender = session("sender");
    const child = session("child");
    const next = session("next");
    const last = session("last");
    const chain = [sender, child, next, last];
    const now = Date.now();
    const origin = { ...parent, taskId: "root-task" };
    const recipientOrigin =
      kind === "disjoint"
        ? { ...origin, taskId: "other-task" }
        : kind === "other-root"
          ? { ...origin, sessionId: "other-root" }
          : origin;
    const links = Array.from({ length: DEDUPE_MAX }, (_, index) => ({
      runId: "prior-" + index,
      origin,
      updatedAt: now,
    }));
    const launches = [
      { taskId: origin.taskId, updatedAt: now, requests: ["sender", "child", "next", "last"] },
    ];
    await replaceSessionEntry(parent, {
      sessionId: parent.sessionId,
      updatedAt: now,
      $subagentTaskLaunches: launches,
    });
    for (const [index, current] of chain.entries()) {
      if (current === sender && kind === "missing") {
        continue;
      }
      const owner = kind === "owned" && index > 0 ? chain[index - 1]! : parent;
      await replaceSessionEntry(current, {
        sessionId: current.sessionId,
        updatedAt: now,
        spawnedBy: owner.sessionKey,
        parentSessionKey: owner.sessionKey,
        parentSessionId: owner.sessionId,
        spawnDepth: owner === parent ? 1 : index + 1,
        $subagentLaunchTurns:
          current === sender
            ? links
            : [{ runId: current.sessionId, origin: recipientOrigin, updatedAt: now }],
      });
    }
    const senderRun =
      kind === "tracked" || kind === "unrelated" ? links[0]!.runId : "missed-resume";
    if (kind !== "missing") {
      await prepareLaunchTurn({ ...sender, runId: "missed-resume" }, links[0]!.runId);
      expect((await read(sender)).$subagentLaunchHistoryPruned).toBe("untracked-turn");
      if (kind === "unrelated") {
        await replaceSessionEntry(sender, {
          ...(await read(sender)),
          $subagentLaunchTurns: links.map((link) => ({
            runId: link.runId,
            updatedAt: link.updatedAt,
            origin: { ...origin, taskId: "independent" },
          })),
        });
      }
    }
    const beforeSender = kind === "missing" ? undefined : await read(sender);
    const beforeChild = await read(child);
    const send = async (
      source: typeof parent,
      target: typeof parent,
      turnId: string,
      runId: string,
    ) => {
      const selected = await resolveGatewaySessionStoreTargetInWorker({
        cfg,
        key: target.sessionKey,
        agentId: target.agentId,
        projection: "full",
      });
      const gateway = vi
        .fn()
        .mockResolvedValueOnce({ key: target.sessionKey, agentId: target.agentId })
        .mockResolvedValue({ status: "accepted", runId });
      const result = await createSessionsSendTool({
        config: cfg,
        agentId: source.agentId,
        agentSessionKey: source.sessionKey,
        agentSessionId: kind === "stale" ? "retired" : source.sessionId,
        requesterTurnRunId: turnId,
        completionOwner: "caller",
        expectedTargetSessionId: target.sessionId,
        expectedTargetStorePath: selected.readSource?.path ?? selected.storePath,
        idempotencyKey: runId,
        callGateway: gateway,
      }).execute("send", {
        sessionKey: target.sessionKey,
        message: "continue",
        mode: "followup",
        timeoutSeconds: 0,
      });
      const dispatches = gateway.mock.calls.filter(([request]) => request.method === "agent");
      if (kind === "missing" || kind === "stale") {
        expect(result.details).toMatchObject({ status: "forbidden" });
        expect(dispatches).toHaveLength(0);
      } else {
        expect(result.details).not.toHaveProperty("error");
        expect(result.details).toMatchObject({ status: "accepted", runId });
        expect(dispatches).toHaveLength(1);
      }
      expect(subagentRuns.has(runId)).toBe(false);
    };
    if (kind === "missing predecessor") {
      using clock = vi.spyOn(Date, "now");
      clock.mockReturnValue(now + DEDUPE_TTL_MS + 1);
      const resumed = "resume-after-overflow";
      const claim = claimAgentRunContext(
        resumed,
        { ...sender, resumesRunId: senderRun },
        { trackOwner: true },
      );
      assert(claim);
      onTestFinished(() => releaseAgentRunContext(resumed, claim));
      const denied = { error: expect.stringContaining("cannot safely track this continuation") };
      expect(await launch(sender, resumed, "denied", 5)).toEqual(denied);
      await send(sender, child, resumed, "after-denial");
      expect(await launch(child, "after-denial", "nested", 5)).toEqual(denied);
      for (const [scope, runId] of [
        [sender, resumed],
        [child, "after-denial"],
      ] as const) {
        const entry = await read(scope);
        expect(entry.$subagentLaunchTurns?.find((row) => row.runId === runId)?.origin).toBeNull();
        expect(entry.$subagentTaskLaunches).toBeUndefined();
      }
      await expect(bindLaunchTurn(origin, { ...child, runId: "after-denial" })).rejects.toThrow(
        "could not verify",
      );
      await prepareLaunchTurn({ ...sender, runId: "next-user", userTurn: true });
      expect(await launch(sender, "next-user", "first", 5)).toMatchObject({
        origin: { ...sender, taskId: "next-user" },
      });
      expect((await read(parent)).$subagentTaskLaunches).toEqual(launches);
      return;
    }
    await send(sender, child, senderRun, "first-forward");
    if (kind === "owned" || kind === "sibling") {
      await send(sender, child, senderRun, "first-forward");
      for (const [source, runId] of [
        [child, "first-forward"],
        [next, "second-forward"],
        [last, "third-forward"],
      ] as const) {
        if (source === next) {
          await send(child, next, "first-forward", runId);
        } else if (source === last) {
          await send(next, last, "second-forward", runId);
        }
        const entry = await read(source);
        expect(
          await reserveTaskLaunch({
            ...source,
            entry,
            limit: 5,
            turnId: runId,
            requestId: "helper",
          }),
        ).toEqual({ error: expect.stringContaining("cannot safely track this continuation") });
        expect(entry.$subagentTaskLaunches).toBeUndefined();
        expect(entry.$subagentLaunchTurns?.filter((link) => link.origin)).toEqual([
          { runId: source.sessionId, origin, updatedAt: now },
        ]);
        expect(await prepareLaunchTurn({ ...source, runId: source.sessionId })).toEqual(origin);
      }
      if (kind === "owned") {
        const prior = await read(child);
        await send(sender, child, senderRun, child.sessionId);
        expect(await read(child)).toEqual(prior);
        expect(await launch(child, "independent", "helper")).toMatchObject({
          origin: { ...child, taskId: "independent" },
        });
      } else {
        const registered = createSubagentRunRecord({
          runId: "registry-only",
          requesterSessionKey: parent.sessionKey,
          childAgentId: child.agentId,
          childSessionKey: child.sessionKey,
          childSessionIdentity: { sessionId: child.sessionId },
          launchOrigin: origin,
        });
        subagentRuns.set(registered.runId, registered);
        onTestFinished(() => {
          subagentRuns.delete(registered.runId);
        });
        expect(await prepareLaunchTurn({ ...child, runId: registered.runId })).toEqual(origin);
      }
      const after = await read(child);
      expect(after.$subagentLaunchHistoryPruned).toBeUndefined();
      expect(after.$subagentLaunchTurns).toHaveLength(2);
      await prepareLaunchTurn({ ...last, runId: "resumed-forward" }, "third-forward");
      expect(await launch(last, "resumed-forward", "retry")).toEqual({
        error: expect.stringContaining("cannot safely track this continuation"),
      });
    } else if (kind === "tracked") {
      expect(
        (await read(child)).$subagentLaunchTurns?.find((link) => link.runId === "first-forward")
          ?.origin,
      ).toEqual(origin);
      expect((await read(child)).$subagentLaunchHistoryPruned).toBeUndefined();
    } else {
      expect(await read(child)).toEqual(beforeChild);
    }
    if (beforeSender) {
      expect(await read(sender)).toEqual(beforeSender);
    }
    expect((await read(parent)).$subagentTaskLaunches).toEqual(launches);
  },
);

it.each(["spent", "fresh", "expired", "resumed", "caller-owned"] as const)(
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
      turnId: sender === "spent" || sender === "caller-owned" ? "top" : "earlier",
      limit: 1,
      requestId: "only",
    });
    assert("origin" in only);
    await only.bindTurn({ ...child, runId: "original-child" });
    only.dispatch();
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
        expectedSessionId: sender === "caller-owned" ? child.sessionId : undefined,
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
    if (sender === "expired") {
      expect(await launch(parent, "top", "missing")).toEqual({
        error: expect.stringContaining("could not verify"),
      });
    }
    expect(await launch(child, "new-user", "nested")).toHaveProperty("origin");
  },
);

it.each(["physical", "logical", "alias"] as const)(
  "resolves prepared launch store paths without redundant work (%s)",
  async (kind) => {
    const fs = await import("node:fs/promises");
    const paths = await import("../../../config/sessions/session-store-path.js");
    const { getSqliteDatabaseAdmissionSourceForPath } =
      await import("../../../infra/sqlite-database-admission.js");
    await replaceSessionEntry(parent, { sessionId: parent.sessionId, updatedAt: 1 });
    const selected = await resolveGatewaySessionStoreTargetInWorker({
      cfg: {},
      key: parent.sessionKey,
      agentId: parent.agentId,
      projection: "full",
    });
    const physical = selected.readSource?.path ?? selected.storePath;
    expect(getSqliteDatabaseAdmissionSourceForPath(physical)?.canonicalPath).toBe(physical);
    let storePath = physical;
    if (kind === "logical") {
      storePath = path.join(path.dirname(path.dirname(physical)), "sessions", "sessions.json");
    } else if (kind === "alias") {
      const alias = path.join(dirs.make("launch-alias-"), "main");
      const target = path.resolve(path.dirname(physical), "..");
      await fs.symlink(target, alias, process.platform === "win32" ? "junction" : "dir");
      storePath = path.join(alias, "agent", "openclaw-agent.sqlite");
    }
    using prepare = vi.spyOn(paths, "preparePhysicalSessionStorePath");
    const slot = await reserveTaskLaunch({
      ...parent,
      storePath,
      entry: selected.store[selected.canonicalKey],
      limit: 1,
      turnId: "root-turn",
      requestId: "first",
    });
    assert("origin" in slot);
    expect.soft(prepare).toHaveBeenCalledTimes(kind === "physical" ? 0 : 1);
    prepare.mockClear();
    await bindLaunchTurn(slot.origin, { ...parent, storePath, runId: "continued" });
    expect.soft(prepare).toHaveBeenCalledTimes(kind === "physical" ? 0 : 1);
    expect((await read(parent)).$subagentLaunchTurns).toContainEqual(
      expect.objectContaining({ runId: "continued", origin: slot.origin }),
    );
    await slot.releaseUnsent();
    expect((await read(parent)).$subagentTaskLaunches?.[0]?.requests).toEqual([]);
  },
);

it("reserves and refunds against the Gateway-selected existing store instead of the configured store", async () => {
  const { loadSessionEntry } = await import("../../../config/sessions/session-accessor.js");
  const { preparePhysicalSessionStorePath } =
    await import("../../../config/sessions/session-store-path.js");
  const root = { agentId: parent.agentId, sessionKey: parent.sessionKey };
  const original = await preparePhysicalSessionStorePath(root, {});
  await replaceSessionEntry(root, { sessionId: parent.sessionId, updatedAt: 1 });
  const cfg = {
    session: {
      store: path.join(
        dirs.make("other-budget-"),
        "agents",
        "{agentId}",
        "sessions",
        "sessions.json",
      ),
    },
  };
  setRuntimeConfigSnapshot(cfg);
  const other = await preparePhysicalSessionStorePath(root, cfg);
  expect(other).not.toBe(original);
  const selected = await resolveGatewaySessionStoreTargetInWorker({
    cfg,
    key: root.sessionKey,
    agentId: root.agentId,
    projection: "full",
  });
  const entry = selected.store[selected.canonicalKey];
  expect(entry?.sessionId).toBe(parent.sessionId);
  const storePath = selected.readSource?.path ?? selected.storePath;
  expect(storePath).toBe(original);
  const request = { ...root, entry, storePath, limit: 2, turnId: "parent-task", requestId: "one" };
  const slot = await reserveTaskLaunch(request);
  expect(slot).toHaveProperty("origin");
  assert("origin" in slot);
  const stored = (p: string) =>
    loadSessionEntry({ ...root, storePath: p })?.$subagentTaskLaunches?.[0]?.requests;
  expect(stored(original)).toHaveLength(1);
  const child = {
    agentId: root.agentId,
    sessionKey: "agent:main:subagent:inherited-store",
    sessionId: "branch",
  };
  await replaceSessionEntry(
    { ...child, storePath: other },
    { sessionId: child.sessionId, updatedAt: 1 },
  );
  await bindLaunchTurn(slot.origin, { ...child, storePath: other, runId: "branch-turn" });
  const childEntry = loadSessionEntry({ ...child, storePath: other });
  const nestedRequest = {
    ...child,
    entry: childEntry,
    storePath: other,
    limit: 2,
    turnId: "branch-turn",
    requestId: "nested",
  };
  const nested = await reserveTaskLaunch(nestedRequest);
  assert("origin" in nested);
  expect(stored(original)).toHaveLength(2);
  await nested.releaseUnsent();
  await replaceSessionEntry(
    { ...root, storePath: other },
    { sessionId: parent.sessionId, updatedAt: 2 },
  );
  await expect(
    reserveTaskLaunch({ ...nestedRequest, requestId: "after-change" }),
  ).rejects.toMatchObject({ code: "SESSION_CANONICAL_KEY_MIGRATION_REQUIRED" });
  await expect(
    bindLaunchTurn(slot.origin, { ...parent, storePath: other, runId: "wrong-store" }),
  ).rejects.toThrow("could not verify");
  await slot.releaseUnsent();
  expect(stored(original)).toHaveLength(0);
  expect(stored(other)).toBeUndefined();
});
