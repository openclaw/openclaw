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
import { createSubsystemLogger } from "../logging/subsystem.js";
import { isPidAlive } from "../shared/pid-alive.js";
import {
  createOpenClawDatabaseMaintenanceScope,
  getOpenClawDatabaseMaintenanceScope,
} from "../state/openclaw-state-db-async-lifecycle.js";
import { acquireWithWait } from "./acquire-with-wait.js";
import { resolveIdentityPathViaExistingAncestorSync } from "./boundary-path.js";
import { sha256HexPrefixCore } from "./crypto-digest.js";
import { hasErrnoCode } from "./errno.js";
import { acquireFileLockSync } from "./file-lock-manager.js";
import {
  classifyGatewayLockProcessNamespace,
  describeGatewayLockHolder,
  GATEWAY_OWNER_HEARTBEAT_STALE_MS,
  GatewayLockNamespaceError,
  type GatewayLockRole,
  type LockPayload,
  parseGatewayLockPayload,
  readGatewayLockProcessNamespace,
} from "./gateway-lock-payload.js";
import {
  readGatewayLockProcessCmdline,
  readGatewayLockProcessStartTime,
} from "./gateway-lock-process.js";
import {
  acquireGatewayOwnerLease,
  assertGatewayOwnerLeaseStopped,
  type GatewayOwnerLease,
} from "./gateway-owner-lease.js";
import type { GatewayOwnerSupervisor } from "./gateway-owner-lease.types.js";
import { classifyOpenClawArgv } from "./gateway-process-argv.js";
import {
  acquireGatewayStateOwner,
  createGatewayStateProjection,
  type GatewayStateProjection,
  GatewayStateOwnerContentionError,
  resolveGatewayStateOwnerPath,
  tryBorrowGatewayStateOwner,
} from "./gateway-state-owner.js";

export const GATEWAY_LIFECYCLE_LOCK_TIMEOUT_MS = 5 * 60_000;
const log = createSubsystemLogger("gateway");

export type GatewayLockHandle = {
  lockPath: string;
  stateLockPath: string;
  stateDir: string;
  assertCurrent(this: void, assertPolicy?: () => void, access?: "read"): void;
  assertDatabaseAccess(this: void, databasePath: string): void;
  retainProjection: () => GatewayStateProjection;
  releaseInTree: () => Promise<void>;
  release: () => Promise<void>;
  run<T>(operation: () => T): T;
};

export type GatewayLockIdentity = {
  pid: number;
  ownerId?: string;
  cronOwnerProjection?: "dynamic-default-v1";
  createdAt: string;
  port: number;
  startTime?: number;
};

export function isSameGatewayLockIdentity(
  previous: GatewayLockIdentity,
  current: GatewayLockIdentity,
): boolean {
  if (previous.ownerId && current.ownerId) {
    return previous.ownerId === current.ownerId;
  }
  return (
    previous.pid === current.pid &&
    previous.createdAt === current.createdAt &&
    previous.startTime === current.startTime
  );
}

export type GatewayLockOptions = {
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  lifecycleDeadlineMs?: number;
  pollIntervalMs?: number;
  staleMs?: number;
  allowInTests?: boolean;
  platform?: NodeJS.Platform;
  port?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  lockDir?: string;
  role?: GatewayLockRole;
  assertCurrent?: () => void;
  onWait?: (message: string) => void;
  /** Transfer a relocated Doctor root only after the target exclusion is held. */
  relocatedMaintenanceOwner?: GatewayLockHandle;
  listenerMode?: "foreground" | "supervised";
  supervisor?: GatewayOwnerSupervisor | null;
  /** Override process command-line reader (testing seam). */
  readProcessCmdline?: (pid: number) => string[] | null;
  /** Override process start-identity reader (testing seam). */
  readProcessStartTime?: (pid: number) => number | null;
};

