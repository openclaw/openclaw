import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import { resolveGatewayLockDir } from "../config/paths.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  getOpenClawDatabaseMaintenanceScope,
  type OpenClawDatabaseMaintenanceScope,
  type OpenClawStateDatabaseReadAdmission,
} from "../state/openclaw-state-db-async-lifecycle.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { resolveOpenClawStateDirForDatabasePath } from "../state/openclaw-state-db.paths.js";
import type { acquireFileLockSync } from "./file-lock-manager.js";
import { describeGatewayLockHolder, type LockPayload } from "./gateway-lock-payload.js";
import {
  createColdAdmissionBudget,
  type ColdAdmissionOptions,
} from "./gateway-state-owner-cold-admission.js";
import {
  resolveStateOwnerIdentity,
  resolveStateOwnerIdentityAsync,
  removeCreatedProjectionDirectories,
} from "./gateway-state-owner-directory.js";
import { createGatewayStateProcessOwnerRetiredError } from "./gateway-state-owner-errors.js";
import { startGatewayStateOwnerHeartbeat } from "./gateway-state-owner-heartbeat.js";
import {
  hasPhysicalOwnership,
  loseOwner,
  observeOwnerLoss,
  owners,
  readOwnerPaths,
  verifyOwnerLock,
  type GatewayStateProjection,
  type ProcessOwner,
  type StateOwnerFile,
} from "./gateway-state-owner-lifecycle.js";
import {
  acquireGatewayStateOwnerFile,
  assertPersistedStateDatabaseAccessAllowed,
  defaultPayload,
  GatewayStateOwnerContentionError,
  StateDatabaseAdmissionPendingError,
  StateDatabaseMaintenanceScopeError,
} from "./gateway-state-owner-record.js";
import {
  resolveIdentityPathViaExistingAncestor,
  resolveIdentityPathViaExistingAncestorSync,
} from "./path-existence.js";
import { normalizeWindowsPathForComparison } from "./path-guards.js";
import { runWithSqliteCleanup } from "./sqlite-lifecycle-errors.js";

export type { GatewayStateProjection } from "./gateway-state-owner-lifecycle.js";
export { GatewayStateOwnerContentionError } from "./gateway-state-owner-record.js";

export type StateDatabaseSchemaLease = {
  readonly path: string;
  assertCurrent(this: void): void;
  assertDatabaseAccess(this: void, databasePath: string): void;
  run<T>(this: void, operation: () => T): T;
  release(this: void): void;
};

type StateOwnerIdentity = ReturnType<typeof resolveStateOwnerIdentity>;

const schemaOwners = resolveGlobalSingleton(
  Symbol.for("openclaw.stateDatabaseSchemaOwners"),
  () =>
    new AsyncLocalStorage<
      ReadonlyMap<string, { lease: StateDatabaseSchemaLease; active: boolean }>
    >(),
);

export function getStateDatabaseSchemaLease(
  databasePath: string,
): StateDatabaseSchemaLease | undefined {
  const entry = schemaOwners.getStore()?.get(resolveStateOwnerIdentity(databasePath).key);
  if (entry && !entry.active) {
    throw new Error("State schema maintenance scope is no longer current");
  }
  entry?.lease.assertCurrent();
  return entry?.lease;
}

export function withStateDatabaseColdAdmission<T>(
  params: ColdAdmissionOptions,
  open: (remainingBusyTimeoutMs: () => number) => T,
): T {
  const { remainingBusyTimeoutMs, retryDelay } = createColdAdmissionBudget(params);
  const waiting = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  for (;;) {
    try {
      assertStateDatabaseAccessAllowed(params.databasePath);
      return open(remainingBusyTimeoutMs);
    } catch (error) {
      Atomics.wait(waiting, 0, 0, retryDelay(error));
    }
  }
}

export function resolveGatewayStateOwnerPath(databasePath: string): string {
  return resolveStateOwnerIdentity(databasePath).ownerPath;
}

