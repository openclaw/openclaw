import { lstatSync, readdirSync } from "node:fs";
import path from "node:path";
import { LEGACY_IMPLICIT_AGENT_ID, normalizeAgentId } from "../../routing/session-key.js";
import type { OpenClawRegisteredAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { inspectOpenClawAgentDatabaseOwner } from "../../state/openclaw-agent-db-owner-read.js";
import {
  prepareOpenClawAgentDatabaseRegistrySnapshotRead,
  listOpenClawRegisteredAgentDatabases,
} from "../../state/openclaw-agent-db-registry-listing.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  isIncognitoOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.paths.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import {
  listSqliteTargetCandidatePathsForSessionStorePath,
  parseSqliteTargetSuffixIndex,
  resolveUnsuffixedSqliteTargetFromSessionStorePath,
} from "./session-sqlite-target-paths.js";
import {
  assertSessionStoreReadCandidate,
  type SessionStoreReadCandidate,
} from "./session-store-read-candidates.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

/** SQLite database target resolved from a legacy session store path. */
export type ResolvedSqliteStoreTarget = {
  agentId?: string;
  ownerSource?:
    | "database-registry"
    | "database-path"
    | "registered-suffixed"
    | "occupied-unsuffixed"
    | "configured-default"
    | "ambiguous-registry";
  path: string;
  shared?: boolean;
  unsuffixedOwnerAgentId?: string;
};

type ResolveSqliteStoreTargetOptions = {
  agentId?: string;
  defaultAgentId?: string;
  env?: NodeJS.ProcessEnv;
  registeredDatabases?: SessionStoreRegistryRead;
  isSameDatabasePath?: (left: string, right: string) => boolean;
  readCandidates?: readonly SessionStoreReadCandidate[];
  /** Reports ordinary locator data failures, never candidate custody or native cleanup. */
  onReadError?: (error: unknown) => never;
};

export type SessionStoreRegistryRead =
  | readonly Pick<OpenClawRegisteredAgentDatabase, "agentId" | "path">[]
  | { status: "deferred" | "unavailable" };

export class SessionStoreRegistryReadRequired extends Error {}

/** Demand registry facts only where target ownership actually consults them. */
export function readSessionStoreRegistryRows(
  registry: SessionStoreRegistryRead | undefined,
  env?: NodeJS.ProcessEnv,
  onReadError?: (error: unknown) => never,
): readonly Pick<OpenClawRegisteredAgentDatabase, "agentId" | "path">[] {
  if (registry && "status" in registry) {
    if (registry.status === "deferred") {
      throw new SessionStoreRegistryReadRequired("Session target discovery requires registry rows");
    }
    const error = new Error("Session target registry is unavailable");
    onReadError?.(error);
    throw error;
  }
  return registry ?? listOpenClawRegisteredAgentDatabases({ env });
}

function needsNativeOwnerCheck(storePath: string, directoryId: string, agentId?: string) {
  return Boolean(
    agentId &&
    normalizeAgentId(agentId) !== directoryId &&
    storePath.endsWith(".sqlite") &&
    directoryId !== LEGACY_IMPLICIT_AGENT_ID &&
    !isReservedSystemAgentId(directoryId),
  );
}

/** Resolve physical ownership before the transcript reader acquires database custody. */
export async function prepareSqliteTargetFromSessionStorePath(
  storePath: string,
  options: Pick<ResolveSqliteStoreTargetOptions, "agentId" | "defaultAgentId" | "env"> = {},
  signal?: AbortSignal,
): Promise<ResolvedSqliteStoreTarget> {
  signal?.throwIfAborted();
  const unsuffixed = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
  if (
    unsuffixed.agentId &&
    !needsNativeOwnerCheck(storePath, unsuffixed.agentId, options.agentId)
  ) {
    return unsuffixed;
  }
  const env = captureSessionTranscriptStorageEnvironment(options.env ?? process.env);
  const registryRead = prepareOpenClawAgentDatabaseRegistrySnapshotRead({ env });
  const input = {
    storePath: path.resolve(storePath.trim()),
    agentId: options.agentId,
    defaultAgentId: options.defaultAgentId,
    env,
  };
  const { resolveSessionSqliteTargetInWorker } =
    await import("./session-transcript-read-worker-runtime.js");
  const registry = await registryRead.read(signal);
  const registeredDatabases = readSessionStoreRegistryRows(
    registry.result.status === "available" ? registry.result.entries : registry.result,
  );
  signal?.throwIfAborted();
  // Discovery keeps its captured roster. A later registration affects the next
  // preparation; the storage owner validates the selected target at its effect.
  return resolveSessionSqliteTargetInWorker({ ...input, registeredDatabases }, signal);
}

