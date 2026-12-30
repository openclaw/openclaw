import fsSync from "node:fs";
import path from "node:path";
import { listGatewayOwnedAgentIds } from "../../agents/agent-roster.js";
import {
  resolveAgentDir,
  resolveConfiguredAgentId,
  resolveDefaultAgentId,
} from "../../agents/agent-scope-config.js";
import { resolveAgentSessionDirsFromAgentsDirSync } from "../../agents/session-dirs.js";
import {
  isValidAgentId,
  LEGACY_IMPLICIT_AGENT_ID,
  normalizeAgentId,
  normalizeAgentIdSelectorStrict,
  normalizeAgentIdStrict,
} from "../../routing/session-key.js";
import {
  AmbiguousAgentDatabaseOwnerError,
  createAgentDatabaseOwnerLookup,
} from "../../state/agent-database-path-discovery.js";
import { listOpenClawRegisteredAgentDatabases } from "../../state/openclaw-agent-db-registry-listing.js";
import {
  createOpenClawAgentDatabasePathMatcher,
  includesOpenClawAgentDatabasePath,
  isSameOpenClawAgentDatabasePath,
} from "../../state/openclaw-agent-db.paths.js";
import { isReservedSystemAgentId } from "../../system-agent/agent-id.js";
import {
  resolveSessionStoreCompatibilityAgentId,
  tryResolveLegacyCompatibilityAgentId,
} from "../legacy.default-agent-owner.js";
import { resolveStateDir } from "../paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveAgentsDirFromSessionStorePath, resolveSessionStorePathCore } from "./paths.js";
import {
  listSqliteTargetCandidatePathsForSessionStorePath,
  resolveUnsuffixedSqliteTargetFromSessionStorePath,
} from "./session-sqlite-target-paths.js";
import {
  readSessionStoreRegistryRows,
  resolveSqliteTargetFromSessionStorePath,
  type SessionStoreRegistryRead,
} from "./session-sqlite-target.js";
import { isPerAgentSessionStoreConfig } from "./session-store-config.js";
import {
  resolvePersistedSessionStoreOwner,
  resolvePersistedSessionStoreOwnerForTarget,
} from "./session-store-owner.js";
import {
  resolveCapturedSessionStorePath,
  type CapturedSessionStorePaths,
  type SessionStoreReadCandidate,
} from "./session-store-read-candidates.js";
import {
  dedupeSessionStoreTargetsBySqliteTarget,
  type SessionStoreTarget,
} from "./targets-collision.js";
import {
  isConfiguredSessionStoreAgentId,
  listConfiguredSessionStoreAgentIds,
} from "./targets-configured-agents.js";
import {
  createRealAgentsRootResolver,
  dedupeTargetsByStorePath,
  isValidatedRecoveryCandidateSessionsDir,
  resolveValidatedDiscoveredStorePathSync,
  shouldSkipDiscoveryError,
  toDiscoveredSessionStoreTarget,
  resolveExplicitSessionStoreTarget,
} from "./targets-path-validation.js";

export {
  isConfiguredSessionStoreAgentId,
  listConfiguredSessionStoreAgentIds,
} from "./targets-configured-agents.js";
export type { SessionStoreTarget } from "./targets-collision.js";
export { dedupeSessionStoreTargetsBySqliteTarget } from "./targets-collision.js";
export { resolveSessionStoreCompatibilityAgentId } from "../legacy.default-agent-owner.js";
export { isPerAgentSessionStoreConfig } from "./session-store-config.js";

export type SessionStoreSelectionOptions = {
  store?: string;
  agent?: string;
  allAgents?: boolean;
};

type DatabasePathMatcher = (left: string, right: string) => boolean;

export type SessionStoreTargetReadOptions = {
  env?: NodeJS.ProcessEnv;
  isSameDatabasePath?: DatabasePathMatcher;
  registeredDatabases?: SessionStoreRegistryRead;
  readCandidates?: readonly SessionStoreReadCandidate[];
  readPaths?: CapturedSessionStorePaths;
  excludeTarget?: (target: SessionStoreTarget) => boolean;
};