function leaseForFile(
  pathname: string,
  lock: ReturnType<typeof acquireFileLockSync>,
  owner: ProcessOwner,
  projection?: StateOwnerFile,
): StateDatabaseSchemaLease {
  let released = false;
  const holdsPhysicalLease = () =>
    verifyOwnerLock(owner, lock) && (!projection || projection.verifyStillHeld());
  function run<T>(operation: () => T): T;
  function run(operation: () => unknown): unknown {
    lease.assertCurrent();
    readOwnerPaths.clear();
    const inherited = new Map(schemaOwners.getStore());
    const entry = { lease, active: true };
    inherited.set(owner.key, entry);
    const leave = () => {
      entry.active = false;
      readOwnerPaths.clear();
    };
    try {
      const result = schemaOwners.run(inherited, operation);
      if (isPromiseLike(result)) {
        return Promise.resolve(result).finally(leave);
      }
      leave();
      return result;
    } catch (error) {
      leave();
      throw error;
    }
  }
  const lease: StateDatabaseSchemaLease = {
    path: pathname,
    assertCurrent() {
      if (released || !holdsPhysicalLease()) {
        throw new Error("OpenClaw state ownership is no longer current");
      }
    },
    assertDatabaseAccess(databasePath) {
      if (
        released ||
        owners.get(owner.key) !== owner ||
        resolveStateOwnerIdentity(databasePath).key !== owner.key ||
        !holdsPhysicalLease()
      ) {
        throw new Error("OpenClaw state maintenance does not own this database");
      }
    },
    run,
    release() {
      readOwnerPaths.clear();
      if (!released) {
        projection?.release();
        lock.release();
        released = true;
        owner.locks.delete(lock);
        if (projection) {
          owner.locks.delete(projection);
        }
        if (owner.locks.size === 0 && owners.get(owner.key) === owner) {
          void owner.heartbeat?.stop();
          owner.accepting = false;
          owners.delete(owner.key);
          owner.onReleased?.();
        }
      }
      if (owner.locks.size === 0) {
        removeCreatedProjectionDirectories(owner.projectionDirectories);
      }
    },
  };
  return lease;
}

export function acquireGatewayStateOwner(params: {
  databasePath: string;
  payload?: LockPayload;
  projectionPath?: string;
  getProjection?: () => GatewayStateProjection | undefined;
  custody?: AbortSignal;
  onReleased?: () => void;
}): StateDatabaseSchemaLease {
  const identity = resolveStateOwnerIdentity(params.databasePath);
  const pathname = identity.ownerPath;
  const held = owners.get(identity.key);
  if (held) {
    throw new GatewayStateOwnerContentionError(
      params.databasePath,
      undefined,
      describeGatewayLockHolder(held.payload, pathname, "live"),
      {
        pid: held.payload.pid,
        role: held.payload.role,
        stateOwnerKind: held.payload.stateOwnerKind,
      },
    );
  }
  const payload = params.payload
    ? {
        ...(params.payload.role === "sqlite-maintenance"
          ? defaultPayload(params.databasePath)
          : {}),
        ...params.payload,
        ownerId: params.payload.ownerId ?? randomUUID(),
      }
    : defaultPayload(params.databasePath);
  const owner: ProcessOwner = {
    key: identity.key,
    path: pathname,
    kind: "process",
    payload,
    projectionPath: params.projectionPath,
    getProjection: params.getProjection,
    locks: new Set(),
    projectionDirectories: [],
    lost: new AbortController(),
    accepting: true,
    onReleased: params.onReleased,
  };
  const lock = acquireGatewayStateOwnerFile(params.databasePath, pathname, payload);
  owner.locks.add(lock);
  readOwnerPaths.clear();
  owners.set(owner.key, owner);
  const lease = leaseForFile(pathname, lock, owner);
  try {
    owner.heartbeat = startGatewayStateOwnerHeartbeat(owner.locks, (error, lockPath) =>
      observeOwnerLoss(owner, error, lockPath),
    );
    const custody = params.custody;
    const onCustodyLost = () => {
      const reason: unknown = custody?.reason;
      loseOwner(owner, reason instanceof Error ? reason : new Error("State custody was lost"));
    };
    custody?.addEventListener("abort", onCustodyLost, { once: true });
    lease.assertCurrent();
  } catch (error) {
    return runWithSqliteCleanup(lease, "state process ownership verification", () => {
      throw error;
    });
  }
  return {
    path: pathname,
    assertCurrent() {
      owner.lost.signal.throwIfAborted();
      if (!owner.accepting || owners.get(owner.key) !== owner) {
        throw createGatewayStateProcessOwnerRetiredError();
      }
      lease.assertCurrent();
    },
    assertDatabaseAccess: lease.assertDatabaseAccess,
    run: lease.run,
    release() {
      owner.accepting = false;
      lease.release();
    },
  };
}