function resolvePersistedOwners(
  pathname: string,
  registeredDatabases: readonly Pick<OpenClawRegisteredAgentDatabase, "agentId" | "path">[],
  isSameDatabasePath: (left: string, right: string) => boolean,
  options: Pick<ResolveSqliteStoreTargetOptions, "readCandidates" | "onReadError">,
) {
  const registeredOwners = [
    ...new Set(
      registeredDatabases
        .filter((entry) => isSameDatabasePath(entry.path, pathname))
        .map((entry) => normalizeAgentId(entry.agentId)),
    ),
  ];
  let databaseOwner: string | undefined;
  if (registeredOwners.length === 1) {
    // Registry precedence makes inspection redundant, but filesystem errors still propagate.
    hasFilesystemEntry(pathname, options.onReadError);
  } else {
    databaseOwner = resolveDatabaseOwner(pathname, options.readCandidates, options.onReadError);
  }
  return { registeredOwners, databaseOwner };
}

function resolveDatabaseOwner(
  pathname: string,
  readCandidates?: readonly SessionStoreReadCandidate[],
  onReadError?: (error: unknown) => never,
): string | undefined {
  if (!hasFilesystemEntry(pathname, onReadError)) {
    return undefined;
  }
  const physicalPath = readCandidates
    ? assertSessionStoreReadCandidate(pathname, readCandidates)
    : pathname;
  const owner = inspectOpenClawAgentDatabaseOwner(physicalPath);
  return owner.status === "owned" ? normalizeAgentId(owner.agentId) : undefined;
}

function hasFilesystemEntry(pathname: string, onReadError?: (error: unknown) => never): boolean {
  try {
    lstatSync(pathname);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    onReadError?.(error);
    throw error;
  }
}

