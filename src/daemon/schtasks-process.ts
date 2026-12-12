import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { isGatewayProtocolResponseError } from "../../packages/gateway-client/src/protocol-request.js";
import { readActiveGatewayLockIdentity } from "../infra/gateway-lock.js";
import { readGatewayOwnerLeaseAsync } from "../infra/gateway-owner-lease.js";
import { classifyOpenClawArgv } from "../infra/gateway-process-argv.js";
import { GATEWAY_SERVICE_STOP_TIMEOUT_MS } from "../infra/gateway-shutdown-budget.js";
import { captureStalledGatewayStartup } from "../infra/gateway-startup-owner.js";
import { tryAcquireGatewayStateOwner } from "../infra/gateway-state-owner.js";
import { inspectPortUsage } from "../infra/ports-inspect.js";
import type { PortListener } from "../infra/ports-types.js";
import { throwSqliteLifecycleErrors } from "../infra/sqlite-lifecycle-errors.js";
import { resolveSqliteInspectionSignal } from "../infra/sqlite-readonly-worker-context.js";
import { parseTcpPort, parseTcpPortFromArgs } from "../infra/tcp-port.js";
import { getWindowsSystem32ExePath } from "../infra/windows-install-roots.js";
import { readWindowsProcessArgsSync } from "../infra/windows-port-pids.js";
import {
  isWindowsProcessDefinitelyExited,
  readWindowsProcessStartTimeSync,
} from "../infra/windows-process-start.js";
import { ignoreNonCleanupCommandError } from "../process/exec-result.js";
import { killProcessTree } from "../process/kill-tree.js";
import { parseWindowsNativeCommandLine } from "../process/windows-command-line.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { monotonicDeadlineAfter, remainingMonotonicMs } from "../shared/monotonic-time.js";
import { isPidAlive } from "../shared/pid-alive.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { sleep } from "../utils.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../utils/absolute-deadline.js";
import { NODE_SERVICE_KIND } from "./constants.js";
import { resolveGatewayServiceProbeHosts } from "./gateway-service-probe-hosts.js";
import { readScheduledTaskCommand, resolveTaskName } from "./schtasks-layout.js";
import {
  findForwardedGatewayAncestors,
  findInstalledGatewayChildPid,
  findInstalledProcessPid,
  getSnapshotProcessId,
  isCompleteWindowsProcessSnapshot,
  isNodeHostArgv,
  matchesInstalledGatewayChildArguments,
  matchesInstalledProgramArguments,
  readWindowsProcessSnapshot,
} from "./schtasks-process-snapshot.js";
import {
  isScheduledTaskSqliteSharingError,
  retryScheduledTaskLeaseRead,
} from "./schtasks-sqlite.js";
import {
  prepareScheduledTaskSettlement,
  type ScheduledTaskSettlement,
} from "./schtasks-state-probe.js";
import { mergeGatewayServiceEnv } from "./service-env-merge.js";
import { resolveServiceManagerEnv } from "./service-process-env.js";
import type { GatewayServiceCommandConfig, GatewayServiceEnv } from "./service-types.js";
import { assertGatewayServiceUpdateCurrent } from "./service-update-authority.js";
import { WINDOWS_TASK_SUPERVISOR_FLAG } from "./windows-task-supervisor-contract.js";

const WINDOWS_FORCED_PROCESS_EXIT_TIMEOUT_MS = 15_000;

class ScheduledTaskStopRefusal extends Error {}

export function resolveScheduledTaskCommandPort(
  env: GatewayServiceEnv,
  command?: Partial<Pick<GatewayServiceCommandConfig, "programArguments" | "environment">> | null,
): number | null {
  return (
    parseTcpPortFromArgs(command?.programArguments) ??
    parseTcpPort(command?.environment?.OPENCLAW_GATEWAY_PORT) ??
    parseTcpPort(env.OPENCLAW_GATEWAY_PORT)
  );
}

export function shouldManageGatewayListenerPort(env: GatewayServiceEnv): boolean {
  return normalizeLowercaseStringOrEmpty(env.OPENCLAW_SERVICE_KIND) !== NODE_SERVICE_KIND;
}

