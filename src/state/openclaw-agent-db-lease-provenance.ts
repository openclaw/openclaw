import { createHash } from "node:crypto";
import fs from "node:fs";
import { hostname } from "node:os";
import {
  createManagedHandoffBootIdentityReader,
  predatesCurrentBoot,
  readWindowsBootIdentityAsync,
} from "../infra/update-managed-service-handoff-boot.js";
import { getFileLockProcessStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";
import { VERSION } from "../version.js";

type LeaseBoot = { scope: string; identity: string };
let boot: LeaseBoot | null | undefined;
let windowsBootProbe: Promise<void> | undefined;

function bootFingerprint(identity: string, namespace: string): LeaseBoot {
  const hash = (value: string) => createHash("sha256").update(value).digest("hex");
  return { scope: hash(`${hostname()}\0${namespace}`), identity: hash(identity) };
}

function leaseBootIdentity(
  currentBoot: ReturnType<ReturnType<typeof createManagedHandoffBootIdentityReader>>,
): LeaseBoot {
  // A different PID namespace may still have a live owner of the same database.
  const namespace =
    currentBoot.platform === "linux" ? fs.readlinkSync("/proc/self/ns/pid") : currentBoot.platform;
  return bootFingerprint(currentBoot.identity, namespace);
}

/** Resolve the optional Windows proof outside listener publication and SQLite. */
export function prepareAgentDatabaseLeaseProvenance(): Promise<void> | undefined {
  if (process.platform !== "win32" || boot !== undefined) {
    return undefined;
  }
  windowsBootProbe ??= (async () => {
    try {
      const identity = await readWindowsBootIdentityAsync(process.env);
      boot = identity ? bootFingerprint(identity, "win32") : null;
    } catch {
      boot = null;
    }
  })();
  return windowsBootProbe;
}

export function mayShareAgentDatabaseFile(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  try {
    const first = fs.statSync(left, { bigint: true, throwIfNoEntry: false });
    const second = fs.statSync(right, { bigint: true, throwIfNoEntry: false });
    return !first || !second || (first.dev === second.dev && first.ino === second.ino);
  } catch {
    // An inaccessible or replaced lease path cannot prove exclusive ownership.
    return true;
  }
}

type AgentDatabaseLeaseStaleReason =
  | "owner-pid-dead"
  | "owner-start-time-changed"
  | "owner-prior-boot";

/** Observe boot identity at most once per scan, never retain it across repairs. */
export function createAgentDatabaseLeaseStaleReasonReader() {
  let currentBoot:
    | ReturnType<ReturnType<typeof createManagedHandoffBootIdentityReader>>
    | null
    | undefined;
  let observedBoot: LeaseBoot | null | undefined;
  const readCurrentBoot = () => {
    if (currentBoot === undefined) {
      try {
        currentBoot = createManagedHandoffBootIdentityReader(process.env)();
      } catch {
        currentBoot = null;
      }
    }
    return currentBoot;
  };
  return (row: {
    owner_pid: number;
    owner_start_time: number | null;
    opened_at: number;
    provenance?: string | null;
  }): AgentDatabaseLeaseStaleReason | undefined => {
    const recordedBoot = row.provenance?.match(
      /^process-v2:([a-f0-9]{64}):([a-f0-9]{64}):[a-f0-9]{64}$/,
    );
    if (recordedBoot) {
      if (observedBoot === undefined) {
        try {
          // Windows preparation must not fall back to PowerShell inside a write transaction.
          const identity = windowsBootProbe ? undefined : readCurrentBoot();
          observedBoot = windowsBootProbe
            ? (boot ?? null)
            : identity
              ? leaseBootIdentity(identity)
              : null;
        } catch {
          observedBoot = null;
        }
      }
      // Local PID observations cannot establish death in an unknown or foreign scope.
      if (!observedBoot || observedBoot.scope !== recordedBoot[1]) {
        return undefined;
      }
      if (observedBoot.identity !== recordedBoot[2]) {
        return "owner-prior-boot";
      }
    }
    if (isPidDefinitelyDead(row.owner_pid)) {
      return "owner-pid-dead";
    }
    if (row.owner_start_time === null) {
      if (recordedBoot || row.opened_at <= 0) {
        return undefined;
      }
      return predatesCurrentBoot(row.opened_at, readCurrentBoot() ?? undefined)
        ? "owner-prior-boot"
        : undefined;
    }
    const currentStartTime = getFileLockProcessStartTime(row.owner_pid);
    return currentStartTime !== null && row.owner_start_time !== currentStartTime
      ? "owner-start-time-changed"
      : undefined;
  };
}

export function readAgentDatabaseLeaseProvenance(pathname: string): string | null {
  try {
    if (boot === undefined && !windowsBootProbe) {
      // Boot identity lasts for this process; failed OS probes must not repeat on every open.
      boot = null;
      if (["linux", "darwin", "win32"].includes(process.platform)) {
        const currentBoot = createManagedHandoffBootIdentityReader(process.env)();
        boot = leaseBootIdentity(currentBoot);
      }
    }
    if (!boot) {
      return null;
    }
    const file = fs.statSync(pathname, { bigint: true });
    return file.isFile()
      ? `process-v2:${boot.scope}:${boot.identity}:${createHash("sha256")
          .update(`${boot.scope}\0${boot.identity}\0${VERSION}\0${file.dev}:${file.ino}`)
          .digest("hex")}`
      : null;
  } catch {
    return null;
  }
}
