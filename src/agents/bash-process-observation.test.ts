import { afterEach, expect, it, vi } from "vitest";
import {
  prepareBackgroundProcessActivity,
  readBackgroundProcessActivity,
  readBackgroundProcesses,
  stopBackgroundProcess,
} from "./bash-process-observation.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  markBackgrounded,
  markExited,
  markProcessAwaitedByYield,
  openExecYieldResume,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { awaitExecsForYield } from "./bash-tools.exec-notify.js";

const { cancel } = vi.hoisted(() => ({ cancel: vi.fn(() => true) }));
vi.mock("../process/supervisor/index.js", () => ({ getProcessSupervisor: () => ({ cancel }) }));
afterEach(() => {
  resetProcessRegistryForTests();
  cancel.mockClear();
});
const scope = { scopeKeys: ["agent:main:owner"], agentId: "main" };
const seed = (id: string, scopeKey = scope.scopeKeys[0]) => {
  const session = createProcessSessionFixture({ id, backgrounded: true, startedAt: 1 });
  session.scopeKey = scopeKey;
  session.agentId = "main";
  session.processActivity = { resultSettled: false, lastOutputAtMs: session.startedAt };
  addSession(session);
  return session;
};

it("indexes unique scope matches with live foreground, exit, removal and global ownership", async () => {
  const canonical = seed("canonical");
  seed("legacy", "legacy").agentId = undefined;
  seed("session-id", "session-id");
  seed("other-agent").agentId = "other";
  seed("global", "global");
  seed("unowned-global", "global").agentId = undefined;
  seed("exited").exited = true;
  const foreground = seed("foreground");
  foreground.backgrounded = false;
  const query = {
    scopeKeys: [scope.scopeKeys[0]!, "legacy", "session-id", "legacy"],
    agentId: "main",
  };
  const read = prepareBackgroundProcessActivity();
  expect(read(query)).toEqual({ count: 3, waiting: false });
  expect(read({ ...query, agentId: "other" }).count).toBe(2);
  expect(read({ scopeKeys: ["global", "global"], agentId: "main" }).count).toBe(1);
  expect(read({ scopeKeys: ["global"], agentId: "other" }).count).toBe(0);
  expect(read({ scopeKeys: ["missing"], agentId: "main" }).count).toBe(0);
  markBackgrounded(foreground);
  await markProcessAwaitedByYield(canonical);
  expect(prepareBackgroundProcessActivity()(query)).toEqual({ count: 4, waiting: true });
  expect(readBackgroundProcessActivity(scope).waiting).toBe(true);
  expect(readBackgroundProcessActivity({ ...scope, agentId: "other" }).waiting).toBe(false);
  markExited(canonical, 0, null, "completed");
  deleteSession("legacy");
  expect(prepareBackgroundProcessActivity()(query)).toEqual({ count: 2, waiting: false });
});

it.each([
  { name: "a server, while the chat is paused", waiting: true },
  { name: "a server, once the chat is no longer paused", paused: false, waiting: false },
  { name: "a scheduled turn's service, while paused", runId: null, waiting: true },
  { name: "a scheduled turn's service, afterwards", runId: null, paused: false, waiting: false },
  { name: "a service with a time limit", deadlineAtMs: 9, paused: false, waiting: false },
  { name: "an ordinary command", service: false, paused: false, waiting: true },
  { name: "a build beside a server", build: true, paused: false, waiting: true },
])("waits for $name: $waiting", async (row) => {
  const { waiting, service = true, build, paused = true, runId = "yielded" } = row;
  const command = seed("command");
  command.independentService = service || undefined;
  command.processActivity = { ...command.processActivity!, deadlineAtMs: row.deadlineAtMs };
  await markProcessAwaitedByYield(command, runId ?? undefined);
  if (build) {
    await markProcessAwaitedByYield(seed("build"), "yielded");
  }
  const query = { ...scope, paused };
  const expected = { count: build ? 2 : 1, waiting };
  expect(prepareBackgroundProcessActivity()(query)).toEqual(expected);
  expect(readBackgroundProcessActivity(query)).toEqual(expected);
});