export async function resolveScheduledTaskGatewayContext(env: GatewayServiceEnv): Promise<{
  port: number | null;
  probeHosts: readonly string[];
}> {
  const command = await readScheduledTaskCommand(env).catch(() => null);
  return {
    port: resolveScheduledTaskCommandPort(env, command),
    probeHosts: await resolveGatewayServiceProbeHosts({ env, command }),
  };
}

export function resolveGatewayListenerPids(listeners: PortListener[]): number[] {
  return Array.from(
    new Set(
      listeners.flatMap((listener) =>
        typeof listener.pid === "number" &&
        listener.commandLine &&
        classifyOpenClawArgv(parseWindowsNativeCommandLine(listener.commandLine) ?? [], {
          command: "gateway",
          pid: listener.pid,
        }).kind === "openclaw"
          ? [listener.pid]
          : [],
      ),
    ),
  );
}

async function resolveScheduledTaskGatewayOwnership(
  env: GatewayServiceEnv,
  context?: { port: number | null; probeHosts?: readonly string[] },
) {
  const command = await readScheduledTaskCommand(env).catch(() => null);
  const port = context ? context.port : resolveScheduledTaskCommandPort(env, command);
  if (!port) {
    return null;
  }
  const ownerEnv = mergeGatewayServiceEnv(env, command);
  const publishedOwner = await retryScheduledTaskLeaseRead(() =>
    readGatewayOwnerLeaseAsync({ env: ownerEnv }),
  );
  const stalled = await captureStalledGatewayStartup(ownerEnv);
  const owner = stalled ? undefined : publishedOwner;
  const taskName = resolveTaskName(env);
  const isTaskSupervisor = (supervisor: NonNullable<typeof owner>["supervisor"]) =>
    supervisor?.kind === "schtasks" && supervisor.name?.toLowerCase() === taskName.toLowerCase();
  const hasCurrentProcessIdentity = (candidate: NonNullable<typeof owner>) =>
    candidate.state === "live" ||
    (candidate.state === "unknown" &&
      candidate.host === hostname() &&
      candidate.startedAt !== null &&
      readWindowsProcessStartTimeSync(candidate.pid, 5_000, ownerEnv) === candidate.startedAt);
  const starts = new Map<number, number | null>();
  const pids = owner
    ? owner.port === port && hasCurrentProcessIdentity(owner) && isTaskSupervisor(owner.supervisor)
      ? [owner.pid]
      : []
    : await resolveLegacyScheduledTaskOwnedGatewayPids(env, command, port, context?.probeHosts);
  if (stalled) {
    pids.splice(0, pids.length, stalled.pid);
  }
  if (owner && pids.length > 0) {
    const captured = await resolveLegacyScheduledTaskOwnedGatewayPids(
      env,
      command,
      port,
      context?.probeHosts,
      { pid: owner.pid, startedAt: owner.startedAt, starts },
    );
    pids.splice(0, pids.length, ...new Set([...captured, ...pids]));
  }
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  const exited = new Error("Captured Gateway task process exited before termination");
  const matchesOwner = (current: NonNullable<typeof owner>, pid?: number) =>
    owner &&
    (pid !== owner.pid || hasCurrentProcessIdentity(current)) &&
    current.owner === owner.owner &&
    current.pid === owner.pid &&
    current.port === owner.port &&
    current.host === owner.host &&
    current.startedAt === owner.startedAt &&
    isTaskSupervisor(current.supervisor);
  const assertProcessCurrent = (pid?: number) => {
    signal?.throwIfAborted();
    if (stalled && (pid === undefined || pid === stalled.pid)) {
      if (isPidAlive(stalled.pid)) {
        stalled.assertPhysicalCurrent();
      } else {
        stalled.confirmStopped();
      }
      return;
    }
    if (pid !== undefined && starts.has(pid)) {
      const capturedStart = starts.get(pid);
      const currentStart = readWindowsProcessStartTimeSync(pid, 5_000, ownerEnv);
      if (
        currentStart === null &&
        (isWindowsProcessDefinitelyExited(pid) ||
          probeWindowsTasklistProcessState(pid) === "missing")
      ) {
        throw exited;
      }
      if (currentStart === null || currentStart !== capturedStart) {
        throw new ScheduledTaskStopRefusal(
          `Could not verify captured process identity (pid ${pid}).`,
        );
      }
    }
  };
  return {
    owner,
    pids,
    port,
    env: ownerEnv,
    exited,
    assertProcessCurrent,
    acquireTerminationExclusion() {
      if (process.platform === "win32") {
        for (const pid of pids) {
          if (starts.has(pid)) {
            continue;
          }
          starts.set(
            pid,
            pid === owner?.pid
              ? owner.startedAt
              : readWindowsProcessStartTimeSync(pid, 5_000, ownerEnv),
          );
        }
      }
      if (
        owner?.port === port &&
        owner.state !== "dead" &&
        owner.supervisor &&
        !isTaskSupervisor(owner.supervisor)
      ) {
        const { kind, name } = owner.supervisor;
        const label = kind === "external" ? "external supervisor" : `${kind} ${name}`;
        throw new Error(
          `Gateway pid ${owner.pid} on port ${port} belongs to ${label}, not Scheduled Task ${taskName}. Run that supervisor's stop or restart command; the Gateway was left running.`,
        );
      }
      if (pids.length > 0 || (owner && owner.state !== "dead")) {
        return null;
      }
      const exclusion = tryAcquireGatewayStateOwner(resolveOpenClawStateSqlitePath(ownerEnv));
      if (!exclusion) {
        throw new Error(
          "Gateway lifecycle ownership is held without a published identity; leave it running and retry after startup finishes.",
        );
      }
      return exclusion;
    },
    async assertOwnerCurrent(this: void, pid?: number) {
      if (stalled && (pid === undefined || pid === stalled.pid)) {
        if (isPidAlive(stalled.pid)) {
          await stalled.assertCurrent();
        } else {
          stalled.confirmStopped();
        }
        return;
      }
      assertProcessCurrent(pid);
      const current = await readGatewayOwnerLeaseAsync({ env: ownerEnv });
      assertProcessCurrent(pid);
      // A released lease does not transfer authority over the captured PID incarnation.
      if (!current && (pid === undefined || !owner || starts.has(pid))) {
        return;
      }
      if (!current || !matchesOwner(current, pid)) {
        throw new ScheduledTaskStopRefusal("Gateway owner changed: the lease no longer matches.");
      }
    },
  };
}