export class GatewayLockError extends Error {
  constructor(
    message: string,
    public override readonly cause?: unknown,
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

export type GatewayLifecycleContentionClassification =
  | {
      kind: "incumbent-running";
      identity: GatewayLockOwnerIdentity;
      message: string;
    }
  | {
      kind: "incumbent-starting";
      identity: GatewayLockOwnerIdentity;
      message: string;
    }
  | {
      kind: "stale-owner-suspected";
      message: string;
      cause?: unknown;
    }
  | {
      kind: "maintenance-required";
      message: string;
      cause?: unknown;
    };

export async function classifyGatewayLifecycleContention(
  params: GatewayLockObservationOptions & {
    error: unknown;
    healthProbe?: (identity: GatewayLockOwnerIdentity) => Promise<boolean> | boolean;
  },
): Promise<GatewayLifecycleContentionClassification | undefined> {
  if (!isGatewayLifecycleContentionError(params.error)) {
    return undefined;
  }
  try {
    const identity = await readActiveGatewayLockIdentity({
      ...params,
      includeEmbedded: true,
      requireInspection: true,
      timeoutMs: params.timeoutMs ?? CMDLINE_EXEC_TIMEOUT_MS,
    });
    if (!identity) {
      return {
        kind: "maintenance-required",
        message:
          "Gateway state ownership is contended, but no live incumbent Gateway identity could be verified. Preserve the lock and inspect with openclaw gateway status before retrying.",
        cause: params.error,
      };
    }
    if (identity.port && params.healthProbe && (await params.healthProbe(identity))) {
      return {
        kind: "incumbent-running",
        identity,
        message:
          "A healthy Gateway already owns state lifecycle; this startup attempt should exit without recording a startup failure.",
      };
    }
    return {
      kind: "incumbent-starting",
      identity,
      message:
        "Another OpenClaw process owns state lifecycle but is not yet semantically healthy; wait with bounded backoff, then retry ownership acquisition.",
    };
  } catch (error) {
    return {
      kind: "stale-owner-suspected",
      message:
        "Gateway state ownership is contended and incumbent identity could not be safely verified; fail closed and require operator inspection instead of deleting locks.",
      cause: error,
    };
  }
}

type LockOwnerStatus = "alive" | "dead" | "unknown";

const CMDLINE_EXEC_TIMEOUT_MS = 1000;

function resolveGatewayOwnerStatusSync(
  pid: number,
  payload: LockPayload | null,
  platform: NodeJS.Platform,
  readCmdline?: (pid: number) => string[] | null,
  readStartTime?: (pid: number) => number | null,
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
  const namespace = classifyGatewayLockProcessNamespace(payload?.processNamespace, opts.lockPath);
  if (namespace !== "same") {
    return namespace;
  }
  const role = payload?.role ?? "gateway";
  if (!isPidAlive(pid)) {
    return "dead";
  }

  // Process start identity catches PID recycling even when the replacement
  // process has the same argv shape.
  const payloadStartTime = payload?.startTime;
  if (Number.isFinite(payloadStartTime)) {
    const currentStartTime = (
      readStartTime ??
      ((ownerPid) => readGatewayLockProcessStartTime(ownerPid, platform, remainingTimeoutMs()))
    )(pid);
    remainingTimeoutMs();
    if (currentStartTime != null) {
      return currentStartTime === payloadStartTime ? "alive" : "dead";
    }
  }

  const readFn =
    readCmdline ??
    ((p: number) =>
      readGatewayLockProcessCmdline(p, platform, remainingTimeoutMs(), opts.deadlineMs));
  const identityOptions = readCmdline ? undefined : { pid };
  const embedded =
    role === "agent-embedded" || role === "sqlite-maintenance" || role === "skill-workshop-apply";
  const args = readFn(pid);
  remainingTimeoutMs();
  if (!args) {
    // Legacy Linux locks can eventually become stale. Other Gateway locks retain
    // conservative liveness when platform inspection is unavailable.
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
  const identity = classifyOpenClawArgv(
    args,
    command ? { command, ...identityOptions } : identityOptions,
  );
  remainingTimeoutMs();
  return identity.kind === "unclassified"
    ? "unknown"
    : identity.kind === "openclaw"
      ? "alive"
      : "dead";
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

function shouldReclaimGatewayLock(params: {
  lockPath: string;
  payload: LockPayload | null;
  staleMs: number;
  now: () => number;
  platform: NodeJS.Platform;
  readProcessCmdline?: (pid: number) => string[] | null;
  readProcessStartTime?: (pid: number) => number | null;
}): boolean {
  if (
    classifyGatewayLockProcessNamespace(params.payload?.processNamespace, params.lockPath) ===
    "unknown"
  ) {
    throw new GatewayLockNamespaceError(params.payload ?? {}, params.lockPath);
  }
  const ownerPid = params.payload?.pid;
  const ownerStatus = ownerPid
    ? resolveGatewayOwnerStatusSync(
        ownerPid,
        params.payload,
        params.platform,
        params.readProcessCmdline,
        params.readProcessStartTime,
        { lockPath: params.lockPath },
      )
    : "unknown";
  if (ownerPid) {
    return ownerStatus === "dead";
  }
  if (params.payload?.createdAt) {
    const createdAt = Date.parse(params.payload.createdAt);
    if (Number.isFinite(createdAt) && params.now() - createdAt > params.staleMs) {
      return true;
    }
  }
  try {
    const stat = fsSync.statSync(params.lockPath);
    return params.now() - stat.mtimeMs > params.staleMs;
  } catch {
    // An unreadable lock can still belong to a healthy gateway. Fail closed.
    return false;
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
  "env" | "lockDir" | "platform" | "readProcessCmdline" | "readProcessStartTime" | "timeoutMs"
> & { requireInspection?: boolean; signal?: AbortSignal };

type GatewayLockOwnerIdentity = Omit<GatewayLockIdentity, "port"> & { port?: number };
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
    classifyGatewayLockProcessNamespace(payload.processNamespace, lockPath) === "unknown"
  ) {
    const error = new GatewayLockNamespaceError(payload, lockPath);
    throw new GatewayLockError(error.message, error);
  }
  const ownerStatus = await resolveGatewayOwnerStatus(
    payload.pid,
    payload,
    opts.platform ?? process.platform,
    opts.readProcessCmdline,
    opts.readProcessStartTime,
    { trustUnknownCmdlineOwner: false, deadlineMs, signal: opts.signal, lockPath },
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
  ownedProjection?: GatewayStateProjection,
): Promise<void> {
  for (const lockPath of [paths.stateLockPath, paths.configLockPath]) {
    if (lockPath === paths.stateLockPath && ownedProjection) {
      if (
        !ownedProjection.verifyStillHeld() ||
        resolveIdentityPathViaExistingAncestorSync(ownedProjection.lockPath) !==
          resolveIdentityPathViaExistingAncestorSync(lockPath)
      ) {
        throw new GatewayLockError("Relocated maintenance projection is no longer current");
      }
      continue;
    }
    const payload = await readLockPayload(lockPath, true);
    if (!payload) {
      continue;
    }
    if (classifyGatewayLockProcessNamespace(payload.processNamespace, lockPath) === "unknown") {
      throw new GatewayLockNamespaceError(payload, lockPath);
    }
    const owner = await resolveGatewayOwnerStatus(
      payload.pid,
      payload,
      opts.platform ?? process.platform,
      opts.readProcessCmdline,
      opts.readProcessStartTime,
      { trustUnknownCmdlineOwner: false, lockPath },
    );
    if (owner !== "dead") {
      throw new GatewayStateOwnerContentionError(
        path.join(paths.stateDir, "state", "openclaw.sqlite"),
        undefined,
        describeGatewayLockHolder(payload, lockPath, owner === "alive" ? "live" : "unknown"),
      );
    }
  }
}

export async function acquireGatewayLock(
  opts: GatewayLockOptions = {},
): Promise<GatewayLockHandle | null> {
  const env = opts.env ?? process.env;
  if (opts.allowInTests !== true && (env.VITEST || env.NODE_ENV === "test")) {
    return null;
  }
  const role = opts.role ?? "gateway";
  const paths = resolveGatewayLockPaths(env, opts.lockDir);
  const databasePath = path.join(paths.stateDir, "state", "openclaw.sqlite");
  const previousOwner = opts.relocatedMaintenanceOwner;
  if (previousOwner) {
    previousOwner.assertCurrent();
    if (
      role !== "sqlite-maintenance" ||
      resolveIdentityPathViaExistingAncestorSync(previousOwner.stateDir) !== paths.stateDir ||
      previousOwner.lockPath === paths.ownerLockPath
    ) {
      throw new GatewayLockError("Maintenance ownership transfer requires its relocated root");
    }
  }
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
  const startTime = (
    opts.readProcessStartTime ??
    ((pid) =>
      readGatewayLockProcessStartTime(
        pid,
        opts.platform ?? process.platform,
        CMDLINE_EXEC_TIMEOUT_MS,
      ))
  )(process.pid);
  let namespaceRetryPending = false;
  let namespaceRetryDelayMs = 1_000;
  const payload: LockPayload = {
    pid: process.pid,
    ownerId: randomUUID(),
    createdAt: resolveTimestampMsToIsoString(Date.now()),
    configPath: paths.configPath,
    stateDir: paths.stateDir,
    role,
    processNamespace: readGatewayLockProcessNamespace(),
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
  let waited = false;
  let projection: GatewayStateProjection | undefined;
  let stateOwner: ReturnType<typeof acquireGatewayStateOwner>;
  try {
    stateOwner =
      borrowedOwner ??
      (await acquireWithWait({
        deadlineMs,
        pollIntervalMs: resolvePositiveTimerTimeoutMs(opts.pollIntervalMs, 250),
        maxPollIntervalMs: 2000,
        now,
        sleep: opts.sleep,
        acquire: async () => {
          opts.assertCurrent?.();
          if (namespaceRetryPending) {
            payload.processNamespace = readGatewayLockProcessNamespace({ retryFailedProbe: true });
            namespaceRetryPending = false;
          }
          const owner = acquireGatewayStateOwner({
            databasePath,
            payload,
            projectionPath: paths.stateLockPath,
            getProjection: () => projection,
          });
          try {
            if (previousOwner) {
              projection = previousOwner.retainProjection();
            }
            await assertHistoricalGatewayOwnerStopped(paths, opts, projection);
            await owner.run(() =>
              assertGatewayOwnerLeaseStopped(
                env,
                role === "sqlite-maintenance" ? owner : undefined,
              ),
            );
            if (previousOwner) {
              // Policy reads borrow the newly acquired custody before releasing the old root.
              owner.run(() => opts.assertCurrent?.());
              await previousOwner.release();
            }
            return owner;
          } catch (error) {
            projection?.release();
            projection = undefined;
            owner.release();
            throw error;
          }
        },
        shouldRetry: (error) => {
          let namespaceError: GatewayLockNamespaceError | undefined;
          for (let current: unknown = error; current;) {
            if (current instanceof GatewayLockNamespaceError) {
              namespaceError = current;
              break;
            }
            current = current instanceof Error ? current.cause : undefined;
          }
          if (namespaceError && (role === "gateway" || role === "sqlite-maintenance")) {
            const remaining = Math.min(deadlineMs, heartbeatDeadlineMs) - now();
            if (remaining <= 0) {
              return false;
            }
            if (payload.processNamespace === null) {
              namespaceRetryPending = true;
              const delayMs = namespaceRetryDelayMs;
              namespaceRetryDelayMs =
                delayMs < 5_000
                  ? 5_000
                  : delayMs < 30_000
                    ? 30_000
                    : Math.min(300_000, delayMs * 10);
              return { delayMs: Math.min(delayMs, remaining) };
            }
            if (!waited) {
              (opts.onWait ?? log.warn)(
                `Waiting for the previous Gateway's owner heartbeat to expire before reclaiming state (up to ${Math.ceil(remaining / 1000)} seconds). ${error.message}`,
              );
            }
            waited = true;
            return { delayMs: Math.min(5_000, remaining) };
          }
          if (
            role === "sqlite-maintenance" ||
            !(error instanceof GatewayStateOwnerContentionError)
          ) {
            return false;
          }
          if (!waited && deadlineMs > startedAt && role === "gateway") {
            log.warn(
              `waiting for Gateway state ownership held by another OpenClaw process, up to ${Math.ceil((deadlineMs - startedAt) / 1000)} s`,
            );
          }
          waited = true;
          return true;
        },
      }));
  } catch (error) {
    opts.assertCurrent?.();
    const message = `failed to acquire gateway state ownership${waited ? `; waited ${Math.round(now() - startedAt)}ms for Gateway state ownership` : ""}`;
    const detail =
      error instanceof GatewayStateOwnerContentionError
        ? `${message}: ${error.message}. Stop the Gateway or wait for the current OpenClaw operation to finish, then retry.`
        : (() => {
            for (let current: unknown = error; current;) {
              if (current instanceof GatewayLockNamespaceError) {
                return current.message;
              }
              current = current instanceof Error ? current.cause : undefined;
            }
            return error instanceof Error &&
              error.message.includes("cannot verify Gateway ownership")
              ? error.message
              : message;
          })();
    throw new GatewayLockError(detail, error);
  }
  if (waited && role === "gateway") {
    log.info(`Gateway state ownership acquired after ${((now() - startedAt) / 1000).toFixed(1)} s`);
  }
  const assertStateOwnerCurrent = (assertPolicy?: () => void, access?: "read") => {
    if (borrowedOwner) {
      parentMaintenance?.assertOwnerCurrent(access);
    }
    stateOwner.assertCurrent();
    if (projection && !projection.verifyStillHeld()) {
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
    const shouldReclaim = (previous: LockPayload | null) =>
      shouldReclaimGatewayLock({
        lockPath: paths.stateLockPath,
        payload: previous,
        staleMs: opts.staleMs ?? 30_000,
        now: Date.now,
        platform: opts.platform ?? process.platform,
        readProcessCmdline: opts.readProcessCmdline,
        readProcessStartTime: opts.readProcessStartTime,
      });
    if (!borrowedOwner && !projection) {
      projection = createGatewayStateProjection(
        acquireFileLockSync(paths.stateLockPath, {
          lockPath: paths.stateLockPath,
          timeoutMs: 0,
          retry: { retries: 0 },
          staleRecovery: "remove-if-unchanged",
          reentrantOwner: payload.ownerId,
          payload: () => (role === "gateway" ? payload : { ...payload, role: "agent-embedded" }),
          parsePayload: parseGatewayLockPayload,
          shouldReclaim: ({ payload: previous }) => shouldReclaim(previous as LockPayload | null),
          shouldRemoveStaleLock: ({ payload: previous }) =>
            shouldReclaim(previous as LockPayload | null),
        }),
      );
    }
    assertStateOwnerCurrent();
    if (role === "gateway" && opts.listenerMode && opts.port) {
      ownerLease = acquireGatewayOwnerLease({
        env,
        port: opts.port,
        mode: opts.listenerMode,
        supervisor: opts.supervisor ?? null,
        owner: payload.ownerId,
      });
      await ownerLease.ready;
    }
  } catch (error) {
    await ownerLease?.release();
    projection?.release();
    stateOwner.release();
    throw new GatewayLockError("failed to acquire gateway state ownership", error);
  }
  let drained: Promise<void> | undefined;
  const releaseInTree = () =>
    (drained ??= Promise.resolve()
      .then(async () => {
        await resources?.close();
        projection?.release();
        projection = undefined;
      })
      .catch((error: unknown) => {
        drained = undefined;
        throw error;
      }));
  let released: Promise<void> | undefined;
  return {
    lockPath: stateOwner.path,
    stateLockPath: paths.stateLockPath,
    stateDir: paths.stateDir,
    assertCurrent: assertStateOwnerCurrent,
    assertDatabaseAccess,
    run: (operation) => {
      if (resources) {
        // Reenter held custody before policy reads inspect this scope's database handles.
        return resources.run(operation);
      }
      assertStateOwnerCurrent();
      return operation();
    },
    retainProjection: () => {
      assertStateOwnerCurrent();
      if (!projection) {
        throw new GatewayLockError("Maintenance ownership has no transferable projection");
      }
      return projection.retain();
    },
    releaseInTree,
    release: () =>
      (released ??= (async () => {
        await ownerLease?.release();
        await releaseInTree();
        stateOwner.release();
      })().catch((error: unknown) => {
        released = undefined;
        throw error;
      })),
  };
}
