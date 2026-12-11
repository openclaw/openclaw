import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isMainThread } from "node:worker_threads";
import { extractErrorCode } from "@openclaw/normalization-core/error-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getCliParentPid } from "../../cli-parent-lifetime.mjs";
import { isForegroundGatewayRunArgv } from "../../gateway-run-argv.mjs";
import {
  getFileLockProcessStartTime,
  getProcessStartTime,
  isPidAlive,
} from "../shared/pid-alive.js";
import { resolveOpenClawStateDirForDatabasePath } from "../state/openclaw-state-db.paths.js";
import { readProcessMachineIdentity } from "./current-machine-identity.js";
import { acquireFileLockSync } from "./file-lock-manager.js";
import {
  describeGatewayLockHolder,
  LockPayloadSchema,
  GatewayLockNamespaceError,
  parseGatewayLockPayload,
  readGatewayLockProcessNamespace,
  type LockPayload,
} from "./gateway-lock-payload.js";
import { classifyGatewayLockProcessNamespace } from "./gateway-lock-recovery-namespace.js";
import { classifyOpenClawArgv } from "./gateway-process-argv.js";
import {
  ensureOwnerDirectory,
  resolveStateOwnerIdentity,
  type StateOwnerDirectoryIdentity,
} from "./gateway-state-owner-directory.js";
import {
  GatewayStateOwnerContentionError,
  isStateDatabaseAdmissionRefusal,
  isTransientStateSchemaOwner,
  StateDatabaseAccessError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseOfflineMaintenanceError,
} from "./gateway-state-owner-errors.js";
import { hasSqliteWorkerSchemaMaintenance } from "./sqlite-worker-operation-scope.js";
import { inspectStaleLockOwner } from "./stale-lock-file.js";

const ownerInspections = new AsyncLocalStorage<{ deadOwner?: { path: string; raw: string } }>();

/** Retain only one exact dead owner, and only during this admission operation. */
export function withPersistedStateOwnerInspection<T>(operation: () => T): T {
  return ownerInspections.run({}, operation);
}

function comparableStateOwnerStaleReason(
  payload: Record<string, unknown>,
  namespace: "same" | "dead" | "unknown",
): "owner-process-exited" | "owner-starttime-changed" | undefined {
  return namespace === "dead"
    ? "owner-process-exited"
    : namespace === "same"
      ? inspectStaleLockOwner({ payload: { pid: payload.pid, starttime: payload.startTime } })
          ?.reason
      : undefined;
}

/** Reclamation uses native identity for local owners and heartbeat expiry across namespaces. */
export function isGatewayStateOwnerDefinitelyStale(value: unknown, lockPath?: string): boolean {
  const payload = isRecord(value) ? value : null;
  if (!payload) {
    // Exclusive creation precedes publication; an incomplete record still owns its lock.
    return false;
  }
  const namespace = classifyGatewayLockProcessNamespace(payload, lockPath);
  if (namespace === "unknown") {
    throw new GatewayLockNamespaceError(payload, lockPath);
  }
  return comparableStateOwnerStaleReason(payload, namespace) !== undefined;
}

export {
  GatewayStateOwnerContentionError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
  StateDatabaseOfflineMaintenanceError,
} from "./gateway-state-owner-errors.js";

export const isStateDatabaseMaintenanceContention = (error: unknown): boolean =>
  error instanceof AggregateError
    ? error.errors.length > 0 && error.errors.every(isStateDatabaseMaintenanceContention)
    : isStateDatabaseAdmissionRefusal(error);