async function resolveLegacyScheduledTaskOwnedGatewayPids(
  env: GatewayServiceEnv,
  command: GatewayServiceCommandConfig | null,
  port: number,
  probeHosts?: readonly string[],
  captured?: { pid: number; startedAt: number | null; starts: Map<number, number | null> },
): Promise<number[]> {
  const installedArguments = command?.programArguments;
  if (!installedArguments?.length) {
    return [];
  }
  const snapshot = readWindowsProcessSnapshot();
  if (process.platform === "win32" && snapshot) {
    // Cancel the captured supervisor before its child so an intentional stop cannot restart it.
    const supervisorPid = findInstalledProcessPid(
      snapshot,
      port,
      [...installedArguments, WINDOWS_TASK_SUPERVISOR_FLAG],
      () => true,
    );
    const gatewayPid = findInstalledGatewayChildPid(snapshot, port, installedArguments);
    if (gatewayPid) {
      // Capture only this snapshot; later discovery could adopt a replacement.
      const children = snapshot
        .filter((entry) => getSnapshotProcessId(entry) !== gatewayPid)
        .flatMap((row) => findInstalledGatewayChildPid([row], port, installedArguments) ?? []);
      return [...(supervisorPid ? [supervisorPid] : []), gatewayPid, ...children];
    }
    if (supervisorPid) {
      return [supervisorPid];
    }
    if (captured) {
      const ancestors = findForwardedGatewayAncestors(snapshot, installedArguments, captured);
      for (const [pid, startedAt] of ancestors) {
        captured.starts.set(pid, startedAt);
      }
      return [...ancestors.keys()].toReversed();
    }
    // A listener can be dual-stack or belong to another task; Windows control requires CIM argv proof.
    return [];
  }
  // Per-PID fallback still requires the same port and persisted argv.
  const diagnostics = await inspectPortUsage(port, {
    probeHosts: probeHosts ?? (await resolveGatewayServiceProbeHosts({ env, command })),
  }).catch(() => null);
  if (diagnostics?.status !== "busy") {
    return [];
  }
  const ownedPids = new Set<number>();
  const supervisorArguments = [...installedArguments, WINDOWS_TASK_SUPERVISOR_FLAG];
  for (const listener of diagnostics.listeners) {
    if (typeof listener.pid !== "number") {
      continue;
    }
    const argv = listener.commandLine
      ? parseWindowsNativeCommandLine(listener.commandLine)
      : process.platform === "win32"
        ? readWindowsProcessArgsSync(listener.pid)
        : null;
    if (!argv || parseTcpPortFromArgs(argv) !== port) {
      continue;
    }
    if (
      matchesInstalledProgramArguments(argv, installedArguments) ||
      (process.platform === "win32" &&
        (matchesInstalledProgramArguments(argv, supervisorArguments) ||
          matchesInstalledGatewayChildArguments(argv, installedArguments)))
    ) {
      ownedPids.add(listener.pid);
    }
  }
  return Array.from(ownedPids);
}

