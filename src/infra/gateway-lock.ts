// Coordinates gateway lock files, ports, and stale owner detection.
import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import {
  resolvePositiveTimerTimeoutMs,
  resolveTimerTimeoutMs,
  resolveTimestampMsToIsoString,
} from "@openclaw/normalization-core/number-coercion";
import { resolveConfigPath, resolveGatewayLockDir, resolveStateDir } from "../config/paths.js";
import { writeConsoleDiagnosticWarning } from "../logging/json-console-line.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { getProcessStartTime, isPidAlive, isPidDefinitelyDead } from "../shared/pid-alive.js";
import {
  createOpenClawDatabaseMaintenanceScope,
  getOpenClawDatabaseMaintenanceScope,
} from "../state/openclaw-state-db-async-lifecycle.js";
import { OPENCLAW_SQLITE_BUSY_TIMEOUT_MS } from "../state/openclaw-state-db-contract.js";
import { ensureOpenClawStatePermissions } from "../state/openclaw-state-db-permissions.js";
import { acquireWithWait } from "./acquire-with-wait.js";
import { sha256HexPrefixCore } from "./crypto-digest.js";
import { readProcessMachineIdentity } from "./current-machine-identity.js";
import {
  assertDatabasePortRecoveryAllowed,
  assertDatabasePortStartupAllowed,
  DatabasePortRecoveryError,
  type DatabasePortRecoveryIntent,
} from "./database-port-recovery.js";
import { hasErrnoCode } from "./errno.js";
import { acquireFileLockSync } from "./file-lock-manager.js";
import {
  describeGatewayLockHolder,
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  GatewayLockNamespaceError,
  type GatewayLockRole,
  type GatewayLockIdentity,
  type LockPayload,
  LockPayloadSchema,
  parseGatewayLockPayload,
  readGatewayLockProcessNamespace,
} from "./gateway-lock-payload.js";
import {
  readGatewayLockProcessCmdline,
  readGatewayLockProcessStartTime,
} from "./gateway-lock-process.js";
import { classifyGatewayLockProcessNamespace } from "./gateway-lock-recovery-namespace.js";
import { drainGatewayLockResources } from "./gateway-lock-release.js";
import {
  acquireGatewayOwnerLease,
  assertGatewayOwnerLeaseStopped,
  type GatewayOwnerLease,
} from "./gateway-owner-lease.js";
import type { GatewayOwnerSupervisor } from "./gateway-owner-lease.types.js";
import { createGatewayPostgresCustody } from "./gateway-postgres-custody.js";
import { classifyOpenClawArgv } from "./gateway-process-argv.js";
import { captureStalledGatewayStartup } from "./gateway-startup-owner.js";
import { createGatewayStateProjection } from "./gateway-state-owner-lifecycle.js";
import {
  acquireGatewayStateOwner,
  type GatewayStateProjection,
  GatewayStateOwnerContentionError,
  resolveGatewayStateOwnerPath,
  tryBorrowGatewayStateOwner,
} from "./gateway-state-owner.js";
import { resolveIdentityPathViaExistingAncestorSync } from "./path-existence.js";

export type GatewayLockHandle = {
  previousOwner?: GatewayOwnerLease["previousOwner"];
  lockPath: string;
  stateLockPath: string;
  stateDir: string;
  assertCurrent(this: void, assertPolicy?: () => void, access?: "read"): void;
  assertDatabaseAccess(this: void, databasePath: string): void;
  release: () => Promise<void>;
  run<T>(operation: () => T): T;
  markListening?: () => void;
  publishExternalRestartReceipt?: () => Promise<void>;
  /**
   * Takes PostgreSQL custody for an engine selection resolved after this lock, as cold CLI
   * owners do. Its loss retires this owner; release ends it.
   */
  acquireConfiguredPostgresOwner?: () => Promise<void>;
};

export type GatewayLockOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  lifecycleDeadlineMs?: number;
  pollIntervalMs?: number;
  allowInTests?: boolean;
  platform?: NodeJS.Platform;
  port?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockDir?: string;
  role?: GatewayLockRole;
  assertCurrent?: () => void;
  onWait?: (message: string) => void;
  /** Internal offline port recovery; validated only after acquiring fresh physical custody. */
  databasePortRecovery?: DatabasePortRecoveryIntent;
  /** Config-only repairs retain file custody without inspecting or admitting database work. */
  databaseAccess?: "none";
  /** Startup schema preparation may wait for brief CLI schema custody, not offline maintenance. */
  waitForTransientSchemaOwner?: boolean;
  listenerMode?: "foreground" | "supervised";
  supervisor?: GatewayOwnerSupervisor | null;
};

