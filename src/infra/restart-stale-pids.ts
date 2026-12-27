import { spawnSync } from "node:child_process";
import path from "node:path";
import { formatErrorMessage as formatRawErrorMessage } from "@openclaw/normalization-core/error-coercion";
import { parseStrictPositiveInteger } from "@openclaw/normalization-core/number-coercion";
import { uniqueValues } from "@openclaw/normalization-core/string-normalization";
import { readProcessAncestry } from "@openclaw/proc-safe/identity";
import { resolveGatewayPort } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { readUnixProcessGroupMembers, signalProcessTree } from "../process/kill-tree.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import {
  getFileLockProcessStartTime,
  isPidAlive,
  isPidDefinitelyDead,
  MAX_ANCESTOR_WALK_DEPTH,
  readLinuxProcessStat,
} from "../shared/pid-alive.js";
import { sleep } from "../utils/sleep.js";
import { formatErrorMessage, hasErrnoCode } from "./errors.js";
import { readGatewayLockProcessCmdline } from "./gateway-lock-process.js";
import { readGatewayOwnerLease, readGatewayOwnerLeaseAsync } from "./gateway-owner-lease.js";
import type { GatewayOwnerLeaseIdentity } from "./gateway-owner-lease.types.js";
import { classifyOpenClawArgv } from "./gateway-process-argv.js";
import { resolveLsofCommandSync } from "./ports-lsof.js";
import { resolveDiagnosticProcessEnv } from "./process-env.js";
import { spawnPsSync } from "./spawn-ps.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import { getWindowsInstallRoots } from "./windows-install-roots.js";
import {
  readWindowsListeningPidsOnPortSync,
  readWindowsListeningPidsResultSync,
  readWindowsProcessArgsResultSync,
  readWindowsProcessArgsSync,
  type WindowsProcessArgsResult,
  type WindowsListeningPidsResult,
} from "./windows-port-pids.js";

const getInitialLsofTimeoutMs = () => resolveTimeoutMs("infra.initial-lsof", 5000);
const getProcessInspectionTimeoutMs = () =>
  resolveTimeoutMs("infra.restart-stale-pids.process-inspection", 2000);
const getStaleSigtermWaitMs = () => resolveTimeoutMs("infra.stale-sigterm-wait", 600);
const getStaleSigkillWaitMs = () => resolveTimeoutMs("infra.stale-sigkill-wait", 400);
const PORT_FREE_POLL_INTERVAL_MS = 50;
const getPortFreeTimeoutMs = () => resolveTimeoutMs("infra.restart-stale-pids.port-free", 2000);
const getPollSpawnTimeoutMs = () => resolveTimeoutMs("infra.poll-spawn", 400);

const restartLog = createSubsystemLogger("restart");

export async function terminateStaleGatewayPids(
  pids: number[],
  options: { env?: NodeJS.ProcessEnv; assertCurrent?: () => void } = {},
): Promise<number[]> {
  const inspectionSignal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  const ownerContext = { env: options.env };
  if (await readGatewayOwnerLeaseAsync({ ...ownerContext, signal: inspectionSignal })) {
    return [];
  }
  const targets = Array.from(
    new Set(pids.filter((pid) => Number.isSafeInteger(pid) && pid > 0)),
  ).map((pid) => ({ pid, startedAt: getFileLockProcessStartTime(pid, options.env) }));
  const canSignal = async (target: (typeof targets)[number]) => {
    if (
      target.startedAt === null ||
      isPidDefinitelyDead(target.pid) ||
      (await readGatewayOwnerLeaseAsync({ ...ownerContext, signal: inspectionSignal })) ||
      getFileLockProcessStartTime(target.pid, options.env) !== target.startedAt
    ) {
      return false;
    }
    inspectionSignal?.throwIfAborted();
    options.assertCurrent?.();
    return true;
  };
  const signal = (pid: number, value: "SIGTERM" | "SIGKILL", detached?: boolean) =>
    new Promise<void>((resolve) => {
      signalProcessTree(pid, value, { detached, onComplete: resolve });
    });
  const signaled: Array<{ target: (typeof targets)[number]; members: typeof targets }> = [];
  for (const target of targets) {
    const members = readUnixProcessGroupMembers(target.pid).map((pid) =>
      pid === target.pid
        ? target
        : { pid, startedAt: getFileLockProcessStartTime(pid, options.env) },
    );
    const currentMembers = new Set(readUnixProcessGroupMembers(target.pid));
    if (await canSignal(target)) {
      await signal(target.pid, "SIGTERM");
      signaled.push({ target, members: members.filter(({ pid }) => currentMembers.has(pid)) });
    }
  }
  if (signaled.length > 0) {
    await sleep(300, inspectionSignal);
    for (const { members } of signaled) {
      for (const member of members) {
        if (await canSignal(member)) {
          await signal(member.pid, "SIGKILL", false);
        }
      }
    }
    await sleep(200, inspectionSignal);
  }
  return signaled.map(({ target }) => target.pid);
}