/** A completed native snapshot distinguishes no match from unavailable inspection. */
export async function readBoundedScheduledTaskProcess(
  env: GatewayServiceEnv,
  deadlineMs: number,
  installedCommand?: GatewayServiceCommandConfig | null,
): Promise<{ port: number; pid: number | null; command: GatewayServiceCommandConfig } | null> {
  const remaining = () => {
    const value = deadlineMs - performance.now();
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error("Scheduled Task inspection deadline expired.");
    }
    return value;
  };
  remaining();
  const command =
    installedCommand === undefined
      ? await awaitWithinDeadline(
          // Best-effort command reading only reads/parses the launcher file. Do
          // not race strict native queries or release their children unjoined.
          () =>
            readScheduledTaskCommand(env, { timeoutMs: remaining() }).catch(
              ignoreNonCleanupCommandError,
            ),
          deadlineMs,
          () => performance.now(),
        )
      : installedCommand;
  if (command === ABSOLUTE_DEADLINE_EXPIRED) {
    throw new Error("Scheduled Task inspection deadline expired.");
  }
  remaining();
  const port = resolveScheduledTaskCommandPort(env, command);
  if (!port || !command?.programArguments.length) {
    return null;
  }
  const snapshot = readWindowsProcessSnapshot(remaining());
  remaining();
  if (!snapshot || !snapshot.some((entry) => getSnapshotProcessId(entry) !== null)) {
    return null;
  }
  const gateway = shouldManageGatewayListenerPort(env);
  let pid = gateway
    ? findInstalledGatewayChildPid(snapshot, port, command.programArguments)
    : findInstalledProcessPid(snapshot, port, command.programArguments, isNodeHostArgv);
  if (pid === null && gateway && parseTcpPortFromArgs(command.programArguments) === null) {
    // Identical argv can serve different profiles/ports; an environment port needs its scoped owner.
    const candidates = snapshot.filter((entry) => {
      if (getSnapshotProcessId(entry) === null) {
        return false;
      }
      const argv = parseWindowsNativeCommandLine(entry.CommandLine ?? "");
      return (
        argv !== null &&
        (matchesInstalledProgramArguments(argv, command.programArguments) ||
          matchesInstalledGatewayChildArguments(argv, command.programArguments))
      );
    });
    if (candidates.length > 0) {
      const timeoutMs = Math.max(1, Math.ceil(remaining()));
      const owner = await readActiveGatewayLockIdentity({
        env: mergeGatewayServiceEnv(env, command),
        includeEmbedded: true,
        requireInspection: true,
        timeoutMs,
        signal: AbortSignal.timeout(timeoutMs),
      });
      remaining();
      if (!owner || owner.port !== port) {
        return null;
      }
      pid = candidates.some((entry) => getSnapshotProcessId(entry) === owner.pid)
        ? owner.pid
        : null;
      if (pid === null) {
        return null;
      }
    }
  }
  if (
    pid === null &&
    gateway &&
    snapshot.some((entry) => {
      const argv = parseWindowsNativeCommandLine(entry.CommandLine ?? "");
      return (
        getSnapshotProcessId(entry) !== null &&
        argv !== null &&
        matchesInstalledProgramArguments(argv, [
          ...command.programArguments,
          WINDOWS_TASK_SUPERVISOR_FLAG,
        ])
      );
    })
  ) {
    // A surviving supervisor can still create a child; neither state nor a free port proves absence.
    return null;
  }
  // An exact match proves presence; only a complete snapshot can prove absence.
  const complete =
    pid !== null || isCompleteWindowsProcessSnapshot(snapshot, command.programArguments[0]);
  remaining();
  return complete ? { port, pid, command } : null;
}

