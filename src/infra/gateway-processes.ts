import path from "node:path";
import { uniqueValues } from "@openclaw/normalization-core/string-normalization";
import { readProcessIdentity } from "@openclaw/proc-safe/identity";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import { resolveRuntimeScriptPosition } from "../daemon/runtime-binary.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { readGatewayLockProcessCmdline } from "./gateway-lock-process.js";
import { readGatewayOwnerLease, readGatewayOwnerLeaseAsync } from "./gateway-owner-lease.js";
import type { GatewayOwnerLeaseIdentity } from "./gateway-owner-lease.types.js";
import { classifyOpenClawArgv, readProcessWorkingDirectories } from "./gateway-process-argv.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleaseEntrypointForForwardingTree,
  resolveGitReleaseEntrypointForLauncher,
  resolveGitReleasePrefix,
} from "./git-release-paths.js";
import { findGatewayPidsOnPortSync as findUnixGatewayPidsOnPortSync } from "./restart-stale-pids.js";
import { resolveSqliteInspectionSignal } from "./sqlite-readonly-worker-context.js";
import { readWindowsListeningPidsOnPortSync } from "./windows-port-pids.js";

type GatewayProcessContext = { env?: NodeJS.ProcessEnv; port?: number };

function inspectGatewayProcessArgv(pid: number, context: GatewayProcessContext) {
  const options = { ...context, pid, command: "gateway" };
  const identity = classifyOpenClawArgv(
    readGatewayLockProcessCmdline(pid, process.platform, 1000, undefined, context.env) ?? [],
    options,
  );
  return {
    identity,
    requiresLease: identity.kind !== "openclaw" && process.platform === "win32",
    withOwner: (owner: GatewayOwnerLeaseIdentity | undefined) =>
      classifyOpenClawArgv([], { ...options, owner }),
  };
}

function inspectGatewayProcess(pid: number, context: GatewayProcessContext) {
  try {
    const inspection = inspectGatewayProcessArgv(pid, context);
    return inspection.requiresLease
      ? inspection.withOwner(readGatewayOwnerLease({ ...context, current: true }))
      : inspection.identity;
  } catch {
    return { kind: "unclassified", reason: "process ownership inspection failed" } as const;
  }
}

export async function findVerifiedGatewayListenerPidsOnPort(
  port: number,
  context: { env?: NodeJS.ProcessEnv } = {},
): Promise<number[]> {
  const signal = resolveSqliteInspectionSignal(getAsyncWorkSignal());
  signal?.throwIfAborted();
  const verified: number[] = [];
  for (const pid of gatewayListenerPidsOnPort(port)) {
    try {
      signal?.throwIfAborted();
      const inspection = inspectGatewayProcessArgv(pid, { ...context, port });
      const owner = inspection.requiresLease
        ? await readGatewayOwnerLeaseAsync({ ...context, port })
        : undefined;
      signal?.throwIfAborted();
      const current = inspection.requiresLease ? inspection.withOwner(owner) : inspection.identity;
      if (current.kind === "openclaw") {
        verified.push(pid);
      }
    } catch {
      signal?.throwIfAborted();
    }
  }
  return verified;
}

export function signalVerifiedGatewayPidSync(
  pid: number,
  signal: "SIGTERM" | "SIGUSR1",
  context: GatewayProcessContext = {},
): void {
  if (inspectGatewayProcess(pid, context).kind !== "openclaw") {
    throw new Error(`refusing to signal non-gateway process pid ${pid}`);
  }
  signalLivePid(pid, signal);
}

function signalLivePid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
      throw err;
    }
  }
}

export async function stopVerifiedGatewayPid(
  pid: number,
  context: GatewayProcessContext = {},
): Promise<number> {
  const launcher = await resolveReleaseLauncherPid(pid, context);
  if (launcher === undefined) {
    signalVerifiedGatewayPidSync(pid, "SIGTERM", context);
    return pid;
  }
  signalLivePid(launcher, "SIGTERM");
  return launcher;
}

async function resolveReleaseLauncherPid(pid: number, context: GatewayProcessContext) {
  if (process.platform === "win32" || inspectGatewayProcess(pid, context).kind !== "openclaw") {
    return undefined;
  }
  let parentPid: number | undefined;
  try {
    parentPid = readProcessIdentity(pid)?.parentPid;
  } catch {
    return undefined;
  }
  if (!parentPid || parentPid <= 1 || parentPid === process.pid) {
    return undefined;
  }
  const argv =
    readGatewayLockProcessCmdline(parentPid, process.platform, 1000, undefined, context.env) ?? [];
  const { position } = resolveRuntimeScriptPosition(argv);
  if (typeof position !== "number") {
    return undefined;
  }
  const entry = argv[position];
  const command = argv.slice(position + 1);
  if (command[0]?.startsWith("--launcher-exited-ago=")) {
    command.shift();
  }
  if (!entry || !isForegroundGatewayRunArgv(["node", entry, ...command])) {
    return undefined;
  }
  const cwd = path.isAbsolute(entry)
    ? undefined
    : readProcessWorkingDirectories([parentPid]).get(parentPid);
  const script = path.isAbsolute(entry) ? entry : cwd && path.resolve(cwd, entry);
  if (!script) {
    return undefined;
  }
  const env = context.env ?? process.env;
  const launcher = path.join(resolveGitReleasePrefix(env), GIT_RELEASE_LAUNCHER);
  const forwardingEntry =
    path.basename(script) === "entry.js" && path.basename(path.dirname(script)) === "dist"
      ? path.join(path.dirname(script), "index.js")
      : script;
  const runsLauncher =
    script === launcher ||
    resolveGitReleaseEntrypointForForwardingTree(forwardingEntry) ===
      resolveGitReleaseEntrypointForLauncher(launcher);
  if (!runsLauncher) {
    return undefined;
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? parentPid : undefined;
}

export function findVerifiedGatewayListenerPidsOnPortSync(
  port: number,
  context: { env?: NodeJS.ProcessEnv } = {},
): number[] {
  return gatewayListenerPidsOnPort(port).filter(
    (pid) => inspectGatewayProcess(pid, { ...context, port }).kind === "openclaw",
  );
}

function gatewayListenerPidsOnPort(port: number): number[] {
  const rawPids =
    process.platform === "win32"
      ? readWindowsListeningPidsOnPortSync(port)
      : findUnixGatewayPidsOnPortSync(port);

  return uniqueValues(rawPids).filter(
    (pid): pid is number => Number.isFinite(pid) && pid > 0 && pid !== process.pid,
  );
}

export function formatGatewayPidList(pids: number[]): string {
  return pids.join(", ");
}