function sleepSync(ms: number): void {
  const timeoutMs = Math.max(0, Math.floor(ms));
  if (timeoutMs <= 0) {
    return;
  }
  try {
    const lock = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(lock, 0, 0, timeoutMs);
  } catch {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {}
  }
}

function inspectProcfsAncestors(
  pids: Set<number>,
  options: { requireVerifiedParent?: boolean; throughPid?: number },
): { pids: Set<number>; complete: boolean } {
  let pid = process.pid;
  let current = readLinuxProcessStat(pid);
  const seen = new Set([pid]);
  for (let depth = 0; current && depth < MAX_ANCESTOR_WALK_DEPTH + 2; depth++) {
    if (pid === options.throughPid || current.parentPid <= 1) {
      if (current.parentPid === 1) {
        pids.add(1);
      }
      return { pids, complete: true };
    }
    const parentPid = current.parentPid;
    if (seen.has(parentPid)) {
      break;
    }
    const parent = readLinuxProcessStat(parentPid);
    if (!parent || parent.startedAt > current.startedAt) {
      if (!parent && !options.requireVerifiedParent) {
        pids.add(parentPid);
      }
      break;
    }
    pids.add(parentPid);
    seen.add(parentPid);
    pid = parentPid;
    current = parent;
  }
  return { pids, complete: false };
}

type AncestorIdentity = { pid: number; parentPid: number; startTimeMicros: number };

function readDarwinHiddenParentSync(pid: number, timeoutMs: number): AncestorIdentity | null {
  const result = spawnSync("ps", ["-o", "ppid=,lstart=", "-p", String(pid)], {
    env: { ...resolveDiagnosticProcessEnv(), LC_ALL: "C", TZ: "UTC" },
    encoding: "utf8",
    killSignal: "SIGKILL",
    timeout: timeoutMs,
  });
  const match = /^\s*(\d+)\s+(\S.*\S)\s*$/u.exec(result.stdout ?? "");
  const startedAt = Date.parse(`${match?.[2]} UTC`);
  return result.status === 0 && match && Number.isFinite(startedAt)
    ? { pid, parentPid: Number(match[1]), startTimeMicros: startedAt * 1000 }
    : null;
}

function resumeDarwinAncestry(
  chain: AncestorIdentity[],
  maxDepth: number,
  throughPid: number | undefined,
  timeoutMs: number,
): boolean {
  while (chain.length < maxDepth) {
    const child = chain.at(-1)!;
    const hidden = readDarwinHiddenParentSync(child.parentPid, timeoutMs);
    if (!hidden || hidden.startTimeMicros > child.startTimeMicros) {
      return false;
    }
    chain.push(hidden);
    if (hidden.pid === throughPid || hidden.parentPid <= 1) {
      return true;
    }
    let next: ReturnType<typeof readProcessAncestry>;
    try {
      next = readProcessAncestry(hidden.parentPid, {
        maxDepth: maxDepth - chain.length,
        ...(throughPid === undefined ? {} : { throughPid }),
      });
    } catch {
      continue;
    }
    if (!next || next.chain[0]!.startTimeMicros >= hidden.startTimeMicros + 1_000_000) {
      return false;
    }
    chain.push(...next.chain);
    if (next.stoppedBy !== "unreadable-parent") {
      return next.complete;
    }
  }
  return false;
}