export async function terminateScheduledTaskNodeHost(
  env: GatewayServiceEnv,
  assertCurrent?: () => void,
  beforeMutation?: () => void | Promise<void>,
): Promise<number[]> {
  const command = await readScheduledTaskCommand(env).catch(() => null);
  const installedArguments = command?.programArguments;
  if (!installedArguments?.length) {
    return [];
  }
  const port = resolveScheduledTaskCommandPort(env, command);
  if (!port) {
    return [];
  }
  const snapshot = readWindowsProcessSnapshot();
  if (!snapshot) {
    return [];
  }
  // Match full persisted argv so a same-port OpenClaw process cannot impersonate this task.
  const pid = findInstalledProcessPid(snapshot, port, installedArguments, isNodeHostArgv);
  if (!pid) {
    return [];
  }
  if (beforeMutation) {
    await beforeMutation();
  }
  await terminateGatewayProcessTree(pid, assertCurrent);
  return [pid];
}

export async function terminateScheduledTaskGatewayListeners(
  env: GatewayServiceEnv,
  context?: { port: number | null; probeHosts: readonly string[] },
  assertCurrent?: () => void,
  stop?: {
    end: () => Promise<void>;
    beforeMutation?: () => void | Promise<void>;
    restart?: boolean;
    onStopped?: () => void;
    warn: (message: string) => void;
    onSettlement?: (fact: ScheduledTaskSettlement) => void;
    onRecovery?: () => void;
  },
): Promise<number[] | null> {
  const windows = process.platform === "win32";
  const ownership = shouldManageGatewayListenerPort(env)
    ? await resolveScheduledTaskGatewayOwnership(env, context)
    : null;
  if (!ownership) {
    if (stop && windows && shouldManageGatewayListenerPort(env)) {
      throw new Error("Gateway identity unavailable; stop refused and Gateway preserved.");
    }
    await stop?.end();
    return [];
  }
  const exclusion = ownership.acquireTerminationExclusion();
  // Authority checks read shared state while an ownerless Task is excluded.
  // Keep those reads admitted across settlement awaits, then drain before release.
  const resources = exclusion
    ? createOpenClawDatabaseMaintenanceScope({
        assertOwnerCurrent: exclusion.assertCurrent,
        assertDatabaseAccess: exclusion.assertDatabaseAccess,
      })
    : undefined;
  const terminate = async () => {
    await stop?.beforeMutation?.();
    const settle = stop && windows ? prepareScheduledTaskSettlement(resolveTaskName(env)) : null;
    try {
      await stop?.beforeMutation?.();
      const owner = ownership.owner;
      // Native recovery may lack the database engine selection. The file lock
      // still targets a captured task process; the Gateway revalidates its owner.
      const lock =
        stop && windows && !owner && ownership.pids.length > 0
          ? await readActiveGatewayLockIdentity({
              env: ownership.env,
              requireInspection: true,
            }).catch(() => undefined)
          : undefined;
      const target = owner
        ? { pid: owner.pid, ownerId: owner.owner, port: owner.port }
        : lock?.ownerId && lock.port === ownership.port
          ? lock
          : undefined;
      if (stop && windows && target && ownership.pids.includes(target.pid)) {
        let dispatched = false;
        try {
          const { callGatewayCli } = await import("../gateway/call.js");
          await callGatewayCli({
            method: "gateway.stop.request",
            params: { target: { pid: target.pid, ownerId: target.ownerId, port: target.port } },
            localPortOverride: target.port,
            sharedStateMode: "read-only",
            allowLocalBackendAuthNone: true,
            requiredMethods: ["gateway.stop.request"],
            prepareDispatchCurrent: () => ownership.assertOwnerCurrent(target.pid),
            assertDispatchCurrent: () => {
              assertGatewayServiceUpdateCurrent();
              assertCurrent?.();
              ownership.assertProcessCurrent(target.pid);
              dispatched = true;
            },
          });
        } catch (error) {
          // A lost reply can follow acceptance; only a correlated rejection rules it out.
          if (isGatewayProtocolResponseError(error)) {
            dispatched = false;
          }
        }
        await waitForProcessExit(target.pid, dispatched ? GATEWAY_SERVICE_STOP_TIMEOUT_MS : 0);
      }
      if (stop && !windows) {
        await stop.end();
      }
      for (const pid of ownership.pids) {
        if (stop && windows && (await waitForProcessExit(pid, 0))) {
          continue;
        }
        try {
          await terminateGatewayProcessTree(
            pid,
            () => {
              assertCurrent?.();
              ownership.assertProcessCurrent(pid);
            },
            () => retryScheduledTaskLeaseRead(() => ownership.assertOwnerCurrent(pid)),
          );
        } catch (error) {
          if (!stop || error !== ownership.exited) {
            throw error;
          }
        }
      }
      if (stop && !exclusion) {
        await retryScheduledTaskLeaseRead(ownership.assertOwnerCurrent);
      }
    } catch (error) {
      if (!stop || !ownership.pids.length || !isScheduledTaskSqliteSharingError(error)) {
        throw error;
      }
      for (const pid of ownership.pids) {
        if (!(await waitForProcessExit(pid, 15_000))) {
          throw new Error("Gateway still alive; refusing another state writer.", { cause: error });
        }
      }
      stop.onRecovery?.();
      stop.warn("SQLite owner inspection is locked after stop; continuing with the port check.");
    }
    if (ownership.pids.length > 0) {
      stop?.onStopped?.();
    }
    if (settle && stop) {
      const fact = await settle(() => {
        assertGatewayServiceUpdateCurrent();
        assertCurrent?.();
      }, stop.end);
      stop.onSettlement?.(fact);
      if (fact.status === "replaced") {
        throw new ScheduledTaskStopRefusal("The Scheduled Task run changed during stop.");
      }
      if (fact.status === "unavailable") {
        if (!stop.restart || !ownership.pids.length) {
          throw new Error("Task settlement unavailable; stop unverified.", { cause: fact });
        }
        stop.warn("Task settlement unavailable after Gateway exit; attempting /Run.");
      }
    }
    return ownership.pids;
  };
  const errors: unknown[] = [];
  try {
    return await (resources ? resources.run(terminate) : terminate());
  } catch (error) {
    errors.push(error);
    if (!stop || !(error instanceof ScheduledTaskStopRefusal)) {
      throw error;
    }
    stop.warn(`Gateway replacement or unverified process preserved during stop. ${error.message}`);
    return null;
  } finally {
    // Failed drainage is terminal for native CLI control; retain exclusion until process exit.
    try {
      await resources?.close();
      exclusion?.release();
    } catch (error) {
      errors.push(error);
      throwSqliteLifecycleErrors(errors, "Scheduled Task stop and state cleanup failed");
    }
  }
}