export const GATEWAY_LIFECYCLE_LOCK_TIMEOUT_MS = 5 * 60_000;
const log = createSubsystemLogger("gateway");

export { type GatewayLockIdentity, isSameGatewayLockIdentity } from "./gateway-lock-payload.js";

export class GatewayLockError extends Error {
  constructor(
    message: string,
    public override readonly cause?: unknown,
    public readonly databasePath?: string,
  ) {
    super(message);
    this.name = "GatewayLockError";
  }
}

export function isGatewayLifecycleContentionError(error: unknown): boolean {
  return (
    error instanceof GatewayLockError && error.cause instanceof GatewayStateOwnerContentionError
  );
}

type LockOwnerStatus = "alive" | "dead" | "unknown";

const CMDLINE_EXEC_TIMEOUT_MS = 1000;

function resolveGatewayOwnerStatusSync(
  pid: number,
  payload: LockPayload | null,
  platform: NodeJS.Platform,
  opts: {
    trustUnknownCmdlineOwner?: boolean;
    deadlineMs?: number;
    signal?: AbortSignal;
    lockPath?: string;
  } = {},
): LockOwnerStatus {
  const remainingTimeoutMs = () => {
    opts.signal?.throwIfAborted();
    const remaining =
      opts.deadlineMs === undefined ? CMDLINE_EXEC_TIMEOUT_MS : opts.deadlineMs - performance.now();
    if (remaining <= 0) {
      throw new GatewayLockError("Gateway lock inspection deadline expired");
    }
    return Math.max(1, Math.min(CMDLINE_EXEC_TIMEOUT_MS, Math.ceil(remaining)));
  };
  remainingTimeoutMs();
  const namespace = classifyGatewayLockProcessNamespace(payload, opts.lockPath);
  if (namespace !== "same") {
    return namespace;
  }
  const role = payload?.role ?? "gateway";
  if (!isPidAlive(pid)) {
    return isPidDefinitelyDead(pid) ? "dead" : "unknown";
  }

  // Process start identity catches PID recycling even when the replacement
  // process has the same argv shape.
  const payloadStartTime = payload?.startTime;
  if (Number.isFinite(payloadStartTime)) {
    const currentStartTime = readGatewayLockProcessStartTime(pid, platform, remainingTimeoutMs());
    remainingTimeoutMs();
    if (currentStartTime != null) {
      return currentStartTime === payloadStartTime ? "alive" : "dead";
    }
  }

  const embedded =
    role === "agent-embedded" || role === "sqlite-maintenance" || role === "skill-workshop-apply";
  const args = readGatewayLockProcessCmdline(pid, platform, remainingTimeoutMs(), opts.deadlineMs);
  remainingTimeoutMs();
  if (!args) {
    // An unavailable command observation cannot prove that the owner stopped.
    return embedded || platform === "linux" || opts.trustUnknownCmdlineOwner === false
      ? "unknown"
      : "alive";
  }
  // Embedded agents cover every state-writing command; maintenance roles require
  // an OpenClaw command. Gateway classification also recognizes retitled processes.
  const command =
    role === "agent-embedded" || role === "sqlite-maintenance"
      ? undefined
      : role === "skill-workshop-apply"
        ? "skills"
        : "gateway";
  const identity = classifyOpenClawArgv(args, command ? { command, pid } : { pid });
  remainingTimeoutMs();
  return identity.kind === "openclaw" ? "alive" : "unknown";
}

export async function resolveGatewayOwnerStatus(
  ...args: Parameters<typeof resolveGatewayOwnerStatusSync>
): Promise<LockOwnerStatus> {
  return resolveGatewayOwnerStatusSync(...args);
}

export async function readLockPayload(
  lockPath: string,
  requireInspection = false,
  signal?: AbortSignal,
): Promise<LockPayload | null> {
  try {
    const payload = parseGatewayLockPayload(
      await fs.readFile(lockPath, { encoding: "utf8", signal }),
    );
    if (requireInspection && !payload) {
      throw new GatewayLockError("Gateway lock payload could not be verified");
    }
    return payload;
  } catch (error) {
    signal?.throwIfAborted();
    if (requireInspection && !hasErrnoCode(error, "ENOENT")) {
      throw new GatewayLockError("Gateway lock inspection is unavailable", error);
    }
    return null;
  }
}