export function resolveConfiguredSessionStoreTargets(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  readPaths?: CapturedSessionStorePaths,
): SessionStoreTarget[] {
  return listConfiguredSessionStoreAgentIds(cfg).map((agentId) => ({
    agentId,
    storePath: resolveCapturedSessionStorePath(cfg.session?.store, agentId, env, readPaths),
  }));
}

type ConfiguredDatabase = { agentId: string; path: string };

export function createFormerSessionDatabaseLookup(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registeredDatabases?: SessionStoreRegistryRead,
) {
  const configured = new Set(listConfiguredSessionStoreAgentIds(cfg));
  const physicalKey = createOpenClawAgentDatabasePathMatcher().createIndex();
  let claims: Set<string> | undefined;
  let lookup: ReturnType<typeof createAgentDatabaseOwnerLookup> | undefined;
  return (target: SessionStoreTarget) => {
    if (
      configured.has(target.agentId) ||
      target.agentId === LEGACY_IMPLICIT_AGENT_ID ||
      isReservedSystemAgentId(target.agentId)
    ) {
      return;
    }
    const native = resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath);
    if (native.agentId !== target.agentId) {
      return;
    }
    claims ??= new Set(
      Array.from(resolveConfiguredAgentDatabaseOwners(cfg, env, false).keys(), physicalKey),
    );
    if (claims.has(physicalKey(native.path))) {
      return;
    }
    lookup ??= createAgentDatabaseOwnerLookup(
      registeredDatabases
        ? readSessionStoreRegistryRows(registeredDatabases, env)
        : listOpenClawRegisteredAgentDatabases({ env, includeIncompatibleSchemaVersions: true }),
    );
    const owner = lookup(native.path);
    if (owner && owner !== target.agentId && !isReservedSystemAgentId(owner)) {
      return { agentId: owner, storePath: native.path };
    }
    return undefined;
  };
}

export function createStartupSessionDatabaseExclusion(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registeredDatabases?: SessionStoreRegistryRead,
  warn?: (message: string) => void,
) {
  const former = createFormerSessionDatabaseLookup(cfg, env, registeredDatabases);
  return (target: SessionStoreTarget) => {
    try {
      return Boolean(former(target));
    } catch (error) {
      if (
        !(error instanceof AmbiguousAgentDatabaseOwnerError) &&
        !shouldSkipDiscoveryError(error)
      ) {
        throw error;
      }
      warn?.(
        `session: ${String(error)}. Skipping this database; verify the registered owners before running Doctor.`,
      );
      return true;
    }
  };
}

function selectConfiguredSessionStoreTargets(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  params: SessionStoreTargetReadOptions & {
    diagnostics?: string[];
    configuredDatabases?: ConfiguredDatabase[];
  },
) {
  const defaultAgentId = resolveSessionStoreCompatibilityAgentId(cfg);
  const targets = resolveConfiguredSessionStoreTargets(cfg, env, params.readPaths).filter(
    (target) => !params.excludeTarget?.(target),
  );
  return dedupeSessionStoreTargetsBySqliteTarget(targets, {
    defaultAgentId,
    onResolvedTarget: (_target, physical) =>
      params.configuredDatabases?.push({ agentId: physical.agentId, path: physical.storePath }),
    env,
    registeredDatabases: params.registeredDatabases,
    readCandidates: params.readCandidates,
    ...(params.diagnostics
      ? { onDiagnostic: (diagnostic) => params.diagnostics?.push(diagnostic.message) }
      : {}),
  });
}