/** Persisted ownership can identify a holder but cannot lend this process maintenance authority. */
export function assertPersistedStateDatabaseAccessAllowed(params: {
  databasePath: string;
  ownerPath: string;
  assertMaintenance: () => void;
}): void {
  const { databasePath, ownerPath, assertMaintenance } = params;
  const unavailable = `OpenClaw state ownership at ${databasePath} could not be verified from ${ownerPath}; restart the Gateway.`;
  let raw: string;
  try {
    raw = fs.readFileSync(ownerPath, "utf8");
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return;
    }
    throw new StateDatabaseAccessError(unavailable, { cause: error });
  }
  const inspection = ownerInspections.getStore();
  if (inspection?.deadOwner?.path === ownerPath && inspection.deadOwner.raw === raw) {
    return;
  }
  const owner = parseGatewayLockPayload(raw);
  if (!owner) {
    // Native exclusive creation precedes the payload write; cold admission may wait for publication.
    throw new StateDatabaseAdmissionPendingError(databasePath, unavailable);
  }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    throw new StateDatabaseAccessError(unavailable);
  }
  if (hasSqliteWorkerSchemaMaintenance(databasePath)) {
    return;
  }
  // Ordinary SQLite access does not reclaim the owner or borrow schema custody.
  // Unknown namespaces retain maintenance contention without probing a local PID.
  const namespace = classifyGatewayLockProcessNamespace(owner, ownerPath);
  const staleReason = comparableStateOwnerStaleReason(owner, namespace);
  if (staleReason) {
    if (inspection && staleReason === "owner-process-exited") {
      inspection.deadOwner = { path: ownerPath, raw };
    }
    return;
  }
  // Workers share the process PID, but their schema authority still comes from
  // the host operation's retained lease and is never inferred from this record.
  if (namespace === "same" && owner.pid === process.pid && !isMainThread) {
    return;
  }
  if (namespace === "same" && !isPidAlive(owner.pid)) {
    // The owner can exit after the stale check. Cold admission must re-observe
    // proof of death, not treat this transient disagreement as a terminal failure.
    throw new StateDatabaseAdmissionPendingError(databasePath, unavailable);
  }
  const role = owner.role ?? "gateway";
  if (role === "gateway" || role === "agent-embedded") {
    return;
  }
  if (namespace === "same" && owner.pid === process.pid) {
    assertMaintenance();
    return;
  }
  const schema = isTransientStateSchemaOwner(owner);
  const Refusal = schema
    ? StateDatabaseAdmissionPendingError
    : StateDatabaseOfflineMaintenanceError;
  const activity = schema ? "has a schema lock held" : "is undergoing offline maintenance";
  throw new Refusal(
    databasePath,
    `OpenClaw state ${activity} by ${role} process ${owner.pid}, started ${owner.createdAt}; retry when it finishes. For update progress, run \`openclaw update status --json\`. Database: ${databasePath}. ${describeGatewayLockHolder(owner, ownerPath, namespace === "same" ? "live" : "unknown")}`,
    owner.pid,
    namespace === "same",
  );
}

export function defaultPayload(databasePath: string): LockPayload {
  const stateDir = resolveOpenClawStateDirForDatabasePath(databasePath);
  const startTime = getFileLockProcessStartTime(process.pid);
  const parentPid = getCliParentPid();
  const parentStartTime = parentPid === undefined ? null : getFileLockProcessStartTime(parentPid);
  return {
    pid: process.pid,
    ownerId: randomUUID(),
    createdAt: new Date().toISOString(),
    stateDir,
    configPath: path.join(stateDir, "openclaw.json"),
    role: "sqlite-maintenance",
    processNamespace: readGatewayLockProcessNamespace(),
    pidNsInitStartTicks: getProcessStartTime(1) ?? undefined,
    machineIdentity: process.platform === "darwin" ? readProcessMachineIdentity() : undefined,
    ...(parentPid === undefined ? {} : { parentPid }),
    ...(parentStartTime === null ? {} : { parentStartTime }),
    ...(startTime === null ? {} : { startTime }),
  };
}

export function gatewayStateRestorationPath(ownerPath: string): string {
  return `${ownerPath}.gateway-restoration`;
}

/** Keep queued CLI schema preparation behind the Gateway while Doctor restores its stop. */
export function reserveGatewayStateRestoration(
  databasePath: string,
  assertOwnerCurrent: () => void,
) {
  assertOwnerCurrent();
  const lockPath = gatewayStateRestorationPath(resolveStateOwnerIdentity(databasePath).ownerPath);
  const payload = defaultPayload(databasePath);
  // Reservations do not renew their mtime; only actual owner locks carry a heartbeat.
  const stale = ({ payload: previous }: { payload: unknown }) =>
    isGatewayStateOwnerDefinitelyStale(previous);
  const lock = acquireFileLockSync(lockPath, {
    lockPath,
    timeoutMs: 0,
    retry: { retries: 0 },
    staleMs: Infinity,
    staleRecovery: "remove-if-unchanged",
    payload: () => {
      assertOwnerCurrent();
      return payload;
    },
    shouldReclaim: stale,
    shouldRemoveStaleLock: stale,
  });
  let released = false;
  return {
    assertCurrent() {
      if (released || !lock.verifyStillHeld()) {
        throw new Error("Gateway restoration reservation is no longer current.");
      }
    },
    release() {
      lock.release();
      released = true;
    },
  };
}

