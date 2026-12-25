import fs from "node:fs";
import path from "node:path";
import { listGatewayOwnedAgentIds } from "../../agents/agent-roster.js";
import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import { hasErrnoCode } from "../../infra/errno.js";
import { isValidAgentId, normalizeAgentId } from "../../routing/session-key.js";
import { agentEngineInput } from "../../state/openclaw-agent-db-engine.js";
import { createOpenClawAgentDatabasePathMatcher } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveSessionStorePathCore } from "./paths.js";
import {
  listSqliteTargetCandidatePathsForSessionStorePath,
  resolveUnsuffixedSqliteTargetFromSessionStorePath,
} from "./session-sqlite-target-paths.js";
import {
  resolveDatabaseOwner,
  resolveSqliteTargetFromSessionStorePath,
} from "./session-sqlite-target.js";
import type { SessionStoreReadCandidate } from "./session-store-read-candidates.js";
import { listConfiguredSessionStoreAgentIds } from "./targets-configured-agents.js";
import { resolveValidatedManagedFilePathSync } from "./targets-path-validation.js";

export type AgentFolderStatus =
  | { kind: "configured"; owner?: string }
  | { kind: "parked"; owner: string }
  | { kind: "broken"; error: unknown }
  | { kind: "unclaimed" };

export function nativeAgentDatabasePath(
  cfg: OpenClawConfig,
  agentId: string,
  env: NodeJS.ProcessEnv,
) {
  return path.join(resolveAgentDir(cfg, agentId, env), "openclaw-agent.sqlite");
}

export function resolveConfiguredAgentDatabaseOwners(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  includeSiblings: boolean,
) {
  const sessionAgentIds = listConfiguredSessionStoreAgentIds(cfg);
  const nativeAgentDatabaseOwners = new Map<string, string | undefined>();
  for (const agentId of sessionAgentIds) {
    const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
    const candidates = includeSiblings
      ? listSqliteTargetCandidatePathsForSessionStorePath(storePath, agentId)
      : [resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).path];
    for (const pathname of candidates) {
      nativeAgentDatabaseOwners.set(pathname, undefined);
    }
  }
  for (const agentId of new Set([...sessionAgentIds, ...listGatewayOwnedAgentIds(cfg)])) {
    const pathname = nativeAgentDatabasePath(cfg, agentId, env);
    nativeAgentDatabaseOwners.set(
      pathname,
      nativeAgentDatabaseOwners.has(pathname) ? undefined : agentId,
    );
  }
  return nativeAgentDatabaseOwners;
}

function indexByPhysicalPath<T>(
  entries: Iterable<readonly [string, T]>,
  merge: (previous: T, next: T) => T,
) {
  const identity = createOpenClawAgentDatabasePathMatcher().createIndex();
  const index = new Map<string, { value: T }>();
  for (const [pathname, value] of entries) {
    if (fs.existsSync(pathname)) {
      const key = identity(pathname);
      const previous = index.get(key);
      index.set(key, { value: previous ? merge(previous.value, value) : value });
    }
  }
  return (pathname: string) =>
    fs.existsSync(pathname) ? index.get(identity(pathname)) : undefined;
}

export function createAgentFolderClassifier(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  let owners: ReadonlyMap<string, string | undefined> | undefined;
  let aliases: ReturnType<typeof indexByPhysicalPath<string | undefined>> | undefined;
  const configured = (pathname: string): { value: string | undefined } | undefined => {
    owners ??= resolveConfiguredAgentDatabaseOwners(cfg, env, false);
    if (owners.has(pathname)) {
      return { value: owners.get(pathname) };
    }
    aliases ??= indexByPhysicalPath(owners, () => undefined);
    return aliases(pathname);
  };
  return {
    configuredOwner: (pathname: string) => configured(pathname)?.value,
    classify(
      pathname: string,
      params: {
        agentId: string;
        agentsRoot: string;
        realAgentsRoot: string;
        readCandidates?: readonly SessionStoreReadCandidate[];
      },
    ): AgentFolderStatus {
      try {
        fs.statSync(pathname);
      } catch (error) {
        if (!hasErrnoCode(error, "ENOENT")) {
          return { kind: "broken", error };
        }
      }
      const claim = configured(pathname);
      if (claim) {
        return { kind: "configured", owner: claim.value };
      }
      if (
        agentEngineInput() ||
        !resolveValidatedManagedFilePathSync({ ...params, filePath: pathname })
      ) {
        return { kind: "unclaimed" };
      }
      const owner = resolveDatabaseOwner(pathname, params.readCandidates);
      return owner && owner !== params.agentId ? { kind: "parked", owner } : { kind: "unclaimed" };
    },
  };
}

export function createAgentDatabaseClaimantLookup(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registeredDatabases: readonly { agentId: string; path: string }[],
) {
  const sessionAgentIds = listConfiguredSessionStoreAgentIds(cfg);
  const claims: Array<readonly [string, readonly string[]]> = [];
  const sessionStores = sessionAgentIds.flatMap((agentId) => {
    const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
    if (!resolveUnsuffixedSqliteTargetFromSessionStorePath(storePath).agentId) {
      return [];
    }
    const target = resolveSqliteTargetFromSessionStorePath(storePath, {
      agentId,
      env,
      registeredDatabases,
    });
    return target.agentId
      ? [{ path: target.path, owner: target.agentId, admitted: target.agentId === agentId }]
      : [];
  });
  const admittedPaths = new Set(
    sessionStores.filter((store) => store.admitted).map((store) => store.path),
  );
  for (const store of sessionStores) {
    if (store.admitted || !admittedPaths.has(store.path)) {
      claims.push([store.path, [store.owner]]);
    }
  }
  for (const agentId of new Set([...sessionAgentIds, ...listGatewayOwnedAgentIds(cfg)])) {
    claims.push([nativeAgentDatabasePath(cfg, agentId, env), [agentId]]);
  }
  const registrations = registeredDatabases
    .filter((entry) => isValidAgentId(entry.agentId))
    .map((entry) => [entry.path, [normalizeAgentId(entry.agentId)]] as const);
  const append = (previous: readonly string[], next: readonly string[]) => [...previous, ...next];
  const configured = indexByPhysicalPath<readonly string[]>(claims, append);
  const registered = indexByPhysicalPath<readonly string[]>(registrations, append);
  return {
    configured: (pathname: string) => configured(pathname)?.value ?? [],
    registered: (pathname: string) => registered(pathname)?.value ?? [],
  };
}
