import { randomUUID } from "node:crypto";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import type { EngineConnection } from "../infra/sql-connection.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import {
  PersonalGitHubStateError,
  readPersonalGitHubSecret,
  writePersonalGitHubSecret,
} from "../secrets/store/secret-store-hidden-github.kernel.js";
import { tableExists } from "./openclaw-state-db-schema-helpers.js";
import { stageUserGitHubConnectionCommit } from "./user-github-connection-events.js";
import {
  userGitHubConnectionSchema,
  isUserGitHubOAuthConnection,
  type UserGitHubConnection,
  type UserGitHubConnectionCommit,
  type UserGitHubTokenPair,
} from "./user-github-connections.types.js";
import { selectResolvedUserProfileMetadataById } from "./user-profiles-internal.js";

function publishAfterCommit(
  db: EngineConnection,
  changedOwners: string[],
  retiredProfileIds: string[],
  capture?: (receipt: UserGitHubConnectionCommit) => void,
): void {
  const receipt: UserGitHubConnectionCommit = {
    kind: "user-github-connection",
    changedOwners,
    retiredProfileIds,
  };
  if (capture) {
    capture(receipt);
  } else {
    stageUserGitHubConnectionCommit(db, receipt);
  }
}

export function parseUserGitHubConnection(raw: string): UserGitHubConnection {
  const result = userGitHubConnectionSchema.safeParse(safeParseJson(raw));
  if (!result.success) {
    throw new PersonalGitHubStateError();
  }
  return registerUserGitHubConnectionSecrets(result.data);
}

/** Worker replies are validated already; each receiving process still registers their secrets. */
export function registerUserGitHubConnectionSecrets(
  record: UserGitHubConnection,
): UserGitHubConnection {
  if (record.pending?.kind === "device") {
    registerSecretValueForRedaction(record.pending.deviceCode);
    if (record.pending.candidate) {
      registerTokens(record.pending.candidate.tokens);
    }
  }
  if (record.selection.kind === "connected" && isUserGitHubOAuthConnection(record.selection)) {
    registerSecretValueForRedaction(record.selection.refreshToken);
    if (record.selection.refresh?.tokens) {
      registerTokens(record.selection.refresh.tokens);
    }
  }
  return record;
}

function registerTokens(tokens: UserGitHubTokenPair): void {
  registerSecretValueForRedaction(tokens.accessToken);
  registerSecretValueForRedaction(tokens.refreshToken);
}

/** Display fallback to a tombstone is never credential ownership. */
export function resolvePersonalGitHubOwnerInDatabase(
  profile: string,
  db: EngineConnection,
): string | undefined {
  if (!tableExists(db, "user_profiles")) {
    return undefined;
  }
  const resolved = selectResolvedUserProfileMetadataById(db, profile);
  return resolved && !resolved.merged_into ? resolved.id : undefined;
}

function requireOwner(db: EngineConnection, owner: string): void {
  if (resolvePersonalGitHubOwnerInDatabase(owner, db) !== owner) {
    throw new Error("Personal GitHub owner changed; reconnect and try again.");
  }
}

function readConnection(db: EngineConnection, owner: string): UserGitHubConnection | undefined {
  const raw = readPersonalGitHubSecret(db, owner);
  return raw === undefined ? undefined : parseUserGitHubConnection(raw);
}

export function readUserGitHubConnectionInDatabase(
  db: EngineConnection,
  owner: string,
): UserGitHubConnection | undefined {
  requireOwner(db, owner);
  return readConnection(db, owner);
}

export function readCanonicalUserGitHubConnectionInDatabase(
  db: EngineConnection,
  profile: string,
): { owner: string; connection: UserGitHubConnection | undefined } | undefined {
  const owner = resolvePersonalGitHubOwnerInDatabase(profile, db);
  return owner ? { owner, connection: readConnection(db, owner) } : undefined;
}

export function writeUserGitHubConnectionInDatabase(
  db: EngineConnection,
  owner: string,
  next: UserGitHubConnection,
  current: UserGitHubConnection | undefined,
  capture?: (receipt: UserGitHubConnectionCommit) => void,
): UserGitHubConnection {
  const parsed = parseUserGitHubConnection(JSON.stringify(next));
  writePersonalGitHubSecret(db, owner, JSON.stringify(parsed));
  const retained = new Set(connectionProfiles(parsed));
  publishAfterCommit(
    db,
    [owner],
    connectionProfiles(current).filter((id) => !retained.has(id)),
    capture,
  );
  return parsed;
}

export function disconnectedUserGitHubConnection(): UserGitHubConnection {
  return { version: 1, generation: randomUUID(), selection: { kind: "disconnected" } };
}

export function cancelUserGitHubAuthorizationInDatabase(
  db: EngineConnection,
  owner: string,
  requestId: string,
  capture?: (receipt: UserGitHubConnectionCommit) => void,
): UserGitHubConnection | undefined {
  const current = readUserGitHubConnectionInDatabase(db, owner);
  return current?.pending?.requestId === requestId
    ? writeUserGitHubConnectionInDatabase(
        db,
        owner,
        { ...current, pending: undefined },
        current,
        capture,
      )
    : undefined;
}

export function disconnectUserGitHubConnectionInDatabase(
  db: EngineConnection,
  owner: string,
  capture?: (receipt: UserGitHubConnectionCommit) => void,
): UserGitHubConnection {
  requireOwner(db, owner);
  return writeUserGitHubConnectionInDatabase(
    db,
    owner,
    disconnectedUserGitHubConnection(),
    readConnectionForReplacement(db, owner),
    capture,
  );
}

function connectionProfiles(record: UserGitHubConnection | undefined): string[] {
  return [
    ...(record?.selection.kind === "connected" ? [record.selection.profileId] : []),
    ...(record?.pending?.kind === "device" && record.pending.candidate
      ? [record.pending.candidate.profileId]
      : []),
  ];
}

// Only explicit replacement may repair corruption. A broken merge target must
// count as disconnected state so it never adopts the source's credentials.
function readConnectionForReplacement(db: EngineConnection, owner: string) {
  try {
    return readConnection(db, owner);
  } catch (error) {
    if (!(error instanceof PersonalGitHubStateError)) {
      throw error;
    }
    return disconnectedUserGitHubConnection();
  }
}

/** Transfer only this live source, never credentials stranded on historical aliases. */
export function mergeUserGitHubConnection(
  db: EngineConnection,
  source: string,
  target: string,
  capture?: (receipt: UserGitHubConnectionCommit) => void,
): void {
  requireOwner(db, source);
  requireOwner(db, target);
  const sourceRecord = readConnectionForReplacement(db, source);
  const targetRecord = readConnectionForReplacement(db, target);
  const selected = targetRecord ?? sourceRecord;
  if (!selected) {
    return;
  }
  const next: UserGitHubConnection = { ...selected, generation: randomUUID(), pending: undefined };
  writePersonalGitHubSecret(db, target, JSON.stringify(next));
  if (sourceRecord) {
    writePersonalGitHubSecret(db, source, null);
  }
  const retained = new Set(connectionProfiles(next));
  publishAfterCommit(
    db,
    [source, target],
    [...connectionProfiles(sourceRecord), ...connectionProfiles(targetRecord)].filter(
      (id) => !retained.has(id),
    ),
    capture,
  );
}