export function inspectSelfAndAncestorPidsSync(
  spawnTimeoutMs = getProcessInspectionTimeoutMs(),
  options: { requireVerifiedParent?: boolean; throughPid?: number } = {},
): { pids: Set<number>; complete: boolean } {
  const pids = new Set<number>([process.pid]);
  const immediateParent = process.ppid;
  if (
    !options.requireVerifiedParent &&
    Number.isSafeInteger(immediateParent) &&
    immediateParent > 0
  ) {
    pids.add(immediateParent);
  }
  if (process.pid === 1) {
    return { pids, complete: true };
  }
  try {
    const maxDepth = MAX_ANCESTOR_WALK_DEPTH + 2;
    const ancestry = readProcessAncestry(process.pid, {
      maxDepth,
      ...(options.throughPid === undefined ? {} : { throughPid: options.throughPid }),
    });
    if (!ancestry) {
      return { pids, complete: false };
    }
    const chain: AncestorIdentity[] = [...ancestry.chain];
    let complete = ancestry.complete;
    let stoppedUnreadable = ancestry.stoppedBy === "unreadable-parent";
    if (stoppedUnreadable && process.platform === "darwin") {
      complete = resumeDarwinAncestry(chain, maxDepth, options.throughPid, spawnTimeoutMs);
      stoppedUnreadable = !complete;
    }
    for (const identity of chain) {
      pids.add(identity.pid);
    }
    const parentPid = chain.at(-1)?.parentPid;
    if (parentPid === 1 || (!options.requireVerifiedParent && stoppedUnreadable && parentPid)) {
      pids.add(parentPid);
    }
    return { pids, complete };
  } catch {
    return inspectProcfsAncestors(pids, options);
  }
}

export function getSelfAndAncestorPidsSync(
  spawnTimeoutMs = getProcessInspectionTimeoutMs(),
  options: { requireVerifiedParent?: boolean } = {},
): Set<number> {
  return inspectSelfAndAncestorPidsSync(spawnTimeoutMs, options).pids;
}

function getExcludedGatewayPidsSync(spawnTimeoutMs: number, protectedPid?: number): Set<number> {
  const excluded = getSelfAndAncestorPidsSync(spawnTimeoutMs);
  if (typeof protectedPid === "number" && Number.isSafeInteger(protectedPid) && protectedPid > 0) {
    excluded.add(protectedPid);
  }
  return excluded;
}

function parsePsCommandLine(raw: string): string[] {
  const args: string[] = [];
  for (const match of raw.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const value = match[1] ?? match[2] ?? match[3];
    if (value) {
      args.push(value);
    }
  }
  return args;
}

function readUnixProcessArgsSync(pid: number, spawnTimeoutMs: number): string[] | null {
  const args = readGatewayLockProcessCmdline(pid, process.platform, spawnTimeoutMs);
  if (args?.length || process.platform === "darwin") {
    return args;
  }
  const res = spawnPsSync(["-ww", "-p", String(pid), "-o", "command="], spawnTimeoutMs);
  if (res.error || res.status !== 0 || !res.stdout.trim()) {
    return null;
  }
  return parsePsCommandLine(res.stdout.trim());
}

function parsePidsFromLsofOutput(
  stdout: string,
  spawnTimeoutMs: number,
  protectedPid?: number,
): number[] {
  const excluded = getExcludedGatewayPidsSync(spawnTimeoutMs, protectedPid);
  const pids: number[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const pid = line.startsWith("p") ? parseStrictPositiveInteger(line.slice(1)) : undefined;
    if (!pid || excluded.has(pid)) {
      continue;
    }
    const args = readUnixProcessArgsSync(pid, spawnTimeoutMs);
    if (
      args != null &&
      classifyOpenClawArgv(args, { command: "gateway", pid }).kind === "openclaw"
    ) {
      pids.push(pid);
    }
  }
  return uniqueValues(pids);
}

function verifyWindowsGatewayArgv(pid: number, args: string[] | null): boolean {
  if (!args) {
    return false;
  }
  const identity = classifyOpenClawArgv(args, { command: "gateway", pid });
  if (identity.kind === "unclassified") {
    restartLog.warn(`Could not classify PID ${pid}: ${identity.reason}; leaving listener running.`);
  }
  return identity.kind === "openclaw";
}