function resolveSessionStoreDiscoveryState(
  cfg: OpenClawConfig,
  params: SessionStoreTargetReadOptions & {
    agentIds?: ReadonlySet<string>;
    fixedStoreAgentIds?: ReadonlySet<string>;
    configuredDatabases?: ConfiguredDatabase[];
  },
): {
  configuredTargets: SessionStoreTarget[];
  agentsRoots: string[];
} {
  const env = params.env ?? process.env;
  const agentIds = params.agentIds;
  const configuredTargets = agentIds
    ? resolveConfiguredSessionStoreTargets(cfg, env, params.readPaths)
    : selectConfiguredSessionStoreTargets(cfg, env, params);
  if (params.configuredDatabases) {
    for (const agentId of listGatewayOwnedAgentIds(cfg)) {
      params.configuredDatabases.push({
        agentId,
        path: nativeAgentDatabasePath(cfg, agentId, env),
      });
    }
  }
  if (!isPerAgentSessionStoreConfig(cfg.session?.store)) {
    for (const agentId of params.fixedStoreAgentIds ?? []) {
      if (!isConfiguredSessionStoreAgentId(cfg, agentId)) {
        configuredTargets.push({
          agentId,
          storePath: resolveCapturedSessionStorePath(
            cfg.session?.store,
            agentId,
            env,
            params.readPaths,
          ),
        });
      }
    }
  }
  const agentsRoots = new Set<string>();
  for (const target of configuredTargets) {
    const agentsDir = resolveAgentsDirFromSessionStorePath(target.storePath);
    if (agentsDir) {
      agentsRoots.add(agentsDir);
    }
  }
  agentsRoots.add(path.join(resolveStateDir(env), "agents"));
  return {
    configuredTargets: agentIds
      ? configuredTargets.filter((target) => agentIds.has(target.agentId))
      : configuredTargets,
    agentsRoots: [...agentsRoots],
  };
}

export function resolveAllAgentSessionStoreTargetsSync(
  cfg: OpenClawConfig,
  params: {
    env?: NodeJS.ProcessEnv;
    agentIds?: ReadonlySet<string>;
    fixedStoreAgentIds?: ReadonlySet<string>;
    requireComplete?: boolean;
    configuredDatabases?: ConfiguredDatabase[];
    onLegacyOnlyTarget?: (target: SessionStoreTarget) => void;
    registeredDatabases?: SessionStoreRegistryRead;
    readCandidates?: readonly SessionStoreReadCandidate[];
    readPaths?: CapturedSessionStorePaths;
    onResolvedTarget?: (selected: SessionStoreTarget, physical: SessionStoreTarget) => void;
    excludeTarget?: SessionStoreTargetReadOptions["excludeTarget"];
  } = {},
): SessionStoreTarget[] {
  return resolveAllAgentSessionStoreTargets(cfg, params, false);
}

export function resolveAllAgentSessionStoreCandidateTargetsSync(
  cfg: OpenClawConfig,
  params: {
    env?: NodeJS.ProcessEnv;
    registeredDatabases?: SessionStoreRegistryRead;
  } = {},
): SessionStoreTarget[] {
  return resolveAllAgentSessionStoreTargets(
    cfg,
    { env: params.env, registeredDatabases: params.registeredDatabases },
    true,
  );
}