export function acquireStateDatabaseSchemaLease(
  databasePath: string,
  options: { busyTimeoutMs?: number } = {},
): StateDatabaseSchemaLease {
  readOwnerPaths.clear();
  const identity = resolveStateOwnerIdentity(databasePath);
  let owner = owners.get(identity.key);
  const pathname = owner?.path ?? identity.ownerPath;
  if (owner && (!owner.accepting || !hasPhysicalOwnership(owner))) {
    throw new GatewayStateOwnerContentionError(databasePath, owner.lost.signal.reason);
  }
  if (owner) {
    assertStateDatabaseAccessAllowed(databasePath);
  }
  const payload = owner?.payload ?? {
    ...defaultPayload(databasePath),
    stateOwnerKind: "schema" as const,
  };
  let lock: ReturnType<typeof acquireFileLockSync>;
  const projectionDirectories: ProcessOwner["projectionDirectories"] = [];
  try {
    lock = acquireGatewayStateOwnerFile(
      databasePath,
      pathname,
      payload,
      owner
        ? 0
        : (options.busyTimeoutMs ??
            resolveTimeoutMs("database.sqlite.busy", OPENCLAW_SQLITE_BUSY_TIMEOUT_MS)),
      projectionDirectories,
    );
  } catch (error) {
    if (error instanceof GatewayStateOwnerContentionError) {
      try {
        assertStateDatabaseAccessAllowed(databasePath);
      } catch (currentOwnerError) {
        if (currentOwnerError instanceof StateDatabaseAdmissionPendingError) {
          throw currentOwnerError;
        }
      }
    }
    throw error;
  }
  const projectionPath =
    owner?.projectionPath ??
    path.join(
      resolveGatewayLockDir(
        resolveOpenClawStateDirForDatabasePath(
          resolveIdentityPathViaExistingAncestorSync(databasePath),
        ),
      ),
      "gateway.state.lock",
    );
  let projection: StateOwnerFile;
  try {
    projection =
      owner?.getProjection?.()?.retain() ??
      acquireGatewayStateOwnerFile(
        databasePath,
        projectionPath,
        {
          ...payload,
          role: payload.role === "gateway" ? "gateway" : "agent-embedded",
        },
        0,
        projectionDirectories,
      );
  } catch (error) {
    return runWithSqliteCleanup(
      {
        release() {
          lock.release();
          removeCreatedProjectionDirectories(projectionDirectories);
        },
      },
      "state schema projection admission",
      () => {
        throw error;
      },
    );
  }
  if (owner) {
    owner.locks.add(lock);
    owner.locks.add(projection);
    owner.projectionDirectories.push(...projectionDirectories);
  } else {
    owner = {
      key: identity.key,
      path: pathname,
      kind: "schema",
      payload,
      projectionPath,
      locks: new Set([lock, projection]),
      projectionDirectories,
      lost: new AbortController(),
      accepting: true,
    };
    owners.set(owner.key, owner);
  }
  const lease = leaseForFile(pathname, lock, owner, projection);
  try {
    const heartbeat = (owner.heartbeat ??= startGatewayStateOwnerHeartbeat(
      owner.locks,
      (error, lockPath) => observeOwnerLoss(owner, error, lockPath),
    ));
    lease.assertCurrent();
    heartbeat.register(projection);
    return lease;
  } catch (error) {
    return runWithSqliteCleanup(lease, "state schema ownership verification", () => {
      throw error;
    });
  }
}

