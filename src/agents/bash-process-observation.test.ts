import { afterEach, expect, it, vi } from "vitest";
import { stopSessionExecProcesses } from "./bash-process-control.js";
import {
  prepareBackgroundProcessActivity,
  readBackgroundProcessActivity,
  readBackgroundProcesses,
  stopBackgroundProcess,
} from "./bash-process-observation.js";
import {
  addSession,
  appendOutput,
  clearFinishedSessionsForScopes,
  deleteSession,
  markBackgrounded,
  markExited,
  markProcessAwaitedByYield,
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
const seed = (id: string, scopeKey = scope.scopeKeys[0], sessionKey?: string) => {
  const session = createProcessSessionFixture({ id, backgrounded: true, startedAt: 1 });
  session.scopeKey = scopeKey;
  session.sessionKey = sessionKey;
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

it("keeps command controls and cleanup with the launching chat even on a shared global key", async () => {
  const owner = { agentId: "main", scopeKeys: ["global"] };
  const other = { agentId: "research", scopeKeys: ["global"] };
  const direct = seed("direct", "chat:bash", "global");
  const research = seed("other", "chat:bash:global", "global");
  research.agentId = other.agentId;
  seed("agent", "global");
  const rows = readBackgroundProcesses(owner).processes;
  expect(rows).toHaveLength(2);
  const commands = rows.filter((row) => row.directCommand);
  expect(commands.map((row) => row.processId)).toEqual(["direct"]);
  expect(prepareBackgroundProcessActivity()(other).count).toBe(1);
  expect(stopBackgroundProcess(scope, commands[0]!)).toEqual({ requested: false });
  expect(stopBackgroundProcess(other, commands[0]!)).toEqual({ requested: false });
  const stopping = stopSessionExecProcesses(other.scopeKeys, () => {}, undefined, other.agentId);
  expect(cancel).toHaveBeenCalledExactlyOnceWith(research.id, "manual-cancel");
  markExited(research, null, "SIGTERM", "failed", "manual-cancel");
  await stopping;
  delete research.sessionKey;
  cancel.mockClear();
  expect(stopBackgroundProcess(owner, commands[0]!)).toEqual({ requested: true });
  expect(cancel).toHaveBeenCalledExactlyOnceWith(direct.id, "manual-cancel");
  appendOutput(direct, "stdout", "Partial output");
  markExited(direct, null, "SIGTERM", "failed", "manual-cancel");
  delete direct.sessionKey;
  expect(readBackgroundProcesses(other).processes).toHaveLength(1);
  clearFinishedSessionsForScopes(other.scopeKeys, other.agentId);
  expect(readBackgroundProcesses(other).processes).toHaveLength(0);
  expect(readBackgroundProcesses(owner).processes).toContainEqual(
    expect.objectContaining({
      instanceId: commands[0]!.instanceId,
      tail: "Partial output",
      status: "killed",
    }),
  );
  clearFinishedSessionsForScopes(owner.scopeKeys, owner.agentId);
  expect(readBackgroundProcesses(owner).processes).toHaveLength(1);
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
