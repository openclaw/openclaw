import fs from "node:fs";
import path from "node:path";
import { listGatewayOwnedAgentIds } from "../agents/agent-roster.js";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import { formatCliCommand } from "../cli/command-format.js";
import { loadConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import {
  isLegacySessionRecordOwnedByTarget,
  readLegacySessionStoreEntries,
  shouldFilterLegacySessionRecordsByTarget,
} from "../config/sessions/legacy-store-inspection.js";
import { selectSessionStoreMaintenanceTargets } from "../config/sessions/targets-maintenance.js";
import { shouldSkipDiscoveryError } from "../config/sessions/targets-path-validation.js";
import {
  resolveAgentSessionStoreTargetsSync,
  resolveAllAgentSessionStoreCandidateTargetsSync,
  resolveAllAgentSessionStoreTargetsSync,
  resolveSessionStoreTargets,
  type SessionStoreTarget as ResolvedSessionStoreTarget,
} from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolvePathViaExistingAncestorSync } from "../infra/boundary-path.js";
import { readDeferredPluginSessionImport } from "../infra/deferred-plugin-session-sources.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { isPathInside } from "../infra/path-guards.js";
import type { DoctorSessionSqliteIssue } from "../infra/session-sqlite-migration-issues.js";
import {
  canonicalMigrationFilePath,
  type SessionSqliteMigrationTargetInput,
} from "../infra/session-sqlite-migration-manifest.js";
import {
  projectExistingAgentDatabaseTargets,
  resolveTargetSqlitePath,
} from "../infra/session-sqlite-migration-readers.js";
import {
  hasOrphanedSqliteSidecars,
  resolveSqliteDatabaseFilePaths,
} from "../infra/sqlite-files.js";
import {
  LEGACY_IMPLICIT_AGENT_ID,
  normalizeAgentIdSelectorStrict,
  normalizeAgentIdStrict,
} from "../routing/session-key.js";
import { withExistingOpenClawStateDatabaseCurrentReadOnly } from "../state/openclaw-state-db-readonly.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { backupBulkSessionSources, bulkSessionSources } from "./doctor-session-sqlite-bulk.js";
import type { HistoricalArchiveSources } from "./doctor-session-sqlite-discovery.js";
import { reconcileSessionSqliteMigrationPublications } from "./doctor-session-sqlite-restore.js";
import type {
  DoctorSessionSqliteMode,
  DoctorSessionSqliteOptions,
} from "./doctor-session-sqlite-types.js";
import {
  assertDoctorSqliteMaintenancePathsNotAliased,
  isDestructiveDoctorSessionSqliteMode,
  type DoctorSqliteMaintenanceAuthority,
} from "./doctor-sqlite-maintenance-lock.js";

type SessionStoreTarget = ResolvedSessionStoreTarget & { sqlitePath?: string };

export function resolveSessionMigrationPath(filePath: string, env: NodeJS.ProcessEnv) {
  const state = resolveStateDir(env);
  return isPathInside(state, filePath)
    ? path.join(resolvePathViaExistingAncestorSync(state), path.relative(state, filePath))
    : filePath;
}

function selectImportTargets(
  candidates: SessionStoreTarget[],
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  return selectSessionStoreMaintenanceTargets(
    candidates.map((target) => ({ target, sqlitePath: resolveTargetSqlitePath(target, env) })),
    { cfg, env },
  );
}