export function tryBorrowGatewayStateOwner(
  databasePath: string,
): StateDatabaseSchemaLease | undefined {
  const owner = owners.get(resolveStateOwnerIdentity(databasePath).key);
  if (!owner || owner.kind !== "process") {
    return undefined;
  }
  if (!owner.accepting || !hasPhysicalOwnership(owner)) {
    throw new GatewayStateOwnerContentionError(databasePath, owner.lost.signal.reason);
  }
  assertStateDatabaseAccessAllowed(databasePath);
  return acquireStateDatabaseSchemaLease(databasePath);
}

export function hasActiveGatewayStateOwner(databasePath: string): boolean {
  const owner = owners.get(resolveStateOwnerIdentity(databasePath).key);
  return (
    owner?.kind === "process" &&
    owner.accepting &&
    (owner.payload.role ?? "gateway") === "gateway" &&
    hasPhysicalOwnership(owner)
  );
}

function readRegisteredOwnerId(owner: ProcessOwner): string | undefined {
  return owner.accepting && owners.get(owner.key) === owner && !owner.lost.signal.aborted
    ? owner.payload.ownerId
    : undefined;
}

export function captureGatewayStateOwner(databasePath: string) {
  const identity = resolveStateOwnerIdentity(databasePath);
  const { key } = identity;
  const owner = owners.get(key);
  if (!owner || owner.kind !== "process") {
    return undefined;
  }
  const assertCurrent = (selectedPath = databasePath) => {
    owner.lost.signal.throwIfAborted();
    const canonicalPath = resolveIdentityPathViaExistingAncestorSync(selectedPath);
    const currentKey =
      process.platform === "win32"
        ? normalizeWindowsPathForComparison(canonicalPath)
        : canonicalPath;
    if (owners.get(key) !== owner || !owner.accepting || currentKey !== key) {
      throw new GatewayStateOwnerContentionError(databasePath);
    }
    assertStateDatabaseAccessAtOwnerPath(databasePath, identity, undefined);
  };
  assertCurrent();
  return {
    ownerId: owner.payload.ownerId,
    currentOwnerId: () => readRegisteredOwnerId(owner),
    role: owner.payload.role ?? "gateway",
    assertCurrent,
    prepareAccess: createStateDatabaseAccess(identity, owner).prepareAccess,
    signal: owner.lost.signal,
  };
}

type StateOwnerAdmission = Pick<
  OpenClawStateDatabaseReadAdmission,
  "databasePath" | "identity" | "assertCurrent"
>;

export type PreparedStateDatabaseReadAccess = {
  assertReadAllowed(captured?: Parameters<typeof assertStateDatabaseAccessAllowed>[1]): void;
};

export function captureGatewayStateOwnerAsync(admission: StateOwnerAdmission) {
  return captureAdmittedGatewayStateOwner(admission, true);
}

export function prepareStateDatabaseReadAccess(admission: StateOwnerAdmission) {
  return captureAdmittedGatewayStateOwner(admission, false);
}