/** Read the same lock contract while a synchronous mutation admission is held. */
export function readLockPayloadSync(
  lockPath: string,
  requireInspection = false,
): LockPayload | null {
  try {
    const payload = parseGatewayLockPayload(fsSync.readFileSync(lockPath, "utf8"));
    if (requireInspection && !payload) {
      throw new GatewayLockError("Gateway lock payload could not be verified");
    }
    return payload;
  } catch (error) {
    if (requireInspection && !hasErrnoCode(error, "ENOENT")) {
      throw new GatewayLockError("Gateway lock inspection is unavailable", error);
    }
    return null;
  }
}

export function resolveGatewayLockPaths(env: NodeJS.ProcessEnv, suppliedLockDir?: string) {
  const resolvedStateDir = resolveStateDir(env);
  const stateDir = resolveIdentityPathViaExistingAncestorSync(resolvedStateDir);
  const lockDir = suppliedLockDir ?? resolveGatewayLockDir(stateDir);
  const configPath = resolveConfigPath(env, resolvedStateDir);
  const configHash = sha256HexPrefixCore(configPath, 8);
  return {
    configLockPath: path.join(lockDir, `gateway.${configHash}.lock`),
    configPath,
    stateDir,
    stateLockPath: path.join(lockDir, "gateway.state.lock"),
    ownerLockPath: resolveGatewayStateOwnerPath(path.join(stateDir, "state", "openclaw.sqlite")),
  };
}

type GatewayLockObservationOptions = Pick<
  GatewayLockOptions,
  "env" | "lockDir" | "platform" | "timeoutMs"
> & { requireInspection?: boolean; signal?: AbortSignal };

export type GatewayLockOwnerIdentity = Omit<GatewayLockIdentity, "port"> &
  Pick<LockPayload, "port" | "role">;
type GatewayStateOwnerObservationOptions = GatewayLockObservationOptions & {
  /** Include embedded custody and Gateways that have not opened their listener yet. */
  includeEmbedded?: boolean;
};

export async function readActiveGatewayLockPort(
  opts: GatewayLockObservationOptions = {},
): Promise<number | undefined> {
  return (await readActiveGatewayLockIdentity(opts))?.port;
}

export function readActiveGatewayLockIdentity(
  opts: GatewayLockObservationOptions & { includeEmbedded: true },
): Promise<GatewayLockOwnerIdentity | undefined>;
export function readActiveGatewayLockIdentity(
  opts?: GatewayLockObservationOptions & { includeEmbedded?: false },
): Promise<GatewayLockIdentity | undefined>;
export async function readActiveGatewayLockIdentity(
  opts: GatewayStateOwnerObservationOptions = {},
): Promise<GatewayLockOwnerIdentity | undefined> {
  const env = opts.env ?? process.env;
  const deadlineMs =
    opts.timeoutMs === undefined ? undefined : performance.now() + Math.max(0, opts.timeoutMs);
  const { configLockPath, stateLockPath, ownerLockPath } = resolveGatewayLockPaths(
    env,
    opts.lockDir,
  );
  const ownerIdentity = await readVerifiedGatewayLockIdentity(ownerLockPath, opts, deadlineMs);
  if (ownerIdentity) {
    return ownerIdentity;
  }
  const configIdentity = await readVerifiedGatewayLockIdentity(configLockPath, opts, deadlineMs);
  return configIdentity ?? (await readVerifiedGatewayLockIdentity(stateLockPath, opts, deadlineMs));
}