export function probeProcessState(pid: number): "alive" | "missing" | "unknown" {
  if (process.platform === "win32") {
    const snapshot = readWindowsProcessSnapshot();
    if (snapshot) {
      return snapshot.some((entry) => getSnapshotProcessId(entry) === pid) ? "alive" : "missing";
    }
    return probeWindowsTasklistProcessState(pid);
  }
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ESRCH" ? "missing" : "unknown";
  }
}

function probeWindowsTasklistProcessState(pid: number): "alive" | "missing" | "unknown" {
  const tasklist = spawnSync(
    getWindowsSystem32ExePath("tasklist.exe"),
    ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"],
    { env: resolveServiceManagerEnv(), encoding: "utf8", timeout: 1_500, windowsHide: true },
  );
  if (tasklist.error || tasklist.status !== 0) {
    return "unknown";
  }
  return tasklist.stdout.split(/\r?\n/).some((line) => line.includes(`,"${pid}",`))
    ? "alive"
    : "missing";
}

async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const probe = process.platform === "win32" ? probeWindowsTasklistProcessState : probeProcessState;
  const deadline = monotonicDeadlineAfter(timeoutMs);
  while (remainingMonotonicMs(deadline) > 0) {
    if (probe(pid) === "missing") {
      return true;
    }
    await sleep(100);
  }
  return probe(pid) === "missing";
}