async function captureAdmittedGatewayStateOwner(admission: StateOwnerAdmission, fresh: boolean) {
  admission.assertCurrent();
  const canonicalPath = admission.identity.canonicalPath;
  const key =
    process.platform === "win32" ? normalizeWindowsPathForComparison(canonicalPath) : canonicalPath;
  const owner = owners.get(key);
  if (!owner || owner.kind !== "process") {
    return undefined;
  }
  const identity = { canonicalPath, key, ownerPath: owner.path };
  const assertRegistered = () => {
    admission.assertCurrent();
    owner.lost.signal.throwIfAborted();
    if (owners.get(key) !== owner) {
      throw createGatewayStateProcessOwnerRetiredError();
    }
  };
  const assertCurrent = () => {
    assertRegistered();
    if (!owner.accepting) {
      throw createGatewayStateProcessOwnerRetiredError();
    }
    assertStateDatabaseAccessAtOwnerPath(canonicalPath, identity, undefined);
  };
  const access = createStateDatabaseAccess(identity, owner);
  const assertReadAllowed = (captured?: Parameters<typeof assertStateDatabaseAccessAllowed>[1]) => {
    assertRegistered();
    access.assertReadAllowed(captured);
  };
  const pathname = path.resolve(admission.databasePath);
  const assertCapture = fresh ? assertCurrent : assertRegistered;
  assertCapture();
  if (fresh || readOwnerPaths.get(pathname) !== owner) {
    const observed = await resolveIdentityPathViaExistingAncestor(pathname);
    assertCapture();
    const observedKey =
      process.platform === "win32" ? normalizeWindowsPathForComparison(observed) : observed;
    if (observedKey !== key) {
      throw new GatewayStateOwnerContentionError(admission.databasePath);
    }
  }
  if (!fresh) {
    assertReadAllowed();
    if (readOwnerPaths.get(path.resolve(canonicalPath)) === owner) {
      readOwnerPaths.set(pathname, owner);
    }
  }
  return {
    ownerId: owner.payload.ownerId,
    role: owner.payload.role ?? "gateway",
    signal: owner.lost.signal,
    currentOwnerId: () => readRegisteredOwnerId(owner),
    processNamespace: owner.payload.processNamespace,
    assertCurrent,
    assertReadAllowed,
    prepareAccess: access.prepareAccess,
  };
}

export function assertStateDatabaseReadAllowed(
  databasePath: string,
  captured?: Parameters<typeof assertStateDatabaseAccessAllowed>[1],
): void {
  assertStateDatabaseReadAtOwnerPath(databasePath, captured);
}

function assertStateDatabaseReadAtOwnerPath(
  databasePath: string,
  captured: Parameters<typeof assertStateDatabaseAccessAllowed>[1],
  prepared?: StateOwnerIdentity,
): void {
  if (owners.size === 0) {
    assertStateDatabaseAccessAtOwnerPath(
      databasePath,
      prepared ?? resolveStateOwnerIdentity(databasePath),
      captured,
    );
    return;
  }
  const key = path.resolve(databasePath);
  const cached = readOwnerPaths.get(key);
  if (cached?.accepting) {
    return;
  }
  const identity = prepared ?? resolveStateOwnerIdentity(databasePath);
  const owner = owners.get(identity.key);
  const role = owner?.payload.role ?? "gateway";
  if (
    !owner ||
    owner.kind !== "process" ||
    !owner.accepting ||
    (role !== "gateway" && role !== "agent-embedded")
  ) {
    assertStateDatabaseAccessAtOwnerPath(databasePath, identity, captured);
    return;
  }
  if (!hasPhysicalOwnership(owner)) {
    owner.lost.signal.throwIfAborted();
    throw new Error(
      `OpenClaw state ownership at ${databasePath} was lost: owner lock was removed or replaced; restart the Gateway.`,
    );
  }
  readOwnerPaths.set(key, owner);
}

export function assertStateDatabaseAccessAllowed(
  databasePath: string,
  captured?: {
    maintenanceScope?: OpenClawDatabaseMaintenanceScope;
    schemaLease?: Pick<StateDatabaseSchemaLease, "assertDatabaseAccess">;
  },
): void {
  assertStateDatabaseAccessAtOwnerPath(
    databasePath,
    resolveStateOwnerIdentity(databasePath),
    captured,
  );
}