export function needsOfflineSessionImport(
  candidates: SessionStoreTarget[],
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
) {
  const targets = selectImportTargets(candidates, cfg, env);
  const pending = new Set(targets.map(({ target }) => target));
  const retained = new Set<string>();
  withExistingOpenClawStateDatabaseCurrentReadOnly(
    ({ db }) => {
      for (const { target, sqlitePath } of targets) {
        const receipt = readDeferredPluginSessionImport({
          database: db,
          target,
          sqlitePath,
          cfg,
          env,
          purpose: "readiness",
        });
        if (receipt) {
          pending.delete(target);
          if (shouldFilterLegacySessionRecordsByTarget(target)) {
            receipt.sources.forEach((source) => retained.add(source.path));
          }
        }
      }
    },
    { env, allowNativeRead: true },
  );
  const shared = new Set(
    [...pending].filter(shouldFilterLegacySessionRecordsByTarget).map((target) => target.storePath),
  );
  for (const storePath of shared) {
    const owners = candidates.filter((owner) => owner.storePath === storePath);
    if (owners.every((owner) => pending.has(owner))) {
      continue;
    }
    const issues: DoctorSessionSqliteIssue[] = [];
    const { entries } = readLegacySessionStoreEntries({ storePath }, issues);
    if (
      !issues.length &&
      entries.length &&
      entries.every(({ sessionKey }) => {
        const matches = owners.filter((owner) =>
          isLegacySessionRecordOwnedByTarget(cfg, owner, sessionKey),
        );
        return matches.length === 1 && !pending.has(matches[0]!);
      })
    ) {
      owners.forEach((owner) => pending.delete(owner));
    }
  }
  return Boolean(bulkSessionSources([...pending], "preflight", retained));
}

export async function prepareDoctorSessionSqliteTargets(
  params: DoctorSessionSqliteOptions & {
    cfg: OpenClawConfig;
    env: NodeJS.ProcessEnv;
    authority?: DoctorSqliteMaintenanceAuthority;
  },
) {
  if (isDestructiveDoctorSessionSqliteMode(params.mode)) {
    const statePath = resolveOpenClawStateSqlitePath(params.env);
    if (hasOrphanedSqliteSidecars(statePath)) {
      throw new Error(
        `OpenClaw state database ${statePath} is unavailable: SQLite sidecars remain without the database. Restore its matching database before retrying Doctor; keep the sidecars intact.`,
      );
    }
  }
  const resolved = resolveDoctorSessionSqliteTargets(params);
  if (isDestructiveDoctorSessionSqliteMode(params.mode)) {
    assertDoctorSessionSqliteTargetsNotAliased({ ...params, ...resolved });
  }
  const repairEntryStates = async (targets: readonly SessionStoreTarget[]) => {
    params.authority?.assertCurrent();
    const { repairLegacySessionEntryStates } = await import("./doctor-session-delivery-state.js");
    return await repairLegacySessionEntryStates({
      apply: true,
      cfg: params.cfg,
      env: params.env,
      authority: params.authority,
      targets: projectExistingAgentDatabaseTargets(targets, params.env, params.cfg),
      deferSchemaRepair: params.mode === "import",
      integrityCheck: params.mode === "import" ? params.integrityCheck : "full",
    });
  };
  let bulkImport = false;
  if (params.mode === "import" && params.invocationPurpose !== "startup") {
    if (
      params.allAgents &&
      params.authority &&
      !isTruthyEnvValue(params.env.OPENCLAW_UPDATE_IN_PROGRESS)
    ) {
      const targets = resolved.targets.map((target) => ({
        ...target,
        storePath: resolveSessionMigrationPath(target.storePath, params.env),
      }));
      const sources = bulkSessionSources(targets, "import");
      if (sources) {
        params.authority.assertCurrent();
        await reconcileSessionSqliteMigrationPublications({
          env: params.env,
          trustedTargets: resolved.targets.map(createMigrationTargetInput),
        });
        await backupBulkSessionSources(sources, targets, params.authority);
        bulkImport = true;
      }
    }
    await repairEntryStates(resolved.targets);
  }
  return { ...resolved, repairEntryStates, bulkImport };
}

export function assertDoctorSessionSqliteTargetsNotAliased(
  params: Pick<DoctorSessionSqliteOptions, "agent" | "allAgents" | "mode" | "store"> & {
    env: NodeJS.ProcessEnv;
    targets: readonly SessionStoreTarget[];
    knownTargets?: readonly SessionStoreTarget[];
  },
): void {
  assertDoctorSqliteMaintenancePathsNotAliased(
    `session SQLite ${params.mode}`,
    resolveDoctorSessionSqliteMaintenancePaths(params.targets),
    resolveDoctorSessionSqliteMaintenanceRoots(params.targets, params.env),
    params.allAgents && params.agent === undefined && !params.store && params.knownTargets
      ? {
          paths: resolveDoctorSessionSqliteMaintenancePaths(params.knownTargets),
          ownershipRoots: resolveDoctorSessionSqliteMaintenanceRoots(
            params.knownTargets,
            params.env,
          ),
        }
      : undefined,
  );
}

