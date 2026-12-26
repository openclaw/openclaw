import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveStateDir } from "../../config/paths.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { resolveSharedMainAuthAgentDir } from "./shared-main-dir.js";
import type { SharedAuthStoreOwnership } from "./types.js";

export const SHARED_AUTH_STORE_STATE_KEY = "auth.sharedStore";
const SHARED_AUTH_STORE_OWNERSHIP_CACHE_LIMIT = 256;

export type AuthProfileOwnerScope = { stateDir: string; sharedMainDir: string };

export function captureAuthProfileOwnerScope(
  env: NodeJS.ProcessEnv = process.env,
): AuthProfileOwnerScope {
  return {
    stateDir: path.resolve(resolveStateDir(env)),
    sharedMainDir: path.resolve(resolveSharedMainAuthAgentDir(env)),
  };
}

const sharedAuthStoreOwnershipByDatabasePath = resolveGlobalSingleton(
  Symbol.for("openclaw.sharedAuthStoreOwnershipByDatabasePath"),
  () => new Map<string, SharedAuthStoreOwnership>(),
);

class InvalidSharedAuthStoreOwnershipError extends Error {
  readonly code = "INVALID_SHARED_AUTH_STORE_OWNERSHIP" as const;
  readonly action = "openclaw doctor --fix" as const;
  readonly stateKey = SHARED_AUTH_STORE_STATE_KEY;

  constructor(value: unknown) {
    super(
      `Config machine state ${SHARED_AUTH_STORE_STATE_KEY} has an invalid shared auth store location (${JSON.stringify(value)}); run openclaw doctor --fix.`,
    );
    this.name = "InvalidSharedAuthStoreOwnershipError";
  }
}

export function parseSharedAuthStoreOwnership(value: unknown): SharedAuthStoreOwnership {
  if (value === undefined) {
    return { location: "legacy-main" };
  }
  if (
    isRecord(value) &&
    Object.keys(value).length === 1 &&
    (value.location === "legacy-main" || value.location === "state-db")
  ) {
    return { location: value.location };
  }
  throw new InvalidSharedAuthStoreOwnershipError(value);
}

export function getPreparedSharedAuthStoreOwnership(
  env: NodeJS.ProcessEnv,
): SharedAuthStoreOwnership | undefined {
  return getSharedAuthStoreOwnershipAtPath(path.resolve(resolveOpenClawStateSqlitePath(env)));
}

export function getSharedAuthStoreOwnershipAtPath(
  databasePath: string,
): SharedAuthStoreOwnership | undefined {
  return sharedAuthStoreOwnershipByDatabasePath.get(databasePath);
}

export function cacheSharedAuthStoreOwnershipAtPath(
  databasePath: string,
  value: unknown,
): SharedAuthStoreOwnership {
  if (sharedAuthStoreOwnershipByDatabasePath.size >= SHARED_AUTH_STORE_OWNERSHIP_CACHE_LIMIT) {
    throw new Error(
      "Shared auth store ownership cache exceeded its process root limit; restart OpenClaw.",
    );
  }
  const ownership = parseSharedAuthStoreOwnership(value);
  sharedAuthStoreOwnershipByDatabasePath.set(databasePath, ownership);
  return ownership;
}

export function resolveSharedAuthStoreOwnership(
  env: NodeJS.ProcessEnv = process.env,
): SharedAuthStoreOwnership {
  const databasePath = path.resolve(resolveOpenClawStateSqlitePath(env));
  const cached = sharedAuthStoreOwnershipByDatabasePath.get(databasePath);
  if (cached) {
    return cached;
  }
  throw new Error(
    `Shared auth store ownership is not prepared for ${databasePath}; await resolveSharedAuthStoreOwnershipAsync before using auth paths.`,
  );
}

export function noteCommittedSharedAuthStoreOwnership(
  ownership: SharedAuthStoreOwnership,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const databasePath = path.resolve(resolveOpenClawStateSqlitePath(env));
  noteCommittedSharedAuthStoreOwnershipAtPath(ownership, databasePath);
}

export function noteCommittedSharedAuthStoreOwnershipAtPath(
  ownership: SharedAuthStoreOwnership,
  databasePath: string,
): void {
  sharedAuthStoreOwnershipByDatabasePath.set(databasePath, ownership);
}

export function resolveSharedAuthStorePath(env: NodeJS.ProcessEnv = process.env): string {
  return sharedAuthStoreTarget(resolveSharedAuthStoreOwnership(env), env).path;
}

export function sharedAuthStoreTarget(ownership: SharedAuthStoreOwnership, env: NodeJS.ProcessEnv) {
  return ownership.location === "state-db"
    ? { kind: "shared-state" as const, path: resolveOpenClawStateSqlitePath(env), env }
    : {
        kind: "agent" as const,
        path: path.join(resolveSharedMainAuthAgentDir(env), "openclaw-agent.sqlite"),
        env,
      };
}

export function resolveOAuthRefreshLockPath(
  provider: string,
  profileId: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const lockKey = JSON.stringify([provider, profileId]);
  const safeId = `lock-${oauthLockPathDigest(lockKey)}`;
  return path.join(resolveStateDir(env), "locks", "oauth-refresh", safeId);
}

function oauthLockPathDigest(value: string): string {
  let left = 0xcbf29ce484222325n;
  let right = 0x9ae16a3b2f90404fn;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;

  for (const byte of Buffer.from(value, "utf8")) {
    const octet = BigInt(byte);
    left = ((left ^ octet) * prime) & mask;
    right = ((right ^ (octet + 0x9e3779b97f4a7c15n)) * prime) & mask;
  }

  return `${left.toString(16).padStart(16, "0")}${right.toString(16).padStart(16, "0")}`;
}
