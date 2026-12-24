import { createAgentDatabaseOwnerIndex } from "../../state/agent-database-path-discovery.js";
import { createOpenClawAgentDatabasePathMatcher } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import {
  readSessionStoreRegistryRows,
  resolveSqliteTargetFromSessionStorePath,
  type SessionStoreRegistryRead,
} from "./session-sqlite-target.js";
import { listConfiguredSessionStoreAgentIds } from "./targets-configured-agents.js";
import { resolveConfiguredAgentDatabaseTargets, type SessionStoreTarget } from "./targets.js";

export function createFormerDirectoryDatabaseMatcher(
  env: NodeJS.ProcessEnv,
  cfg: OpenClawConfig,
): (sqlitePath: string) => boolean {
  const resolveFormerDirectoryOwner = createFormerDirectoryOwnerResolver(env, cfg, undefined);
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  let configuredPaths: string[] | undefined;
  return (sqlitePath) => {
    const { agentId } = resolveUnsuffixedSqliteTargetFromSessionStorePath(sqlitePath);
    if (!agentId || !resolveFormerDirectoryOwner({ agentId, storePath: sqlitePath }, sqlitePath)) {
      return false;
    }
    configuredPaths ??= resolveConfiguredAgentDatabaseTargets(cfg, { env }).map(
      (target) => target.path,
    );
    return !configuredPaths.some((configured) => isSameDatabasePath(configured, sqlitePath));
  };
}

export function createFormerDirectoryOwnerResolver(
  env: NodeJS.ProcessEnv,
  cfg: OpenClawConfig,
  registry: SessionStoreRegistryRead | undefined,
) {
  const configured = new Set(listConfiguredSessionStoreAgentIds(cfg));
  let ownerForPath: ReturnType<typeof createAgentDatabaseOwnerIndex> | undefined;
  return (target: SessionStoreTarget, sqlitePath: string): string | undefined => {
    if (
      configured.has(target.agentId) ||
      resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).agentId !== target.agentId
    ) {
      return undefined;
    }
    ownerForPath ??= createAgentDatabaseOwnerIndex(readSessionStoreRegistryRows(registry, env));
    const agentId = ownerForPath(sqlitePath);
    if (!agentId || agentId === target.agentId) {
      return undefined;
    }
    const verified = resolveSqliteTargetFromSessionStorePath(sqlitePath, {
      agentId,
      env,
      registeredDatabases: [{ agentId, path: sqlitePath }],
    });
    return verified.agentId === agentId ? agentId : undefined;
  };
}