async function readVerifiedGatewayLockIdentity(
  lockPath: string,
  opts: GatewayStateOwnerObservationOptions,
  deadlineMs: number | undefined,
): Promise<GatewayLockOwnerIdentity | undefined> {
  const assertActive = () => {
    opts.signal?.throwIfAborted();
    if (deadlineMs !== undefined && performance.now() >= deadlineMs) {
      throw new GatewayLockError("Gateway lock inspection deadline expired");
    }
  };
  assertActive();
  const payload = await readLockPayload(lockPath, opts.requireInspection, opts.signal);
  assertActive();
  if (
    !payload ||
    (payload.role &&
      payload.role !== "gateway" &&
      !(opts.includeEmbedded && payload.role === "agent-embedded"))
  ) {
    return undefined;
  }
  if (
    opts.requireInspection &&
    classifyGatewayLockProcessNamespace(payload, lockPath) === "unknown"
  ) {
    const error = new GatewayLockNamespaceError(payload, lockPath);
    throw new GatewayLockError(error.message, error);
  }
  const ownerStatus = await resolveGatewayOwnerStatus(
    payload.pid,
    payload,
    opts.platform ?? process.platform,
    {
      trustUnknownCmdlineOwner: false,
      deadlineMs,
      signal: opts.signal,
      lockPath,
    },
  );
  assertActive();
  // Discovery may omit an unverifiable owner; mutation preflight must preserve unknown.
  if (
    opts.requireInspection &&
    ownerStatus !== "dead" &&
    (ownerStatus === "unknown" || (!opts.includeEmbedded && !payload.port))
  ) {
    throw new GatewayLockError("Gateway lock owner identity could not be verified");
  }
  if (ownerStatus !== "alive" || (!opts.includeEmbedded && !payload.port)) {
    return undefined;
  }
  return {
    pid: payload.pid,
    ...(opts.includeEmbedded ? { role: payload.role } : {}),
    ...((payload.role ?? "gateway") === "gateway" && payload.stateDir
      ? { stateDir: payload.stateDir }
      : {}),
    ...(payload.ownerId ? { ownerId: payload.ownerId } : {}),
    ...(payload.cronOwnerProjection ? { cronOwnerProjection: payload.cronOwnerProjection } : {}),
    createdAt: payload.createdAt,
    port: payload.port,
    ...(payload.startTime !== undefined ? { startTime: payload.startTime } : {}),
  };
}

/** Older supported Gateways publish state-local sidecars; never start over their live owner. */
async function assertHistoricalGatewayOwnerStopped(
  paths: ReturnType<typeof resolveGatewayLockPaths>,
  opts: GatewayLockOptions,
  onContention?: (lockPath: string) => void,
): Promise<void> {
  for (const lockPath of [paths.stateLockPath, paths.configLockPath]) {
    try {
      await assertHistoricalLockOwnerStopped(paths, opts, lockPath);
    } catch (error) {
      // Any refusal here (live, unverifiable or unreadable owner) is about this file.
      onContention?.(lockPath);
      throw error;
    }
  }
}

async function assertHistoricalLockOwnerStopped(
  paths: ReturnType<typeof resolveGatewayLockPaths>,
  opts: GatewayLockOptions,
  lockPath: string,
): Promise<void> {
  const payload = await readLockPayload(lockPath, true);
  if (!payload) {
    return;
  }
  const databasePath = path.join(paths.stateDir, "state", "openclaw.sqlite");
  if (classifyGatewayLockProcessNamespace(payload, lockPath) === "unknown") {
    throw new GatewayLockNamespaceError(payload, lockPath);
  }
  const owner = await resolveGatewayOwnerStatus(
    payload.pid,
    payload,
    opts.platform ?? process.platform,
    {
      trustUnknownCmdlineOwner: false,
      lockPath,
    },
  );
  if (owner !== "dead") {
    throw new GatewayStateOwnerContentionError(
      databasePath,
      undefined,
      describeGatewayLockHolder(payload, lockPath, owner === "alive" ? "live" : "unknown"),
      { pid: payload.pid, role: payload.role, stateOwnerKind: payload.stateOwnerKind },
      // Schema leases project only into gateway.state.lock; the identity check proved this PID.
      lockPath === paths.stateLockPath && owner === "alive"
        ? "verified-compatibility"
        : "compatibility",
    );
  }
}

/** Refusal diagnostics: recorded holder PID, role and the kind of lock that named it. */
function describeContentionHolder(
  error: GatewayStateOwnerContentionError,
  lockPath: string | undefined,
  paths: ReturnType<typeof resolveGatewayLockPaths>,
): string {
  const { holder } = error;
  if (!holder) {
    return "";
  }
  const lock = error.holderLock
    ? "compatibility lock"
    : lockPath === paths.ownerLockPath
      ? "state owner lock"
      : "state lock";
  const kind = holder.stateOwnerKind === "schema" ? "schema lease" : "process owner";
  return ` Holder pid ${holder.pid ?? "unknown"}, role ${holder.role ?? "gateway"}, ${kind}, ${lock}.`;
}