function filterVerifiedWindowsGatewayPids(rawPids: number[], protectedPid?: number): number[] {
  const excluded = getExcludedGatewayPidsSync(getProcessInspectionTimeoutMs(), protectedPid);
  return uniqueValues(rawPids)
    .filter((pid) => Number.isFinite(pid) && pid > 0 && !excluded.has(pid))
    .filter((pid) => verifyWindowsGatewayArgv(pid, readWindowsProcessArgsSync(pid)));
}

function filterVerifiedWindowsGatewayPidsResult(
  rawPids: number[],
  processArgsResult: (pid: number) => WindowsProcessArgsResult,
  protectedPid?: number,
): WindowsListeningPidsResult {
  const excluded = getExcludedGatewayPidsSync(getProcessInspectionTimeoutMs(), protectedPid);
  const verified: number[] = [];
  for (const pid of uniqueValues(rawPids)) {
    if (!Number.isFinite(pid) || pid <= 0 || excluded.has(pid)) {
      continue;
    }
    const argsResult = processArgsResult(pid);
    if (!argsResult.ok) {
      return { ok: false, permanent: argsResult.permanent };
    }
    if (verifyWindowsGatewayArgv(pid, argsResult.args)) {
      verified.push(pid);
    }
  }
  return { ok: true, pids: verified };
}

type CleanStaleGatewayProcessesOptions = {
  env?: NodeJS.ProcessEnv;
  assertCurrent?: () => void;
  protectedPid?: number;
  resolveProtectedPid?: () => number | undefined;
};

function resolveProtectedPidAfterEnumeration(
  options: CleanStaleGatewayProcessesOptions | undefined,
): number | undefined {
  return options?.resolveProtectedPid ? options.resolveProtectedPid() : options?.protectedPid;
}

function findVerifiedWindowsGatewayPidsOnPortResultSync(
  port: number,
  options?: CleanStaleGatewayProcessesOptions,
): WindowsListeningPidsResult {
  const result = readWindowsListeningPidsResultSync(port);
  if (!result.ok) {
    return result;
  }
  return filterVerifiedWindowsGatewayPidsResult(
    result.pids,
    (pid) => readWindowsProcessArgsResultSync(pid),
    resolveProtectedPidAfterEnumeration(options),
  );
}

function scanListeningPort(port: number, timeout: number) {
  const lsof = resolveLsofCommandSync();
  return spawnSync(lsof, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpc"], {
    env: resolveDiagnosticProcessEnv(),
    encoding: "utf8",
    timeout,
  });
}

function findGatewayPidsOnPortWithProtectedPidSync(
  port: number,
  lsofTimeoutMs: number,
  processInspectionTimeoutMs: number,
  options?: CleanStaleGatewayProcessesOptions,
): number[] {
  if (process.platform === "win32") {
    const rawPids = readWindowsListeningPidsOnPortSync(port);
    return filterVerifiedWindowsGatewayPids(rawPids, resolveProtectedPidAfterEnumeration(options));
  }
  const res = scanListeningPort(port, lsofTimeoutMs);
  if (res.error) {
    const code = (res.error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return [];
    }
    const detail = code && code.trim().length > 0 ? code : res.error.message;
    restartLog.warn(`lsof failed during initial stale-pid scan for port ${port}: ${detail}`);
    return [];
  }
  if (res.status === 1) {
    return [];
  }
  if (res.status !== 0) {
    restartLog.warn(
      `lsof exited with status ${res.status} during initial stale-pid scan for port ${port}; skipping stale pid check`,
    );
    return [];
  }
  return parsePidsFromLsofOutput(
    res.stdout,
    processInspectionTimeoutMs,
    resolveProtectedPidAfterEnumeration(options),
  );
}

export function findGatewayPidsOnPortSync(port: number, spawnTimeoutMs?: number): number[] {
  return findGatewayPidsOnPortWithProtectedPidSync(
    port,
    spawnTimeoutMs ?? getInitialLsofTimeoutMs(),
    spawnTimeoutMs ?? getProcessInspectionTimeoutMs(),
  );
}

type PollResult = { free: boolean } | { free: null; permanent: boolean };