export async function captureStateDatabaseAccess(databasePath: string) {
  return createStateDatabaseAccess(await resolveStateOwnerIdentityAsync(databasePath));
}
function createStateDatabaseAccess(identity: StateOwnerIdentity, capturedOwner?: ProcessOwner) {
  const { canonicalPath } = identity;
  const registered = owners.get(identity.key);
  return {
    canonicalPath,
    processOwner:
      registered?.kind === "process"
        ? {
            role: registered.payload.role ?? "gateway",
            signal: registered.lost.signal,
            assertCurrent() {
              registered.lost.signal.throwIfAborted();
              if (!registered.accepting || owners.get(identity.key) !== registered) {
                throw createGatewayStateProcessOwnerRetiredError();
              }
            },
          }
        : undefined,
    prepareAccess: async (scope?: Parameters<typeof assertStateDatabaseAccessAllowed>[1]) => {
      const owner = capturedOwner ?? owners.get(identity.key);
      const role = owner?.payload.role ?? "gateway";
      if (
        !owner ||
        owner.kind !== "process" ||
        !owner.accepting ||
        (role !== "gateway" && role !== "agent-embedded")
      ) {
        assertStateDatabaseAccessAtOwnerPath(canonicalPath, identity, scope);
        return (current = scope) => {
          if (owner && owners.get(identity.key) !== owner) {
            throw createGatewayStateProcessOwnerRetiredError();
          }
          assertStateDatabaseReadAtOwnerPath(canonicalPath, current, identity);
        };
      }
      const heartbeat = owner.heartbeat;
      const root = owner.locks.values().next().value;
      const projection = owner.getProjection?.();
      if (!heartbeat || !root) {
        throw createGatewayStateProcessOwnerRetiredError();
      }
      const assertCurrent = (current = scope) => {
        owner.lost.signal.throwIfAborted();
        heartbeat.assertActive();
        if (owners.get(identity.key) !== owner || owner.heartbeat !== heartbeat) {
          throw createGatewayStateProcessOwnerRetiredError();
        }
        if (!owner.accepting) {
          assertStateDatabaseAccessAtOwnerPath(canonicalPath, identity, current);
          return;
        }
        if (!owner.locks.has(root) || owner.getProjection?.() !== projection) {
          throw createGatewayStateProcessOwnerRetiredError();
        }
      };
      assertCurrent();
      const paths = [root.lockPath];
      if (projection) {
        paths.push(projection.lockPath);
      }
      const current = await heartbeat.verify(paths).catch((error: unknown) => {
        owner.lost.signal.throwIfAborted();
        throw error;
      });
      assertCurrent();
      if (!current) {
        const error = new Error(
          `${root.lockPath}: no longer current; lock removed/replaced; restart the Gateway.`,
        );
        loseOwner(owner, error);
        throw error;
      }
      readOwnerPaths.set(path.resolve(canonicalPath), owner);
      return assertCurrent;
    },
    assertReadAllowed(captured?: Parameters<typeof assertStateDatabaseAccessAllowed>[1]) {
      assertStateDatabaseReadAtOwnerPath(canonicalPath, captured, identity);
    },
  };
}

function assertStateDatabaseAccessAtOwnerPath(
  databasePath: string,
  identity: StateOwnerIdentity,
  captured: Parameters<typeof assertStateDatabaseAccessAllowed>[1],
): void {
  const assertMaintenance = () => {
    const schemaLease = captured ? captured.schemaLease : getStateDatabaseSchemaLease(databasePath);
    if (schemaLease) {
      schemaLease.assertDatabaseAccess(databasePath);
      return;
    }
    const scope = captured ? captured.maintenanceScope : getOpenClawDatabaseMaintenanceScope();
    if (!scope) {
      throw new StateDatabaseMaintenanceScopeError(databasePath);
    }
    scope.assertDatabaseAccess(databasePath);
  };
  const local = owners.get(identity.key);
  if (local) {
    if (!hasPhysicalOwnership(local)) {
      local.lost.signal.throwIfAborted();
      throw new Error(
        `OpenClaw state ownership at ${databasePath} was lost: owner lock was removed or replaced; restart the Gateway.`,
      );
    }
    const role = local.payload.role ?? "gateway";
    if (!local.accepting || (role !== "gateway" && role !== "agent-embedded")) {
      assertMaintenance();
    }
    return;
  }
  assertPersistedStateDatabaseAccessAllowed({
    databasePath,
    ownerPath: identity.ownerPath,
    assertMaintenance,
  });
}

export function tryAcquireGatewayStateOwner(databasePath: string): StateDatabaseSchemaLease | null {
  try {
    return acquireGatewayStateOwner({ databasePath });
  } catch (error) {
    if (error instanceof GatewayStateOwnerContentionError) {
      return null;
    }
    throw error;
  }
}