function resolveAllAgentSessionStoreTargets(
  cfg: OpenClawConfig,
  params: NonNullable<Parameters<typeof resolveAllAgentSessionStoreTargetsSync>[1]>,
  recoveryCandidates: boolean,
): SessionStoreTarget[] {
  const env = params.env ?? process.env;
  const { configuredTargets, agentsRoots } = resolveSessionStoreDiscoveryState(cfg, {
    env,
    registeredDatabases: params.registeredDatabases,
    readCandidates: params.readCandidates,
    readPaths: params.readPaths,
    agentIds: params.agentIds,
    fixedStoreAgentIds: params.fixedStoreAgentIds,
    configuredDatabases: params.configuredDatabases,
    excludeTarget: params.excludeTarget,
  });
  const getRealAgentsRoot = createRealAgentsRootResolver(params.requireComplete);
  const validatedConfiguredTargets = configuredTargets.flatMap((target) => {
    if (params.excludeTarget?.(target)) {
      return [];
    }
    const agentsRoot = resolveAgentsDirFromSessionStorePath(target.storePath);
    if (!agentsRoot || (recoveryCandidates && !fsSync.existsSync(agentsRoot))) {
      return [target];
    }
    const realAgentsRoot = getRealAgentsRoot(agentsRoot);
    if (!realAgentsRoot) {
      return [];
    }
    if (recoveryCandidates) {
      return isValidatedRecoveryCandidateSessionsDir({
        allowMissingAgentDir: true,
        realAgentsRoot,
        sessionsDir: path.dirname(target.storePath),
      })
        ? [target]
        : [];
    }
    const validatedStorePath = resolveValidatedDiscoveredStorePathSync({
      sessionsDir: path.dirname(target.storePath),
      requireComplete: params.requireComplete,
      agentsRoot,
      realAgentsRoot,
    });
    return validatedStorePath ? [{ ...target, storePath: validatedStorePath }] : [];
  });
  let nativeOwners: ReadonlyMap<string, string | undefined> | undefined;
  const discoveredTargets = agentsRoots.flatMap((agentsDir) => {
    try {
      const realAgentsRoot = getRealAgentsRoot(agentsDir);
      if (!realAgentsRoot) {
        return [];
      }
      return resolveAgentSessionDirsFromAgentsDirSync(agentsDir).flatMap((sessionsDir) => {
        const discovered = toDiscoveredSessionStoreTarget(
          sessionsDir,
          path.join(sessionsDir, "sessions.json"),
        );
        if (
          !discovered ||
          (params.agentIds && !params.agentIds.has(discovered.agentId)) ||
          params.excludeTarget?.(discovered)
        ) {
          return [];
        }
        const valid = recoveryCandidates
          ? isValidatedRecoveryCandidateSessionsDir({ realAgentsRoot, sessionsDir })
          : resolveValidatedDiscoveredStorePathSync({
              sessionsDir,
              requireComplete: params.requireComplete,
              agentsRoot: agentsDir,
              realAgentsRoot,
            });
        if (!valid) {
          return [];
        }
        if (!recoveryCandidates) {
          nativeOwners ??= resolveConfiguredAgentDatabaseOwners(cfg, env, false);
          const database = resolveUnsuffixedSqliteTargetFromSessionStorePath(discovered.storePath);
          const nativeOwner = nativeOwners.get(database.path);
          if (nativeOwner && nativeOwner !== discovered.agentId) {
            params.onLegacyOnlyTarget?.(discovered);
            return [];
          }
        }
        return [discovered];
      });
    } catch (err) {
      if (shouldSkipDiscoveryError(err, params.requireComplete)) {
        return [];
      }
      throw err;
    }
  });
  return dedupeSessionStoreTargetsBySqliteTarget(
    [...validatedConfiguredTargets, ...discoveredTargets],
    {
      defaultAgentId: resolveSessionStoreCompatibilityAgentId(cfg),
      env,
      onResolvedTarget: params.onResolvedTarget,
      registeredDatabases: params.registeredDatabases,
      readCandidates: params.readCandidates,
    },
  );
}

export type ExistingAgentSessionStoreTargetResolver = (
  agentId: string,
  excludeStorePath?: string,
) => SessionStoreTarget[];

export function resolveAgentSessionStoreTargetsSync(
  cfg: OpenClawConfig,
  agentId: string,
  params: Pick<SessionStoreTargetReadOptions, "env" | "registeredDatabases" | "excludeTarget"> = {},
): SessionStoreTarget[] {
  return resolveAgentSessionStoreTargets(cfg, agentId, params);
}

