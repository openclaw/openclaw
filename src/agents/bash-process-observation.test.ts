import { afterEach, expect, it, vi } from "vitest";
import { prepareGatewaySessionBackgroundProcessScope } from "../gateway/session-utils-core.js";
import {
  prepareBackgroundProcessActivity,
  readBackgroundProcessActivity,
  readBackgroundProcesses,
  stopBackgroundProcess,
} from "./bash-process-observation.js";
import {
  addSession,
  appendOutput,
  beginNotifyOnExit,
  deleteSession,
  markBackgrounded,
  markExited,
  markProcessAwaitedByYield,
  settleExecSessionFinalization,
  settleNotifyOnExit,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";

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
  { kind: "the agent yielded for", reportsEmptySuccess: true },
  { kind: "whose result the agent promised", reportsEmptySuccess: true },
  { kind: "whose result the agent promised", reportsEmptySuccess: false },
])(
  "keeps a chat waiting on a command $kind until the result reaches the agent (empty success reported: $reportsEmptySuccess)",
  ({ kind, reportsEmptySuccess }) => {
    const waits = () => [
      readBackgroundProcessActivity(scope),
      prepareBackgroundProcessActivity()(scope),
    ];
    const command = seed("awaited");
    Object.assign(command, {
      notifyOnExit: true,
      notifyOnExitEmptySuccess: reportsEmptySuccess,
      notifySessionTarget: {},
    });
    expect(waits()).toEqual([
      { count: 1, waiting: false },
      { count: 1, waiting: false },
    ]);
    if (kind === "the agent yielded for") {
      void markProcessAwaitedByYield(command, "yielded-run");
    } else {
      command.replyOnExit = true;
    }
    expect(waits()).toEqual([
      { count: 1, waiting: true },
      { count: 1, waiting: true },
    ]);
    command.finalizing = true;
    markExited(command, 0, null, "completed");
    expect(waits()).toEqual([
      { count: 0, waiting: true },
      { count: 0, waiting: true },
    ]);
    beginNotifyOnExit(command);
    delete command.notifyOnExit;
    delete command.notifyOnExitEmptySuccess;
    delete command.notifySessionTarget;
    settleExecSessionFinalization(command);
    deleteSession(command.id);
    expect(waits()).toEqual([
      { count: 0, waiting: true },
      { count: 0, waiting: true },
    ]);
    settleNotifyOnExit(command);
    expect(waits()).toEqual([
      { count: 0, waiting: false },
      { count: 0, waiting: false },
    ]);
  },
);

it("stops waiting on a server the agent only yielded next to once a later turn has answered", async () => {
  const server = seed("dev-server");
  await markProcessAwaitedByYield(server, "yielded-run");
  const waits = (status?: "done") => {
    const chat = prepareGatewaySessionBackgroundProcessScope({
      cfg: {},
      key: scope.scopeKeys[0]!,
      agentId: "main",
      entry: { sessionId: "owner", status },
    });
    return [
      readBackgroundProcessActivity(chat).waiting,
      prepareBackgroundProcessActivity()(chat).waiting,
    ];
  };
  expect(waits()).toEqual([true, true]);
  expect(waits("done")).toEqual([false, false]);
  const command = seed("promised-command");
  Object.assign(command, { notifyOnExit: true, notifySessionTarget: {}, replyOnExit: true });
  await markProcessAwaitedByYield(command, "yielded-run");
  expect(waits("done")).toEqual([true, true]);
  markExited(command, 0, null, "completed");
  beginNotifyOnExit(command);
  expect(waits("done")).toEqual([true, true]);
  settleNotifyOnExit(command);
  expect(waits("done")).toEqual([false, false]);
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