function pollPortOnce(port: number): PollResult {
  try {
    if (process.platform === "win32") {
      const result = readWindowsListeningPidsResultSync(port, getPollSpawnTimeoutMs());
      return result.ok
        ? { free: result.pids.length === 0 }
        : { free: null, permanent: result.permanent };
    }
    const res = scanListeningPort(port, getPollSpawnTimeoutMs());
    if (res.error) {
      const code = (res.error as NodeJS.ErrnoException).code;
      const permanent = code === "ENOENT" || code === "EACCES" || code === "EPERM";
      return { free: null, permanent };
    }
    if (res.status === 1) {
      return res.stdout.trim() ? { free: false } : { free: true };
    }
    if (res.status !== 0) {
      return { free: null, permanent: false };
    }
    return { free: false };
  } catch {
    return { free: null, permanent: false };
  }
}

type StaleGatewayCleanupStep = { type: "lease" } | { type: "wait"; ms: number };
type StaleGatewayCleanupSteps<T> = Generator<
  StaleGatewayCleanupStep,
  T,
  GatewayOwnerLeaseIdentity | undefined
>;

function* canSignalStaleProcess(
  pid: number,
  starts: ReadonlyMap<number, number | null>,
  options: CleanStaleGatewayProcessesOptions | undefined,
  assertCurrent: () => void,
): StaleGatewayCleanupSteps<boolean> {
  const owner = yield { type: "lease" };
  if (owner) {
    return false;
  }
  const startedAt = starts.get(pid);
  if (startedAt == null || getFileLockProcessStartTime(pid, options?.env) !== startedAt) {
    restartLog.warn(
      `stale gateway process pid ${pid} identity changed or unavailable; process preserved`,
    );
    return false;
  }
  assertCurrent();
  return true;
}

function* terminateStaleProcesses(
  pids: number[],
  starts: ReadonlyMap<number, number | null>,
  options: CleanStaleGatewayProcessesOptions | undefined,
  assertCurrent: () => void,
): StaleGatewayCleanupSteps<number[]> {
  if (process.platform === "win32") {
    return yield* terminateStaleProcessesWindows(pids, starts, options, assertCurrent);
  }
  const killed: number[] = [];
  for (const pid of pids) {
    if (!(yield* canSignalStaleProcess(pid, starts, options, assertCurrent))) {
      break;
    }
    if (trySignalStaleProcess(pid, "SIGTERM")) {
      killed.push(pid);
    }
  }
  if (killed.length === 0) {
    return killed;
  }
  yield { type: "wait", ms: getStaleSigtermWaitMs() };
  for (const pid of killed) {
    if (isPidAlive(pid)) {
      if (!(yield* canSignalStaleProcess(pid, starts, options, assertCurrent))) {
        break;
      }
      trySignalStaleProcess(pid, "SIGKILL");
    }
  }
  yield { type: "wait", ms: getStaleSigkillWaitMs() };
  return killed;
}

function trySignalStaleProcess(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch (error) {
    if (!hasErrnoCode(error, "ESRCH")) {
      restartLog.warn(
        `failed to send ${signal} to stale gateway process ${pid}: ${formatErrorMessage(error)}`,
      );
    }
    return false;
  }
}

function* terminateStaleProcessesWindows(
  pids: number[],
  starts: ReadonlyMap<number, number | null>,
  options: CleanStaleGatewayProcessesOptions | undefined,
  assertCurrent: () => void,
): StaleGatewayCleanupSteps<number[]> {
  const taskkillPath = path.win32.join(
    getWindowsInstallRoots().systemRoot,
    "System32",
    "taskkill.exe",
  );
  const taskkill = (args: string[]) =>
    spawnSync(taskkillPath, args, {
      stdio: "ignore",
      timeout: resolveTimeoutMs("infra.restart-stale-pids.taskkill", 5000),
      windowsHide: true,
    });
  const killed: number[] = [];
  for (const pid of pids) {
    if (!(yield* canSignalStaleProcess(pid, starts, options, assertCurrent))) {
      break;
    }
    const graceful = taskkill(["/T", "/PID", String(pid)]);
    const gracefulFailed = graceful.error != null || (graceful.status ?? 0) !== 0;
    if (!gracefulFailed && !isPidAlive(pid)) {
      killed.push(pid);
      continue;
    }
    yield { type: "wait", ms: getStaleSigtermWaitMs() };
    if (!isPidAlive(pid)) {
      killed.push(pid);
      continue;
    }
    if (!(yield* canSignalStaleProcess(pid, starts, options, assertCurrent))) {
      break;
    }
    const forced = taskkill(["/F", "/T", "/PID", String(pid)]);
    if (forced.error != null || (forced.status ?? 0) !== 0) {
      continue;
    }
    yield { type: "wait", ms: getStaleSigkillWaitMs() };
    if (!isPidAlive(pid)) {
      killed.push(pid);
    }
  }
  return killed;
}