export function resolveAgentSessionStoreTargets(
  cfg: OpenClawConfig,
  agentId: string,
  params: SessionStoreTargetReadOptions & { sqliteOnly?: boolean },
): SessionStoreTarget[] {
  const env = params.env ?? process.env;
  const normalized = normalizeAgentIdSelectorStrict(agentId);
  if (!normalized.ok) {
    return [];
  }
  const requested = normalized.value;
  const storePaths = new Set<string>([
    resolveCapturedSessionStorePath(cfg.session?.store, requested, env, params.readPaths),
    resolveCapturedSessionStorePath(
      cfg.session?.store,
      requested,
      env,
      params.readPaths,
      "default",
    ),
  ]);
  const targets: SessionStoreTarget[] = [];
  const getRealAgentsRoot = createRealAgentsRootResolver();

  for (const storePath of storePaths) {
    if (params.excludeTarget?.({ agentId: requested, storePath })) {
      continue;
    }
    const agentsRoot = resolveAgentsDirFromSessionStorePath(storePath);
    if (!agentsRoot) {
      if (params.sqliteOnly) {
        const sqlitePath = resolveSqliteTargetFromSessionStorePath(storePath, {
          agentId: requested,
          env,
          registeredDatabases: params.registeredDatabases,
          readCandidates: params.readCandidates,
        }).path;
        if (!fsSync.existsSync(sqlitePath)) {
          continue;
        }
      }
      targets.push({ agentId: requested, storePath });
      continue;
    }
    const realAgentsRoot = getRealAgentsRoot(agentsRoot);
    if (!realAgentsRoot) {
      continue;
    }
    const validatedStorePath = resolveValidatedDiscoveredStorePathSync({
      sessionsDir: path.dirname(storePath),
      agentsRoot,
      realAgentsRoot,
      sqliteOnly: params.sqliteOnly,
    });
    if (validatedStorePath) {
      targets.push({ agentId: requested, storePath: validatedStorePath });
    }
  }

  if (isConfiguredSessionStoreAgentId(cfg, requested)) {
    return dedupeTargetsByStorePath(targets);
  }

  const { agentsRoots } = resolveSessionStoreDiscoveryState(cfg, { ...params, env });
  for (const agentsDir of agentsRoots) {
    try {
      const realAgentsRoot = getRealAgentsRoot(agentsDir);
      if (!realAgentsRoot) {
        continue;
      }
      for (const sessionsDir of resolveAgentSessionDirsFromAgentsDirSync(agentsDir, (dirName) => {
        const normalizedDir = normalizeAgentIdStrict(dirName);
        return normalizedDir.ok && normalizedDir.value === requested;
      })) {
        const target = toDiscoveredSessionStoreTarget(
          sessionsDir,
          path.join(sessionsDir, "sessions.json"),
        );
        if (!target || params.excludeTarget?.(target)) {
          continue;
        }
        const validatedStorePath = resolveValidatedDiscoveredStorePathSync({
          sessionsDir,
          agentsRoot: agentsDir,
          realAgentsRoot,
          sqliteOnly: params.sqliteOnly,
        });
        if (validatedStorePath) {
          targets.push({ ...target, storePath: validatedStorePath });
        }
      }
    } catch (err) {
      if (shouldSkipDiscoveryError(err)) {
        continue;
      }
      throw err;
    }
  }

  return dedupeTargetsByStorePath(targets);
}

export function resolveConfiguredAgentDatabaseCandidatePaths(
  cfg: OpenClawConfig,
  params: { env: NodeJS.ProcessEnv },
): string[] {
  return resolveConfiguredAgentDatabaseCandidates(cfg, params)
    .configuredAgentDatabaseCandidatePaths;
}

export function resolveConfiguredAgentDatabaseCandidates(
  cfg: OpenClawConfig,
  params: { env: NodeJS.ProcessEnv },
) {
  const nativeAgentDatabaseOwners = resolveConfiguredAgentDatabaseOwners(cfg, params.env, true);
  return {
    configuredAgentDatabaseCandidatePaths: [...nativeAgentDatabaseOwners.keys()],
    nativeAgentDatabaseOwners,
  };
}

