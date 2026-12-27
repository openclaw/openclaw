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
  describeUnconfirmedHolderRecovery,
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

export function withPersistedStateOwnerInspection<T>(operation: () => T): T {
  return ownerInspections.run({}, operation);
}

function comparableStateOwnerStaleReason(
  payload: Record<string, unknown>,
  namespace: "same" | "dead" | "unknown",
  readStartTime?: (pid: number) => number | null,
): "owner-process-exited" | "owner-starttime-changed" | undefined {
  return namespace === "dead"
    ? "owner-process-exited"
    : namespace === "same"
      ? inspectStaleLockOwner({
          payload: { pid: payload.pid, starttime: payload.startTime },
          getProcessStartTime: readStartTime,
        })?.reason
      : undefined;
}

export function isGatewayStateOwnerDefinitelyStale(
  value: unknown,
  lockPath?: string,
  readStartTime?: (pid: number) => number | null,
): boolean {
  const payload = isRecord(value) ? value : null;
  if (!payload) {
    return false;
  }
  const namespace = classifyGatewayLockProcessNamespace(payload, lockPath);
  if (namespace === "unknown") {
    throw new GatewayLockNamespaceError(payload, lockPath);
  }
  return comparableStateOwnerStaleReason(payload, namespace, readStartTime) !== undefined;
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
    throw new StateDatabaseAdmissionPendingError(databasePath, unavailable);
  }
  if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) {
    throw new StateDatabaseAccessError(unavailable);
  }
  if (hasSqliteWorkerSchemaMaintenance(databasePath)) {
    return;
  }
  const namespace = classifyGatewayLockProcessNamespace(owner, ownerPath);
  const staleReason = comparableStateOwnerStaleReason(owner, namespace);
  if (staleReason) {
    if (inspection && staleReason === "owner-process-exited") {
      inspection.deadOwner = { path: ownerPath, raw };
    }
    return;
  }
  if (namespace === "same" && owner.pid === process.pid && !isMainThread) {
    return;
  }
  if (namespace === "same" && !isPidAlive(owner.pid)) {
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

export function reserveGatewayStateRestoration(
  databasePath: string,
  assertOwnerCurrent: () => void,
) {
  assertOwnerCurrent();
  const lockPath = gatewayStateRestorationPath(resolveStateOwnerIdentity(databasePath).ownerPath);
  const payload = defaultPayload(databasePath);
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
  env?: NodeJS.ProcessEnv,
) {
  const deadline = performance.now() + busyTimeoutMs;
  const restorationPath = gatewayStateRestorationPath(
    resolveStateOwnerIdentity(databasePath).ownerPath,
  );
  assertGatewayRestorationPriority(databasePath, restorationPath, payload);
  ensureOwnerDirectory(path.dirname(pathname), createdDirectories);
  const observed: { holder: LockPayload | null; verified: boolean } = {
    holder: null,
    verified: false,
  };
  const stale = ({ payload: value }: { payload: unknown }) => {
    const holder = (observed.holder = LockPayloadSchema.safeParse(value).data ?? null);
    observed.verified = holder?.pid === process.pid;
    return isGatewayStateOwnerDefinitelyStale(holder, pathname, (pid) => {
      const startTime = getFileLockProcessStartTime(pid);
      observed.verified ||= startTime !== null;
      return startTime;
    });
  };
  const refusal = (cause?: unknown) => {
    const { holder, verified } = observed;
    const unconfirmed = holder !== null && !verified;
    return new GatewayStateOwnerContentionError(
      databasePath,
      cause,
      describeGatewayLockHolder(
        holder ?? {},
        pathname,
        !holder ? "unknown" : unconfirmed ? "unconfirmed" : "live",
        env,
      ),
      holder
        ? {
            pid: holder.pid,
            role: holder.role,
            stateOwnerKind: holder.stateOwnerKind,
            ...(unconfirmed ? { recovery: describeUnconfirmedHolderRecovery(env) } : {}),
          }
        : undefined,
      unconfirmed ? "unconfirmed" : undefined,
    );
  };
  if (busyTimeoutMs > 0) {
    try {
      const previous = parseGatewayLockPayload(fs.readFileSync(pathname, "utf8"));
      if (
        previous &&
        !stale({ payload: previous }) &&
        (previous.pid === process.pid ||
          ((previous.role ?? "gateway") === "gateway" && isPidAlive(previous.pid)))
      ) {
        throw observed.verified ? new GatewayStateOwnerContentionError(databasePath) : refusal();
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
          assertGatewayRestorationPriority(databasePath, restorationPath, payload);
          return payload;
        },
        shouldReclaim: stale,
        shouldRemoveStaleLock: stale,
      });
    } catch (error) {
      const code = extractErrorCode(error);
      if (code === "ENOENT" && !retriedMissingParent) {
        retriedMissingParent = true;
        ensureOwnerDirectory(path.dirname(pathname), createdDirectories);
        continue;
      }
      if (code === "file_lock_timeout" || code === "file_lock_stale") {
        throw refusal(error);
      }
      throw error;
    }
  }
}