export async function stopStalledGatewayStartup(
  stalled: NonNullable<Awaited<ReturnType<typeof captureStalledGatewayStartup>>>,
  assertCurrent?: () => void,
): Promise<void> {
  const assertTarget = () => {
    assertGatewayServiceUpdateCurrent();
    assertCurrent?.();
    stalled.assertPhysicalCurrent();
  };
  if (isPidAlive(stalled.pid)) {
    if (process.platform === "win32") {
      await terminateGatewayProcessTree(stalled.pid, assertTarget, stalled.assertCurrent);
    } else {
      await stalled.assertCurrent();
      assertTarget();
      process.kill(stalled.pid, "SIGTERM");
      if (!(await waitForProcessExit(stalled.pid, 300))) {
        await stalled.assertCurrent();
        assertTarget();
        process.kill(stalled.pid, "SIGKILL");
      }
      if (!(await waitForProcessExit(stalled.pid, WINDOWS_FORCED_PROCESS_EXIT_TIMEOUT_MS))) {
        throw new Error(`Gateway startup pid ${stalled.pid} exit could not be confirmed`);
      }
    }
  }
  stalled.confirmStopped();
}

export async function terminateGatewayProcessTree(
  pid: number,
  assertCurrent?: () => void,
  prepareCurrent?: () => Promise<void>,
): Promise<void> {
  const graceMs = 300;
  assertGatewayServiceUpdateCurrent();
  if (prepareCurrent) {
    await prepareCurrent();
  }
  assertGatewayServiceUpdateCurrent();
  assertCurrent?.();
  if (process.platform !== "win32") {
    // These PIDs come from argv/port ownership; leader verification avoids signaling our group.
    killProcessTree(pid, { graceMs });
    return;
  }
  const taskkillPath = getWindowsSystem32ExePath("taskkill.exe");
  const taskkill = (force: boolean) =>
    spawnSync(taskkillPath, [...(force ? ["/F"] : []), "/T", "/PID", String(pid)], {
      env: resolveServiceManagerEnv(),
      stdio: "ignore",
      timeout: 5_000,
      windowsHide: true,
    });
  const graceful = taskkill(false);
  // Direct PID probes avoid signaling an exited owner despite a lagging CIM snapshot.
  if (await waitForProcessExit(pid, graceful.status === 0 && !graceful.error ? graceMs : 0)) {
    return;
  }
  assertGatewayServiceUpdateCurrent();
  if (prepareCurrent) {
    await prepareCurrent();
  }
  assertGatewayServiceUpdateCurrent();
  assertCurrent?.();
  const forced = taskkill(true);
  if (forced.error || forced.status !== 0) {
    if (probeProcessState(pid) === "missing") {
      return;
    }
    throw new Error(`taskkill could not terminate gateway process ${pid}`);
  }
  if (!(await waitForProcessExit(pid, WINDOWS_FORCED_PROCESS_EXIT_TIMEOUT_MS))) {
    throw new Error(`gateway process ${pid} exit could not be confirmed after taskkill`);
  }
}