it("waits for a service only while a cron run waits for it in place", async () => {
  const service = seed("service");
  service.independentService = true;
  service.sessionKey = scope.scopeKeys[0]!;
  const waiting = () => [
    prepareBackgroundProcessActivity()(scope).waiting,
    readBackgroundProcessActivity(scope).waiting,
  ];
  const run = openExecYieldResume({ agentId: "main", sessionKey: service.sessionKey });
  await awaitExecsForYield([service], "cron-run");
  expect(waiting()).toEqual([true, true]);
  run[Symbol.dispose]();
  expect(waiting()).toEqual([false, false]);
});

it("keeps the observed incarnation through completion and refuses a same-slug successor", () => {
  const first = seed("same-slug");
  const observed = readBackgroundProcesses(scope).processes[0]!;
  expect(stopBackgroundProcess(scope, observed)).toEqual({ requested: true });
  expect(cancel).toHaveBeenCalledExactlyOnceWith(first.id, "manual-cancel");
  markExited(first, 0, null, "completed");
  expect(readBackgroundProcesses(scope).processes[0]?.instanceId).toBe(observed.instanceId);
  deleteSession(first.id);
  const replacement = seed(first.id);
  cancel.mockClear();
  expect(stopBackgroundProcess(scope, observed)).toEqual({ requested: false });
  expect(cancel).not.toHaveBeenCalled();
  expect(readBackgroundProcesses(scope).processes[0]?.instanceId).not.toBe(observed.instanceId);
  expect(
    stopBackgroundProcess(
      { ...scope, scopeKeys: ["another-session"] },
      {
        processId: replacement.id,
        instanceId: readBackgroundProcesses(scope).processes[0]!.instanceId,
      },
    ),
  ).toEqual({ requested: false });
});

it("bounds encoded output and rows without consuming agent output or crossing global agent scope", () => {
  for (let i = 0; i < 80; i++) {
    const session = seed(String(i));
    appendOutput(session, "stdout", "界".repeat(2200));
  }
  const result = readBackgroundProcesses(scope);
  expect(readBackgroundProcessActivity(scope).count).toBe(80);
  expect(result.truncated).toBe(true);
  expect(result.processes.length).toBeGreaterThan(0);
  expect(result.processes.length).toBeLessThanOrEqual(50);
  expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(50 * 1024);
  expect(result.processes.every((row) => row.tail.length <= 2000 && row.truncated)).toBe(true);
  const global = seed("global-main", "global");
  const readGlobal = { scopeKeys: ["global"], agentId: "other" };
  expect(readBackgroundProcesses(readGlobal).processes).toEqual([]);
  expect(readBackgroundProcessActivity(readGlobal).count).toBe(0);
  global.agentId = undefined;
  expect(readBackgroundProcesses({ ...readGlobal, agentId: "main" }).processes).toEqual([]);
  expect(readBackgroundProcessActivity({ ...readGlobal, agentId: "main" }).count).toBe(0);
});

it.each([
  { requested: true, reason: "manual-cancel", cleanupFailed: false, status: "killed" },
  { requested: true, reason: "overall-timeout", cleanupFailed: false, status: "failed" },
  { requested: true, reason: "manual-cancel", cleanupFailed: true, status: "failed" },
  { requested: false, reason: "manual-cancel", cleanupFailed: false, status: "failed" },
] as const)(
  "projects confirmed Stop without hiding other failures: $reason/$cleanupFailed/$requested",
  ({ requested, reason, cleanupFailed, status }) => {
    const session = seed("stop-outcome");
    session.cancellationRequested = requested;
    session.finalizationFailed = cleanupFailed;
    markExited(session, null, "SIGTERM", "failed", reason);
    expect(readBackgroundProcesses(scope).processes[0]).toMatchObject({ status, canStop: false });
  },
);
