import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord, isStringArray } from "@openclaw/normalization-core/record-coerce";
import { readProcessAncestry } from "@openclaw/proc-safe/identity";
import {
  getFileLockProcessStartTime,
  isPidDefinitelyDead,
  MAX_ANCESTOR_WALK_DEPTH,
} from "../shared/pid-alive.js";
import type { HandoffProcessIdentity } from "./update-managed-service-handoff-schema.js";
import { readWindowsProcessArgsSync } from "./windows-port-pids.js";

const WINDOWS_ARGV_IDENTITY_PREFIX = "win32-argv-sha256:";
const WINDOWS_ARGV_IDENTITY_PATTERN = /^win32-argv-sha256:[a-f0-9]{64}$/;

function windowsArgvIdentity(argv: readonly string[]): string | null {
  if (!argv[0]) {
    return null;
  }
  const normalized = [path.win32.normalize(argv[0]).toLowerCase(), ...argv.slice(1)];
  return WINDOWS_ARGV_IDENTITY_PREFIX + sha256Hex(JSON.stringify(normalized));
}

/** Process facts shared by lease admission, live ownership, and cleanup. */
export function createManagedHandoffProcessIdentityReader(options: {
  env: NodeJS.ProcessEnv;
  onWarning?: (pid: number, message: string) => void;
  readBirth?: (pid: number, env: NodeJS.ProcessEnv) => number | "dead" | null;
}) {
  const warnedIdentityPids = new Set<number>();
  let selfIdentity: HandoffProcessIdentity | undefined;
  let parentStartIdentity: string | undefined;
  let selfLauncherIdentity: string | null | undefined;
  function warn(pid: number, continuation: string) {
    if (warnedIdentityPids.has(pid)) {
      return;
    }
    warnedIdentityPids.add(pid);
    try {
      options.onWarning?.(
        pid,
        `Native Windows creation-time queries returned no identity for PID ${pid}; ${continuation}.`,
      );
    } catch {
      // Diagnostic persistence cannot interrupt an attributed update process.
    }
  }
  // Lease reclamation needs ESRCH evidence; other probe errors cannot prove absence.
  const isPidAlive = (pid: number) => !isPidDefinitelyDead(pid);

  function observeBirth(pid: number) {
    return (options.readBirth ?? getFileLockProcessStartTime)(pid, {
      ...options.env,
      LC_ALL: "C",
      TZ: "UTC",
    });
  }

  function resolveStartIdentity(
    pid: number,
    start: ReturnType<typeof observeBirth>,
  ): string | null {
    if (start === "dead") {
      return null;
    }
    return start === null
      ? pid === process.pid
        ? (parentStartIdentity ?? null)
        : null
      : String(start);
  }

  function readProcessStartIdentity(pid: number): string | null {
    return resolveStartIdentity(pid, observeBirth(pid));
  }

  function validateDarwinAncestorProcesses(
    requiredHelperPid: number,
    validate: (
      ancestors: ReadonlySet<number>,
      isProcessIdentityCurrent: (identity: HandoffProcessIdentity) => boolean,
    ) => boolean,
  ): boolean {
    const immediateParent = process.ppid;
    let ancestry: ReturnType<typeof readProcessAncestry>;
    try {
      ancestry = readProcessAncestry(process.pid, {
        maxDepth: MAX_ANCESTOR_WALK_DEPTH + 2,
        throughPid: requiredHelperPid,
      });
    } catch {
      return false;
    }
    if (
      !ancestry?.complete ||
      (ancestry.stoppedBy !== "through-pid" &&
        !ancestry.chain.some(({ pid }) => pid === requiredHelperPid)) ||
      process.ppid !== immediateParent
    ) {
      return false;
    }
    // One synchronous snapshot supplies both ancestry and the released seconds-based identity.
    const observed = new Map(ancestry.chain.map((identity) => [identity.pid, identity]));
    return validate(new Set(observed.keys()), (value) => {
      const facts = observed.get(value.pid);
      return (
        isPidAlive(value.pid) &&
        facts != null &&
        !facts.exited &&
        String(Math.floor(facts.startTimeMicros / 1_000_000)) === value.startIdentity
      );
    });
  }

  function readWindowsArgvIdentity(pid: number): string | null {
    if (pid !== process.pid) {
      const argv = readWindowsProcessArgsSync(pid, undefined, options.env);
      return argv ? windowsArgvIdentity(argv) : null;
    }
    if (selfLauncherIdentity === undefined) {
      // Node retains startup argv even after the CLI removes root profile options.
      const report = process.report.getReport();
      const argv = isRecord(report) && isRecord(report.header) ? report.header.commandLine : null;
      selfLauncherIdentity = isStringArray(argv) ? windowsArgvIdentity(argv) : null;
    }
    return selfLauncherIdentity;
  }
  function inspectProcessIdentity(
    value: HandoffProcessIdentity,
    ownedCustody = false,
  ): "live" | "dead" | "unknown" | "mismatch" {
    if (!isPidAlive(value.pid)) {
      return "dead";
    }
    const argvIdentity =
      process.platform === "win32" && WINDOWS_ARGV_IDENTITY_PATTERN.test(value.startIdentity);
    const birth = argvIdentity ? null : observeBirth(value.pid);
    if (birth === "dead") {
      return "dead";
    }
    const start = argvIdentity
      ? readWindowsArgvIdentity(value.pid)
      : resolveStartIdentity(value.pid, birth);
    if (start === null) {
      return argvIdentity && ownedCustody ? "live" : "unknown";
    }
    return start === value.startIdentity ? "live" : "mismatch";
  }
  function processState(value: HandoffProcessIdentity): "live" | "dead" | "unknown" {
    const state = inspectProcessIdentity(value);
    // Launcher disagreement revokes attribution; it cannot prove process death.
    if (state === "mismatch") {
      return process.platform === "win32" && WINDOWS_ARGV_IDENTITY_PATTERN.test(value.startIdentity)
        ? "unknown"
        : "dead";
    }
    return state;
  }
  function isProcessIdentityCurrent(value: HandoffProcessIdentity, ownedCustody = false): boolean {
    return inspectProcessIdentity(value, ownedCustody) === "live";
  }
  function acceptSelfIdentity(value: HandoffProcessIdentity, parentBound = false): boolean {
    if (value.pid !== process.pid) {
      return false;
    }
    const state = inspectProcessIdentity(value);
    if (state === "live") {
      selfIdentity ??= { ...value };
      return true;
    }
    if (
      state !== "unknown" ||
      !parentBound ||
      process.platform !== "win32" ||
      WINDOWS_ARGV_IDENTITY_PATTERN.test(value.startIdentity)
    ) {
      return false;
    }
    // The caller verified the live parent and its current receiver admission.
    // A process cannot outlive its own start identity; foreign probes stay fresh.
    parentStartIdentity = value.startIdentity;
    selfIdentity ??= { ...value };
    warn(value.pid, "continuing with the creation identity established by the live parent");
    return true;
  }
  function processIdentity(pid = process.pid, argv?: readonly string[]): HandoffProcessIdentity {
    if (pid === process.pid && selfIdentity) {
      // A running process cannot reuse its own PID or change its birth identity.
      return { ...selfIdentity };
    }
    const startIdentity = readProcessStartIdentity(pid);
    if (startIdentity !== null) {
      if (pid === process.pid) {
        selfIdentity = { pid, startIdentity };
      }
      return { pid, startIdentity };
    }
    const attribution =
      process.platform === "win32"
        ? argv
          ? windowsArgvIdentity(argv)
          : readWindowsArgvIdentity(pid)
        : null;
    if (attribution) {
      warn(pid, "continuing with PID and launcher attribution");
      if (pid === process.pid) {
        selfIdentity = { pid, startIdentity: attribution, startIdentitySource: "argv-sha256" };
      }
      return { pid, startIdentity: attribution, startIdentitySource: "argv-sha256" };
    }
    throw new Error("managed handoff process start identity is unavailable");
  }
  return {
    isPidAlive,
    readProcessStartIdentity,
    processIdentity,
    processState,
    inspectProcessIdentity,
    isProcessIdentityCurrent,
    validateDarwinAncestorProcesses,
    acceptSelfIdentity,
  };
}
