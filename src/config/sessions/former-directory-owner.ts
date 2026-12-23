import { createOpenClawAgentDatabasePathMatcher } from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { sharesRecoveryKey } from "./legacy-main-recovery-keys.js";
import { resolveSessionStorePathCore } from "./paths.js";
import { resolveUnsuffixedSqliteTargetFromSessionStorePath } from "./session-sqlite-target-paths.js";
import {
  readSessionStoreRegistryRows,
  resolveSqliteTargetFromSessionStorePath,
  type SessionStoreRegistryRead,
} from "./session-sqlite-target.js";
import { listConfiguredSessionStoreAgentIds } from "./targets-configured-agents.js";
import type { SessionStoreTarget } from "./targets.js";

export function createFormerDirectoryOwnerResolver(
  env: NodeJS.ProcessEnv,
  cfg: OpenClawConfig,
  registry: SessionStoreRegistryRead | undefined,
) {
  const configured = new Set(listConfiguredSessionStoreAgentIds(cfg));
  const isSameDatabasePath = createOpenClawAgentDatabasePathMatcher();
  let rows: ReturnType<typeof readSessionStoreRegistryRows> | undefined;
  return (target: SessionStoreTarget, sqlitePath: string) => {
    if (
      configured.has(target.agentId) ||
      resolveUnsuffixedSqliteTargetFromSessionStorePath(target.storePath).agentId !== target.agentId
    ) {
      return undefined;
    }
    rows ??= readSessionStoreRegistryRows(registry, env);
    const agentId = rows.find((row) => isSameDatabasePath(row.path, sqlitePath))?.agentId;
    if (!agentId || agentId === target.agentId) {
      return undefined;
    }
    const verified = resolveSqliteTargetFromSessionStorePath(sqlitePath, {
      agentId,
      env,
      registeredDatabases: rows,
    });
    if (verified.agentId !== agentId) {
      return undefined;
    }
    const current = resolveSqliteTargetFromSessionStorePath(
      resolveSessionStorePathCore(cfg.session?.store, { agentId, env }),
      { agentId, env, registeredDatabases: rows },
    );
    return {
      agentId,
      sharesRecoveryKey: sharesRecoveryKey({
        agentId,
        env,
        path: sqlitePath,
        otherPaths: [
          current.path,
          ...rows.filter((row) => row.agentId === agentId).map((row) => row.path),
        ].filter((pathname) => !isSameDatabasePath(pathname, sqlitePath)),
      }),
    };
  };
}