function* waitForPortFree(port: number): StaleGatewayCleanupSteps<void> {
  const deadline = Date.now() + getPortFreeTimeoutMs();
  while (Date.now() < deadline) {
    const result = pollPortOnce(port);
    if (result.free === true) {
      return;
    }
    if (result.free === null && result.permanent) {
      return;
    }
    yield { type: "wait", ms: PORT_FREE_POLL_INTERVAL_MS };
  }
  restartLog.warn(`port ${port} still in use after ${getPortFreeTimeoutMs()}ms; proceeding anyway`);
}

function* cleanStaleGatewayProcessesSteps(
  portOverride: number | undefined,
  options: CleanStaleGatewayProcessesOptions | undefined,
  assertCurrent: () => void,
): StaleGatewayCleanupSteps<number[]> {
  if (yield { type: "lease" }) {
    return [];
  }
  const port =
    typeof portOverride === "number" && Number.isFinite(portOverride) && portOverride > 0
      ? Math.floor(portOverride)
      : resolveGatewayPort(undefined, options?.env ?? process.env);
  const stalePids =
    process.platform === "win32"
      ? (() => {
          const result = findVerifiedWindowsGatewayPidsOnPortResultSync(port, options);
          if (result.ok) {
            return result.pids;
          }
          return undefined;
        })()
      : findGatewayPidsOnPortWithProtectedPidSync(
          port,
          getInitialLsofTimeoutMs(),
          getProcessInspectionTimeoutMs(),
          options,
        );
  if (!stalePids) {
    yield* waitForPortFree(port);
    return [];
  }
  const starts = new Map(
    stalePids.map((pid) => [pid, getFileLockProcessStartTime(pid, options?.env)]),
  );
  if (stalePids.length === 0 || (yield { type: "lease" })) {
    return [];
  }
  restartLog.warn(
    `killing ${stalePids.length} stale gateway process(es) before restart: ${stalePids.join(", ")}`,
  );
  const killed = yield* terminateStaleProcesses(stalePids, starts, options, assertCurrent);
  yield* waitForPortFree(port);
  return killed;
}

function reportStaleGatewayCleanupFailure(error: unknown): number[] {
  restartLog.warn(`stale gateway process cleanup failed: ${formatRawErrorMessage(error)}`);
  return [];
}

export function cleanStaleGatewayProcessesSync(
  portOverride?: number,
  options?: CleanStaleGatewayProcessesOptions,
): number[] {
  try {
    const operation = cleanStaleGatewayProcessesSteps(portOverride, options, () =>
      options?.assertCurrent?.(),
    );
    let next = operation.next();
    while (!next.done) {
      if (next.value.type === "lease") {
        next = operation.next(readGatewayOwnerLease({ env: options?.env }));
      } else {
        sleepSync(next.value.ms);
        next = operation.next(undefined);
      }
    }
    return next.value;
  } catch (error) {
    return reportStaleGatewayCleanupFailure(error);
  }
}

export async function cleanStaleGatewayProcesses(
  portOverride?: number,
  options?: CleanStaleGatewayProcessesOptions,
): Promise<number[]> {
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  try {
    signal?.throwIfAborted();
    const operation = cleanStaleGatewayProcessesSteps(portOverride, options, () => {
      signal?.throwIfAborted();
      options?.assertCurrent?.();
    });
    let next = operation.next();
    while (!next.done) {
      let owner: GatewayOwnerLeaseIdentity | undefined;
      if (next.value.type === "lease") {
        owner = await readGatewayOwnerLeaseAsync({ env: options?.env, signal });
      } else {
        await sleep(next.value.ms, signal);
      }
      signal?.throwIfAborted();
      next = operation.next(owner);
    }
    return next.value;
  } catch (error) {
    signal?.throwIfAborted();
    return reportStaleGatewayCleanupFailure(error);
  }
}