function resolveConfiguredAgentDatabaseOwners(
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

export function selectConfiguredAgentDatabaseOwner(
  targets: readonly { agentId: string; path: string }[],
  pathname: string,
  registeredAgentId: string | undefined,
): string | undefined {
  const owners = new Set(
    targets
      .filter((target) => includesOpenClawAgentDatabasePath([target.path], pathname))
      .map((target) => target.agentId),
  );
  if (owners.size > 0) {
    return owners.size === 1 ? [...owners][0] : undefined;
  }
  return registeredAgentId &&
    isValidAgentId(registeredAgentId) &&
    normalizeAgentId(registeredAgentId) === registeredAgentId &&
    !targets.some((target) => target.agentId === registeredAgentId)
    ? registeredAgentId
    : undefined;
}

function nativeAgentDatabasePath(cfg: OpenClawConfig, agentId: string, env: NodeJS.ProcessEnv) {
  return path.join(resolveAgentDir(cfg, agentId, env), "openclaw-agent.sqlite");
}

export function assertAgentDatabaseConfiguration(
  cfg: OpenClawConfig,
  agentId: string,
  paths: readonly string[],
  env: NodeJS.ProcessEnv,
): void {
  if (listGatewayOwnedAgentIds(cfg).includes(agentId)) {
    const nativePath = nativeAgentDatabasePath(cfg, agentId, env);
    if (paths.every((pathname) => pathname === nativePath)) {
      return;
    }
  }
  const targets = resolveConfiguredAgentDatabaseTargets(cfg, { env, agentId });
  if (paths.some((pathname) => !isConfiguredAgentDatabaseTarget(targets, agentId, pathname))) {
    throw new Error(`Agent ${agentId} database configuration changed during startup inspection`);
  }
}

export function resolveConfiguredAgentDatabaseTargets(
  cfg: OpenClawConfig,
  params: {
    env: NodeJS.ProcessEnv;
    registeredDatabases?: SessionStoreRegistryRead;
    agentId?: string;
    nativeAgentIds?: ReadonlySet<string>;
    excludeTarget?: SessionStoreTargetReadOptions["excludeTarget"];
  },
): Array<{ agentId: string; path: string }> {
  const { env } = params;
  let requested: string | undefined;
  if (params.agentId !== undefined) {
    const normalized = normalizeAgentIdSelectorStrict(params.agentId);
    if (!normalized.ok) {
      return [];
    }
    requested = normalized.value;
  }
  const targets = new Map<string, { agentId: string; path: string }>();
  const add = (agentId: string, pathname: string) => {
    if (requested === undefined || agentId === requested) {
      targets.set(`${agentId}\0${pathname}`, { agentId, path: pathname });
    }
  };
  dedupeSessionStoreTargetsBySqliteTarget(
    resolveConfiguredSessionStoreTargets(cfg, env).filter(
      (target) => !params.excludeTarget?.(target),
    ),
    {
      ...params,
      defaultAgentId: resolveSessionStoreCompatibilityAgentId(cfg),
      onResolvedTarget: (_selected, physical) => add(physical.agentId, physical.storePath),
    },
  );
  for (const agentId of listGatewayOwnedAgentIds(cfg)) {
    if (
      (requested === undefined || agentId === requested) &&
      (!params.nativeAgentIds || params.nativeAgentIds.has(agentId))
    ) {
      add(agentId, nativeAgentDatabasePath(cfg, agentId, env));
    }
  }
  return [...targets.values()];
}

export function isConfiguredAgentDatabaseTarget(
  targets: readonly { agentId?: string; path: string }[],
  agentId: string | undefined,
  pathname: string,
): boolean {
  const matchesAgent = (target: { agentId?: string }) =>
    agentId === undefined || target.agentId === undefined || target.agentId === agentId;
  return (
    targets.some((target) => matchesAgent(target) && target.path === pathname) ||
    targets.some(
      (target) =>
        matchesAgent(target) &&
        fsSync.statSync(target.path, { throwIfNoEntry: false }) &&
        fsSync.statSync(pathname, { throwIfNoEntry: false }) &&
        isSameOpenClawAgentDatabasePath(target.path, pathname),
    )
  );
}

function normalizeExplicitAgentId(cfg: OpenClawConfig, requestedAgent: string): string {
  const normalized = normalizeAgentIdSelectorStrict(requestedAgent);
  if (!normalized.ok) {
    return resolveConfiguredAgentId(cfg, requestedAgent);
  }
  return normalized.value;
}

export function resolveSessionStoreTargets(
  cfg: OpenClawConfig,
  opts: SessionStoreSelectionOptions,
  params: SessionStoreTargetReadOptions & { diagnostics?: string[] } = {},
): SessionStoreTarget[] {
  const env = params.env ?? process.env;
  const requestedAgent = opts.agent?.trim();
  if (opts.agent !== undefined && !requestedAgent) {
    throw new Error("--agent must not be blank");
  }
  if (opts.store !== undefined && !opts.store.trim()) {
    throw new Error("--store must not be blank");
  }
  const hasAgent = requestedAgent !== undefined;
  const allAgents = opts.allAgents === true;
  if (hasAgent && allAgents) {
    throw new Error("--agent and --all-agents cannot be used together");
  }
  if (opts.store && allAgents) {
    throw new Error("--store cannot be combined with --all-agents");
  }
  if (opts.store) {
    const persistedStoreOwner = resolvePersistedSessionStoreOwnerForTarget({
      config: cfg,
      sessionKey: "main",
      storePath: opts.store,
      env,
    });
    if (persistedStoreOwner.kind === "retired") {
      throw new Error(`Session store owner is retired: ${persistedStoreOwner.agentId}`);
    }
    const requestedAgentId = requestedAgent
      ? normalizeExplicitAgentId(cfg, requestedAgent)
      : undefined;
    if (
      requestedAgentId &&
      persistedStoreOwner.kind === "configured" &&
      persistedStoreOwner.agentId !== requestedAgentId
    ) {
      throw new Error(
        `Session store belongs to agent "${persistedStoreOwner.agentId}", not requested agent "${requestedAgentId}".`,
      );
    }
    const defaultAgentId =
      requestedAgentId ??
      (persistedStoreOwner.kind === "configured" ? persistedStoreOwner.agentId : undefined) ??
      tryResolveLegacyCompatibilityAgentId(cfg) ??
      resolveDefaultAgentId(cfg);
    if (hasAgent) {
      resolveConfiguredAgentId(cfg, defaultAgentId);
    }
    const target = resolveExplicitSessionStoreTarget({ defaultAgentId, env, store: opts.store });
    if (
      (hasAgent || persistedStoreOwner.kind === "configured") &&
      target.agentId !== defaultAgentId
    ) {
      throw new Error(
        `Session store belongs to agent "${target.agentId}", not requested agent "${defaultAgentId}".`,
      );
    }
    return [target];
  }

  if (allAgents) {
    return selectConfiguredSessionStoreTargets(cfg, env, params);
  }

  if (hasAgent) {
    const requested = normalizeExplicitAgentId(cfg, requestedAgent);
    resolveConfiguredAgentId(cfg, requested);
    return [
      {
        agentId: requested,
        storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: requested, env }),
      },
    ];
  }

  const persistedStoreOwner = resolvePersistedSessionStoreOwner(cfg);
  if (persistedStoreOwner.kind === "retired") {
    throw new Error(`Session store owner is retired: ${persistedStoreOwner.agentId}`);
  }
  const defaultAgentId =
    (persistedStoreOwner.kind === "configured" ? persistedStoreOwner.agentId : undefined) ??
    tryResolveLegacyCompatibilityAgentId(cfg) ??
    resolveDefaultAgentId(cfg);
  return [
    {
      agentId: defaultAgentId,
      storePath: resolveSessionStorePathCore(cfg.session?.store, { agentId: defaultAgentId, env }),
    },
  ];
}