export async function acquireGatewayLock(
  opts: GatewayLockOptions = {},
): Promise<GatewayLockHandle | null> {
  const env = opts.env ?? process.env;
  if (opts.allowInTests !== true && (env.VITEST || env.NODE_ENV === "test")) {
    return null;
  }
  // Ordinary process roles admit database access directly; config repair needs the maintenance guard.
  const role = opts.databaseAccess === "none" ? "sqlite-maintenance" : (opts.role ?? "gateway");
  const paths = resolveGatewayLockPaths(env, opts.lockDir);
  const databasePath = path.join(paths.stateDir, "state", "openclaw.sqlite");
  const now = opts.now ?? performance.now.bind(performance);
  const startedAt = now();
  const heartbeatWaitMs = GATEWAY_OWNER_HEARTBEAT_STALE_MS + 5_000;
  const heartbeatDeadlineMs = startedAt + heartbeatWaitMs;
  const timeoutMs = resolveTimerTimeoutMs(
    opts.timeoutMs,
    role === "gateway"
      ? GATEWAY_LIFECYCLE_LOCK_TIMEOUT_MS
      : role === "sqlite-maintenance"
        ? heartbeatWaitMs
        : 0,
    0,
  );
  const deadlineMs = Math.min(opts.lifecycleDeadlineMs ?? Infinity, startedAt + timeoutMs);
  const pollIntervalMs = resolvePositiveTimerTimeoutMs(opts.pollIntervalMs, 250);
  const schemaDeadline = Math.min(deadlineMs, startedAt + OPENCLAW_SQLITE_BUSY_TIMEOUT_MS);
  const startTime = readGatewayLockProcessStartTime(
    process.pid,
    opts.platform ?? process.platform,
    CMDLINE_EXEC_TIMEOUT_MS,
  );
  const payload: LockPayload = {
    pid: process.pid,
    ownerId: randomUUID(),
    createdAt: resolveTimestampMsToIsoString(Date.now()),
    ...(role === "gateway" ? { startupPhase: "starting" as const } : {}),
    configPath: paths.configPath,
    stateDir: paths.stateDir,
    role,
    processNamespace: readGatewayLockProcessNamespace(),
    pidNsInitStartTicks: getProcessStartTime(1) ?? undefined,
    machineIdentity: process.platform === "darwin" ? readProcessMachineIdentity() : undefined,
    ...(role === "gateway" ? { cronOwnerProjection: "dynamic-default-v1" as const } : {}),
    ...(typeof opts.port === "number" &&
    Number.isInteger(opts.port) &&
    opts.port > 0 &&
    opts.port <= 65_535
      ? { port: opts.port }
      : {}),
    ...(typeof startTime === "number" && Number.isFinite(startTime) ? { startTime } : {}),
  };
  const parentMaintenance = getOpenClawDatabaseMaintenanceScope();
  let borrowedOwner: ReturnType<typeof tryBorrowGatewayStateOwner>;
  if (role === "sqlite-maintenance" && parentMaintenance?.ownsSchemaMaintenance) {
    parentMaintenance.assertAdmission();
    borrowedOwner = tryBorrowGatewayStateOwner(databasePath);
  }
  let databaseFailure: { error: unknown } | undefined;
  let waited = false;
  // A waiter does not own the state directory where default file logs are written.
  const onWait = opts.onWait ?? writeConsoleDiagnosticWarning;
  // Lock file that blocked the failing attempt, named in the timeout error.
  let contendedLockPath: string | undefined;
  let projection: GatewayStateProjection | undefined;
  // database.postgres.ownership installation: the install's PostgreSQL session lock excludes other hosts too.
  const postgres = createGatewayPostgresCustody();
  // Retained schema leases keep the process owner, so its PostgreSQL session ends with it.
  let postgresEnded: Promise<void> | undefined;
  let stateOwner: ReturnType<typeof acquireGatewayStateOwner>;
  try {
    stateOwner =
      borrowedOwner ??
      (await acquireWithWait({
        deadlineMs,
        pollIntervalMs,
        now,
        sleep: opts.sleep,
        acquire: async () => {
          databaseFailure = undefined;
          opts.assertCurrent?.();
          // Each attempt reports its own contention; never reuse a stale path.
          contendedLockPath = undefined;
          payload.createdAt = resolveTimestampMsToIsoString(Date.now());
          await assertHistoricalGatewayOwnerStopped(paths, opts, (contended) => {
            contendedLockPath = contended;
          });
          const owner = acquireGatewayStateOwner({
            databasePath,
            payload,
            projectionPath: paths.stateLockPath,
            getProjection: () => projection,
            // PostgreSQL custody loss retires the process owner that admits all state work.
            custody: postgres.signal(),
            onReleased: () => {
              postgresEnded = postgres.release();
            },
          });
          try {
            if (opts.databasePortRecovery) {
              if (role !== "agent-embedded" && role !== "sqlite-maintenance") {
                throw new Error("Database port recovery requires exclusive offline ownership");
              }
              assertDatabasePortRecoveryAllowed(paths.stateDir, opts.databasePortRecovery);
            } else {
              assertDatabasePortStartupAllowed(paths.stateDir);
            }
            await assertHistoricalGatewayOwnerStopped(paths, opts, (contended) => {
              contendedLockPath = contended;
            });
            await postgres.acquire((contended) => {
              contendedLockPath = contended;
            });
            if (!opts.databasePortRecovery && opts.databaseAccess !== "none") {
              try {
                await owner.run(() => {
                  // Offline maintenance must refuse newer schemas before changing source files.
                  if (role === "gateway") {
                    ensureOpenClawStatePermissions(databasePath, env, { createDirectory: true });
                  }
                  return assertGatewayOwnerLeaseStopped(env, owner, role === "sqlite-maintenance");
                });
              } catch (error) {
                databaseFailure = { error };
                throw error;
              }
            }
            return owner;
          } catch (error) {
            // Unattributed contention is the owner sidecar; keep a more specific path.
            if (error instanceof GatewayStateOwnerContentionError) {
              contendedLockPath ??= paths.ownerLockPath;
            }
            await postgres.release();
            owner.release();
            throw error;
          }
        },
        shouldRetry: (error) => {
          if (
            error instanceof GatewayLockNamespaceError &&
            (role === "gateway" || role === "sqlite-maintenance")
          ) {
            // A crashed foreign owner's heartbeat goes stale within this wait.
            const remaining = Math.min(deadlineMs, heartbeatDeadlineMs) - now();
            const age = error.heartbeatAgeMs;
            if (remaining <= 0) {
              return false;
            }
            if (!waited) {
              onWait(
                age === undefined
                  ? error.message
                  : `waiting for the previous Gateway to stop (last heartbeat ${Math.floor(age / 1000)}s ago)`,
              );
            }
            waited = true;
            return { delayMs: Math.min(5_000, remaining) };
          }
          if (!(error instanceof GatewayStateOwnerContentionError)) {
            return false;
          }
          if (role === "sqlite-maintenance") {
            return (
              opts.waitForTransientSchemaOwner === true &&
              error.transientSchemaRetry(schemaDeadline - now(), pollIntervalMs)
            );
          }
          if (!waited && deadlineMs > startedAt && role === "gateway") {
            onWait(
              `waiting for Gateway state ownership held by another OpenClaw process, up to ${Math.ceil((deadlineMs - startedAt) / 1000)} s`,
            );
          }
          waited = true;
          return true;
        },
      }));
  } catch (error) {
    opts.assertCurrent?.();
    // Fall back to the owner sidecar, where ownership lives, when nothing narrowed it.
    // A database failure names the database path instead (see GatewayLockError below).
    const lockSuffix =
      databaseFailure?.error === error ? "" : ` at ${contendedLockPath ?? paths.ownerLockPath}`;
    const message = `failed to acquire gateway state ownership${waited ? `; waited ${Math.round(now() - startedAt)}ms for Gateway state ownership` : ""}${lockSuffix}`;
    const detail =
      error instanceof GatewayStateOwnerContentionError
        ? `${message}: ${error.message}.${describeContentionHolder(error, contendedLockPath, paths)} ${(await captureStalledGatewayStartup(env))?.description ?? "Stop the Gateway or wait for the current OpenClaw operation to finish"}. Run \`openclaw gateway stop\`, then retry.`
        : error instanceof GatewayLockNamespaceError
          ? error.message
          : error instanceof DatabasePortRecoveryError
            ? `${message}: ${error.message}`
            : message;
    throw new GatewayLockError(
      detail,
      error,
      databaseFailure && databaseFailure.error === error ? databasePath : undefined,
    );
  }
  if (waited && role === "gateway") {
    log.info(`Gateway state ownership acquired after ${((now() - startedAt) / 1000).toFixed(1)} s`);
  }
  const assertStateOwnerCurrent = (assertPolicy?: () => void, access?: "read") => {
    if (borrowedOwner) {
      parentMaintenance?.assertOwnerCurrent(access);
    }
    stateOwner.assertCurrent();
    if (
      role !== "gateway" &&
      role !== "agent-embedded" &&
      projection &&
      !projection.verifyStillHeld()
    ) {
      throw new Error("OpenClaw Gateway ownership projection is no longer current");
    }
    if (assertPolicy) {
      // Synchronous policy reads borrow storage custody without transferring resource ownership.
      stateOwner.run(assertPolicy);
      assertStateOwnerCurrent(undefined, access);
    }
  };
  const assertDatabaseAccess = (requestedPath: string) => {
    assertStateOwnerCurrent();
    if (opts.databaseAccess === "none") {
      throw new Error("Config-only ownership does not admit database access");
    }
    stateOwner.assertDatabaseAccess(requestedPath);
  };
  const resources =
    role === "sqlite-maintenance"
      ? createOpenClawDatabaseMaintenanceScope({
          schemaMaintenance: true,
          assertOwnerCurrent: (access) => assertStateOwnerCurrent(undefined, access),
          assertDatabaseAccess,
        })
      : undefined;
  let ownerLease: GatewayOwnerLease | undefined;
  try {
    assertStateOwnerCurrent(opts.assertCurrent);
    // Shipped Gateways discover this PID sidecar before starting. Synchronous
    // schema work retains the same fs-safe owner through its final reference.
    const shouldReclaim = ({ payload: previous }: { payload: unknown }) => {
      const holder = LockPayloadSchema.safeParse(previous).data;
      return (
        holder !== undefined &&
        resolveGatewayOwnerStatusSync(holder.pid, holder, opts.platform ?? process.platform, {
          lockPath: paths.stateLockPath,
        }) === "dead"
      );
    };
    if (!borrowedOwner) {
      projection = createGatewayStateProjection(
        acquireFileLockSync(paths.stateLockPath, {
          lockPath: paths.stateLockPath,
          timeoutMs: 0,
          retry: { retries: 0 },
          staleRecovery: "remove-if-unchanged",
          reentrantOwner: payload.ownerId,
          payload: () => (role === "gateway" ? payload : { ...payload, role: "agent-embedded" }),
          shouldReclaim,
          shouldRemoveStaleLock: shouldReclaim,
        }),
      );
    }
    assertStateOwnerCurrent();
    if (role === "gateway" && opts.listenerMode && opts.port) {
      try {
        ownerLease = acquireGatewayOwnerLease({
          env,
          port: opts.port,
          mode: opts.listenerMode,
          supervisor: opts.supervisor ?? null,
          owner: payload.ownerId,
        });
        await ownerLease.ready;
      } catch (error) {
        databaseFailure = { error };
        throw error;
      }
    }
  } catch (error) {
    await ownerLease?.release();
    projection?.release();
    await postgres.release();
    stateOwner.release();
    throw new GatewayLockError(
      "failed to acquire gateway state ownership",
      error,
      databaseFailure && databaseFailure.error === error ? databasePath : undefined,
    );
  }
  let released: Promise<void> | undefined;
  return {
    previousOwner: ownerLease?.previousOwner,
    lockPath: stateOwner.path,
    stateLockPath: paths.stateLockPath,
    stateDir: paths.stateDir,
    assertCurrent: assertStateOwnerCurrent,
    assertDatabaseAccess,
    publishExternalRestartReceipt: ownerLease?.publishExternalRestartReceipt,
    markListening: () => {
      assertStateOwnerCurrent();
      try {
        ownerLease?.markListening();
      } catch {
        assertStateOwnerCurrent();
        log.warn("Gateway listener bound, but startup readiness could not be recorded");
      }
    },
    acquireConfiguredPostgresOwner: async () => {
      assertStateOwnerCurrent();
      // No-op once held, after release, or for a borrowed owner covered by its parent.
      await postgres.acquire();
      assertStateOwnerCurrent();
    },
    run: (operation) => {
      if (resources) {
        // Reenter held custody before policy reads inspect this scope's database handles.
        return resources.run(operation);
      }
      assertStateOwnerCurrent();
      return operation();
    },
    release: () =>
      (released ??= (async () => {
        await drainGatewayLockResources(ownerLease, resources, role);
        projection?.release();
        projection = undefined;
        stateOwner.release();
        await postgresEnded;
      })().catch((error: unknown) => {
        released = undefined;
        throw error;
      })),
  };
}