export function createMigrationTargetInput(
  target: SessionStoreTarget,
): SessionSqliteMigrationTargetInput {
  return {
    agentId: target.agentId,
    sqlitePath: canonicalMigrationFilePath(resolveTargetSqlitePath(target)),
    storePath: canonicalMigrationFilePath(target.storePath),
  };
}

export function resolveStrictDoctorSessionSqliteStorePath(
  store: string | undefined,
): string | undefined {
  if (store !== undefined && !store.trim()) {
    throw new Error(
      "--session-sqlite-store must not be empty. Supply a store path or omit --session-sqlite-store.",
    );
  }
  return store;
}

export function resolveStrictDoctorSessionSqliteAgentId(
  agent: string | undefined,
): string | undefined {
  if (agent === undefined) {
    return undefined;
  }
  const trimmed = agent.trim();
  if (!trimmed) {
    throw new Error(
      "--session-sqlite-agent must not be empty. Supply an agent ID or omit --session-sqlite-agent.",
    );
  }
  const normalized = normalizeAgentIdSelectorStrict(trimmed);
  if (!normalized.ok) {
    throw new Error(
      `Unknown agent id "${trimmed}". Run ${formatCliCommand("openclaw agents list")} to see configured agents.`,
    );
  }
  return normalized.value;
}

export function resolveDoctorSessionSqliteConfig(
  options: DoctorSessionSqliteOptions,
): OpenClawConfig {
  if (options.cfg) {
    return options.cfg;
  }
  if (!options.store) {
    return loadConfig();
  }
  if (options.agent === undefined) {
    return { agents: { entries: { [LEGACY_IMPLICIT_AGENT_ID]: {} } } };
  }
  const normalized = normalizeAgentIdSelectorStrict(options.agent.trim());
  return normalized.ok
    ? { agents: { entries: { [normalized.value]: {} } } }
    : { agents: { entries: {} } };
}

export function resolveDoctorSessionSqliteMaintenancePaths(
  targets: readonly SessionStoreTarget[],
): string[] {
  return [
    ...new Set(
      targets.flatMap((target) => resolveSqliteDatabaseFilePaths(resolveTargetSqlitePath(target))),
    ),
  ];
}

export function resolveDoctorSessionSqliteMaintenanceRoots(
  targets: readonly SessionStoreTarget[],
  env: NodeJS.ProcessEnv,
): string[] {
  const stateDir = path.resolve(resolveStateDir(env));
  const roots = new Set([stateDir]);
  for (const target of targets) {
    const sqlitePath = resolveTargetSqlitePath(target);
    if (isPathWithin(stateDir, target.storePath) && isPathWithin(stateDir, sqlitePath)) {
      continue;
    }
    const commonRoot = commonPathAncestor(path.dirname(target.storePath), path.dirname(sqlitePath));
    const parentRoot = path.dirname(commonRoot);
    roots.add(parentRoot === path.parse(commonRoot).root ? commonRoot : parentRoot);
  }
  return [...roots];
}

function isPathWithin(rootPath: string, candidatePath: string): boolean {
  return isPathInside(rootPath, path.resolve(candidatePath));
}

function commonPathAncestor(leftPath: string, rightPath: string): string {
  let currentPath = path.resolve(leftPath);
  const resolvedRightPath = path.resolve(rightPath);
  while (!isPathWithin(currentPath, resolvedRightPath)) {
    const parentPath = path.dirname(currentPath);
    if (parentPath === currentPath) {
      return currentPath;
    }
    currentPath = parentPath;
  }
  return currentPath;
}