function assertGatewayRestorationPriority(
  databasePath: string,
  restorationPath: string,
  payload: LockPayload,
): void {
  if (payload.role === "gateway") {
    return;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(restorationPath, "utf8");
  } catch (error) {
    if (extractErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  const reservation = parseGatewayLockPayload(raw);
  if (isGatewayStateOwnerDefinitelyStale(reservation) || reservation?.pid === payload.pid) {
    return;
  }
  // Gateway bootstrap may need schema admission before acquiring its process root.
  if (
    payload.pid === process.pid &&
    isForegroundGatewayRunArgv(process.argv) &&
    classifyOpenClawArgv(process.argv, { command: "gateway" }).kind === "openclaw"
  ) {
    return;
  }
  throw new StateDatabaseAdmissionPendingError(
    databasePath,
    `Gateway restoration has priority for OpenClaw state at ${databasePath}; retry when it finishes.`,
  );
}

export function acquireGatewayStateOwnerFile(
  databasePath: string,
  pathname: string,
  payload: LockPayload,
  busyTimeoutMs = 0,
  createdDirectories?: StateOwnerDirectoryIdentity[],
) {
  const deadline = performance.now() + busyTimeoutMs;
  const ownerPath = resolveStateOwnerIdentity(databasePath).ownerPath;
  const restorationPath = gatewayStateRestorationPath(ownerPath);
  assertGatewayRestorationPriority(databasePath, restorationPath, payload);
  ensureOwnerDirectory(path.dirname(pathname), createdDirectories);
  const observed: { holder: LockPayload | null } = { holder: null };
  const stale = ({ payload: value }: { payload: unknown }) => {
    observed.holder = LockPayloadSchema.safeParse(value).data ?? null;
    return isGatewayStateOwnerDefinitelyStale(observed.holder, pathname);
  };
  if (busyTimeoutMs > 0) {
    try {
      const previous = (observed.holder = parseGatewayLockPayload(
        fs.readFileSync(pathname, "utf8"),
      ));
      if (
        previous &&
        !isGatewayStateOwnerDefinitelyStale(previous, pathname) &&
        (previous.pid === process.pid ||
          ((previous.role ?? "gateway") === "gateway" && isPidAlive(previous.pid)))
      ) {
        // A serving Gateway cannot lend schema authority. An unregistered local
        // holder may need this host to service grants, so it cannot be waited on.
        throw new GatewayStateOwnerContentionError(databasePath);
      }
    } catch (error) {
      if (extractErrorCode(error) !== "ENOENT") {
        throw error;
      }
    }
  }
  for (let retriedMissingParent = false; ;) {
    try {
      return acquireFileLockSync(pathname, {
        lockPath: pathname,
        retry:
          busyTimeoutMs > 0
            ? { factor: 1.25, minTimeout: 10, maxTimeout: 25, randomize: false }
            : { retries: 0 },
        timeoutMs: Math.max(0, Math.ceil(deadline - performance.now())),
        staleMs: Infinity,
        staleRecovery: "remove-if-unchanged",
        reentrantOwner: payload.ownerId,
        payload: () => {
          // Sync waiters can predate Doctor's reservation. Recheck every physical attempt.
          assertGatewayRestorationPriority(databasePath, restorationPath, payload);
          return payload;
        },
        // Reclamation validates foreign payloads; held custody compares exact bytes and token.
        shouldReclaim: stale,
        shouldRemoveStaleLock: stale,
      });
    } catch (error) {
      const code = extractErrorCode(error);
      if (code === "ENOENT" && !retriedMissingParent) {
        // Final lease cleanup can remove the parent before exclusive creation.
        // Recreate it once without extending the original contention budget.
        retriedMissingParent = true;
        ensureOwnerDirectory(path.dirname(pathname), createdDirectories);
        continue;
      }
      if (code === "file_lock_timeout" || code === "file_lock_stale") {
        const { holder } = observed;
        const lockKind = pathname === ownerPath ? "primary" : "compatibility";
        const holderDetail = describeGatewayLockHolder(
          { ...holder, lockKind },
          pathname,
          holder && isPidAlive(holder.pid) ? "live" : "unknown",
        );
        throw new GatewayStateOwnerContentionError(
          databasePath,
          error,
          holderDetail,
          holder
            ? {
                pid: holder.pid,
                role: holder.role,
                stateOwnerKind: holder.stateOwnerKind,
                lockKind,
              }
            : undefined,
        );
      }
      throw error;
    }
  }
}