function resolveCustomStoreSqlitePath(params: {
  unsuffixedPath: string;
  options: ResolveSqliteStoreTargetOptions;
}): ResolvedSqliteStoreTarget {
  const unsuffixedPath = path.resolve(params.unsuffixedPath);
  const sqliteBaseName = path.basename(unsuffixedPath, ".sqlite");
  const sessionsDir = path.dirname(unsuffixedPath);
  const defaultAgentId = normalizeAgentId(params.options.defaultAgentId ?? "main");
  const agentId = normalizeAgentId(params.options.agentId ?? defaultAgentId);
  const registeredDatabases = readSessionStoreRegistryRows(
    params.options.registeredDatabases,
    params.options.env,
    params.options.onReadError,
  );
  const isSameDatabasePath =
    params.options.isSameDatabasePath ?? createOpenClawAgentDatabasePathMatcher();
  const resolvePersistedOwner = (candidatePath: string) => {
    const { registeredOwners, databaseOwner } = resolvePersistedOwners(
      candidatePath,
      registeredDatabases,
      isSameDatabasePath,
      params.options,
    );
    return {
      effectiveOwner:
        registeredOwners.length === 1
          ? registeredOwners[0]
          : registeredOwners.length === 0
            ? databaseOwner
            : undefined,
      registeredOwners,
    };
  };
  const { registeredOwners: registeredUnsuffixedOwners, effectiveOwner: persistedUnsuffixedOwner } =
    resolvePersistedOwner(unsuffixedPath);
  const resolveSuffixedTarget = (ownerAgentId: string) => {
    const prefix = `${sqliteBaseName}.${ownerAgentId}`;
    const occupiedIndexes = new Set<number>();
    for (const registered of registeredDatabases) {
      if (!isSameDatabasePath(path.dirname(registered.path), sessionsDir)) {
        continue;
      }
      const index = parseSqliteTargetSuffixIndex(path.basename(registered.path), prefix);
      if (index !== undefined) {
        occupiedIndexes.add(index);
      }
    }
    try {
      for (const fileName of readdirSync(sessionsDir)) {
        const index = parseSqliteTargetSuffixIndex(fileName, prefix);
        if (index !== undefined) {
          occupiedIndexes.add(index);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        params.options.onReadError?.(error);
        throw error;
      }
      // A missing target directory has no occupied on-disk suffixes.
    }
    const candidatePathAt = (index: number) =>
      path.join(sessionsDir, index === 1 ? `${prefix}.sqlite` : `${prefix}.${index}.sqlite`);
    const sortedOccupiedIndexes = [...occupiedIndexes].toSorted((left, right) => left - right);
    for (const index of sortedOccupiedIndexes) {
      const candidatePath = candidatePathAt(index);
      if (resolvePersistedOwner(candidatePath).effectiveOwner === ownerAgentId) {
        return { owned: true, path: candidatePath };
      }
    }
    let firstMissingIndex = 1;
    for (const index of sortedOccupiedIndexes) {
      if (index === firstMissingIndex) {
        firstMissingIndex += 1;
      } else if (index > firstMissingIndex) {
        break;
      }
    }
    for (let index = firstMissingIndex; ; index += 1) {
      const candidatePath = candidatePathAt(index);
      const candidateOwner = resolvePersistedOwner(candidatePath);
      if (candidateOwner.effectiveOwner === ownerAgentId) {
        return { owned: true, path: candidatePath };
      }
      if (
        candidateOwner.registeredOwners.length === 0 &&
        !hasFilesystemEntry(candidatePath, params.options.onReadError)
      ) {
        return { owned: false, path: candidatePath };
      }
    }
  };
  const defaultSuffixedTarget = resolveSuffixedTarget(defaultAgentId);
  const agentSuffixedTarget =
    agentId === defaultAgentId ? defaultSuffixedTarget : resolveSuffixedTarget(agentId);
  const defaultOwnsSuffixedPath = defaultSuffixedTarget.owned;
  const agentOwnsSuffixedPath = agentSuffixedTarget.owned;
  const unsuffixedAvailable =
    registeredUnsuffixedOwners.length === 0 &&
    !hasFilesystemEntry(unsuffixedPath, params.options.onReadError);
  const fallbackUnsuffixedOwner =
    persistedUnsuffixedOwner || defaultOwnsSuffixedPath || !unsuffixedAvailable
      ? undefined
      : defaultAgentId;
  const unsuffixedOwnerAgentId = persistedUnsuffixedOwner ?? fallbackUnsuffixedOwner;
  const useUnsuffixedPath =
    agentId === persistedUnsuffixedOwner ||
    (!agentOwnsSuffixedPath && agentId === fallbackUnsuffixedOwner);
  const ownerSource = persistedUnsuffixedOwner
    ? registeredUnsuffixedOwners.length === 1
      ? "database-registry"
      : "database-path"
    : defaultOwnsSuffixedPath
      ? "registered-suffixed"
      : registeredUnsuffixedOwners.length > 1
        ? "ambiguous-registry"
        : !unsuffixedAvailable
          ? "occupied-unsuffixed"
          : "configured-default";
  // Fixed-store precedence is: persisted unsuffixed owner, the agent's own persisted suffix,
  // configured-default unsuffixed ownership, then a new suffix. Filenames never infer ownership.
  // This keeps promotions stable and guarantees one physical SQLite target per agent.
  return {
    agentId,
    path: useUnsuffixedPath ? unsuffixedPath : agentSuffixedTarget.path,
    ownerSource,
    ...(unsuffixedOwnerAgentId ? { unsuffixedOwnerAgentId } : {}),
  };
}

/** Resolves the SQLite database target that owns a legacy session store path. */
export function resolveSqliteTargetFromSessionStorePath(
  storePath: string,
  options: ResolveSqliteStoreTargetOptions = {},
): ResolvedSqliteStoreTarget {
  const unsuffixedTarget = resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath);
  const requestedAgentId = options.agentId ? normalizeAgentId(options.agentId) : undefined;
  if (
    requestedAgentId &&
    isIncognitoOpenClawAgentSqlitePath(unsuffixedTarget.path, {
      agentId: requestedAgentId,
      env: options.env,
    })
  ) {
    return { agentId: requestedAgentId, path: unsuffixedTarget.path };
  }
  if (unsuffixedTarget.agentId) {
    // Never redirect a logical sessions.json locator. An explicit historical SQLite
    // file must agree with both the registry and its own schema before admission.
    if (
      requestedAgentId &&
      needsNativeOwnerCheck(storePath, unsuffixedTarget.agentId, requestedAgentId)
    ) {
      const { registeredOwners } = resolvePersistedOwners(
        unsuffixedTarget.path,
        readSessionStoreRegistryRows(options.registeredDatabases, options.env, options.onReadError),
        options.isSameDatabasePath ?? createOpenClawAgentDatabasePathMatcher(),
        options,
      );
      if (
        registeredOwners.length === 1 &&
        registeredOwners[0] === requestedAgentId &&
        resolveDatabaseOwner(unsuffixedTarget.path, options.readCandidates, options.onReadError) ===
          requestedAgentId
      ) {
        return { agentId: requestedAgentId, path: unsuffixedTarget.path };
      }
    }
    return unsuffixedTarget;
  }
  if (unsuffixedTarget.shared) {
    const registeredDatabases = readSessionStoreRegistryRows(
      options.registeredDatabases,
      options.env,
      options.onReadError,
    );
    const { registeredOwners, databaseOwner } = resolvePersistedOwners(
      unsuffixedTarget.path,
      registeredDatabases,
      options.isSameDatabasePath ?? createOpenClawAgentDatabasePathMatcher(),
      options,
    );
    const configuredDefaultAgentId = normalizeAgentId(
      options.defaultAgentId ?? LEGACY_IMPLICIT_AGENT_ID,
    );
    const ownerAgentId =
      (registeredOwners.length === 1 ? registeredOwners[0] : undefined) ??
      databaseOwner ??
      configuredDefaultAgentId;
    return {
      agentId: ownerAgentId,
      path: unsuffixedTarget.path,
      // Exact locators are shared session stores: scoped keys partition rows inside one file.
      // The physical schema owner must never turn the first caller into the store's sole owner.
      shared: true,
      ownerSource:
        registeredOwners.length === 1
          ? "database-registry"
          : databaseOwner
            ? "database-path"
            : registeredOwners.length > 1
              ? "ambiguous-registry"
              : "configured-default",
    };
  }
  return resolveCustomStoreSqlitePath({ unsuffixedPath: unsuffixedTarget.path, options });
}

/** Lists durable owners recorded in the fixed store's bounded SQLite sibling family. */
export function listDurableSqliteTargetOwnersForSessionStorePath(storePath: string): string[] {
  const owners = new Set<string>();
  for (const candidatePath of listSqliteTargetCandidatePathsForSessionStorePath(storePath)) {
    const owner = resolveDatabaseOwner(candidatePath);
    if (owner) {
      owners.add(owner);
    }
  }
  return [...owners];
}

/** Lists the logical store's unsuffixed target plus durable owned partitions. */
export function listDurableSqliteTargetPathsForSessionStorePath(storePath: string): string[] {
  const candidates = listSqliteTargetCandidatePathsForSessionStorePath(storePath);
  return candidates.filter(
    (candidatePath, index) => index === 0 || resolveDatabaseOwner(candidatePath) !== undefined,
  );
}