export function resolveDoctorSessionSqliteTargets(params: {
  allAgents?: boolean;
  agent?: string;
  cfg: OpenClawConfig;
  env: NodeJS.ProcessEnv;
  mode: DoctorSessionSqliteMode;
  store?: string;
}): { targets: SessionStoreTarget[]; knownTargets?: SessionStoreTarget[] } {
  const strictAgentId = resolveStrictDoctorSessionSqliteAgentId(params.agent);
  const store = resolveStrictDoctorSessionSqliteStorePath(params.store);
  if (store !== undefined) {
    return {
      targets: resolveSessionStoreTargets(
        params.cfg,
        { store, agent: params.agent, allAgents: params.allAgents },
        { env: params.env },
      ),
    };
  }
  const discoversHistory =
    params.mode === "dry-run" || params.mode === "import" || params.mode === "validate";
  if (
    params.mode === "restore" ||
    params.mode === "recover" ||
    (discoversHistory && strictAgentId !== undefined)
  ) {
    const sessionCandidates = resolveAllAgentSessionStoreCandidateTargetsSync(params.cfg, {
      env: params.env,
    });
    const candidates =
      params.mode === "recover"
        ? withNativeAgentDatabasePaths(params.cfg, params.env, sessionCandidates)
        : sessionCandidates;
    if (strictAgentId === undefined) {
      return { targets: candidates, knownTargets: candidates };
    }
    return {
      targets: candidates.filter((target) => {
        const candidateNormalized = normalizeAgentIdStrict(target.agentId);
        return candidateNormalized.ok && candidateNormalized.value === strictAgentId;
      }),
      knownTargets: candidates,
    };
  }
  if (params.agent !== undefined) {
    return {
      targets: resolveAgentSessionStoreTargetsSync(params.cfg, params.agent, { env: params.env }),
    };
  }
  if (params.allAgents) {
    const candidates = discoversHistory
      ? resolveAllAgentSessionStoreCandidateTargetsSync(params.cfg, { env: params.env })
      : resolveAllAgentSessionStoreTargetsSync(params.cfg, { env: params.env });
    return {
      targets: selectImportTargets(candidates, params.cfg, params.env).map(({ target }) => target),
      knownTargets: candidates,
    };
  }
  return { targets: resolveSessionStoreTargets(params.cfg, {}, { env: params.env }) };
}

function withNativeAgentDatabasePaths(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  targets: SessionStoreTarget[],
): SessionStoreTarget[] {
  const fileId = (pathname: string) => {
    try {
      const stat = fs.statSync(pathname, { bigint: true, throwIfNoEntry: false });
      return stat && `${stat.dev}:${stat.ino}`;
    } catch {
      return undefined;
    }
  };
  const covered = new Set<string>();
  for (const target of targets) {
    const derived = resolveTargetSqlitePath(target, env);
    covered.add(derived);
    const derivedId = fileId(derived);
    if (derivedId !== undefined) {
      covered.add(derivedId);
    }
  }
  const native = listGatewayOwnedAgentIds(cfg).flatMap((agentId) => {
    const sqlitePath = path.join(resolveAgentDir(cfg, agentId, env), "openclaw-agent.sqlite");
    const nativeId = fileId(sqlitePath);
    return covered.has(sqlitePath) || (nativeId !== undefined && covered.has(nativeId))
      ? []
      : [{ agentId, storePath: sqlitePath, sqlitePath }];
  });
  return [...targets, ...native];
}

export function filterLegacySessionStoreTargets(
  targets: SessionStoreTarget[],
  { mode, invocationPurpose }: DoctorSessionSqliteOptions,
  historicalArchives: HistoricalArchiveSources,
  settledStores: ReadonlySet<string>,
): SessionStoreTarget[] {
  if (mode === "inspect" || mode === "compact" || mode === "restore" || mode === "recover") {
    return targets;
  }
  return targets.filter(({ storePath }) => {
    if (storePath.endsWith(".sqlite")) {
      return false;
    }
    if (
      settledStores.has(storePath) ||
      fs.existsSync(storePath) ||
      historicalArchives.get(canonicalMigrationFilePath(storePath))?.transcripts.length
    ) {
      return true;
    }
    const directory = path.dirname(storePath);
    try {
      return (
        fs.existsSync(directory) &&
        fs.readdirSync(directory).some((file) => file.endsWith(".jsonl"))
      );
    } catch (error) {
      if (invocationPurpose === "startup" && shouldSkipDiscoveryError(error)) {
        return false;
      }
      throw error;
    }
  });
}
