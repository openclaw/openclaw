import fs from "node:fs";
import path from "node:path";
import { readAgentStorePathsFromConfig } from "../config/agent-store-source.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { resolveSqliteDatabaseFilePaths } from "../infra/sqlite-files.js";
import { resolveOpenClawAgentDatabaseDiscoveryPaths } from "./openclaw-agent-db-discovery-paths.js";
import {
  resolveOpenClawStateDirForDatabasePath,
  resolveQuarantineStorePath,
} from "./openclaw-state-db.paths.js";

export type StateDatabaseInitialization = {
  kind: "fresh" | "existing" | "unavailable";
  nativeBootstrapEligible?: true;
};

export function prepareStateDatabaseInitialization(
  pathname: string,
  env: NodeJS.ProcessEnv,
  initializationAgentPaths: readonly string[] = [],
): StateDatabaseInitialization {
  try {
    if (
      resolveSqliteDatabaseFilePaths(resolveQuarantineStorePath(env)).some((file) =>
        fs.lstatSync(file, { throwIfNoEntry: false }),
      )
    ) {
      return { kind: "existing" };
    }
    const stateDir = resolveOpenClawStateDirForDatabasePath(pathname);
    const candidates = new Set([
      ...initializationAgentPaths,
      ...readAgentStorePathsFromConfig(env, stateDir),
    ]);
    const agentsDir = path.join(stateDir, "agents");
    if (fs.lstatSync(agentsDir, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return { kind: "unavailable" };
    }
    let entries: fs.Dirent[] = [];
    try {
      entries = fs.readdirSync(agentsDir, { withFileTypes: true });
    } catch (error) {
      ignoreMissingPath(error);
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) {
        continue;
      }
      const agentDir = path.join(agentsDir, entry.name, "agent");
      if (
        entry.isSymbolicLink() ||
        fs.lstatSync(agentDir, { throwIfNoEntry: false })?.isSymbolicLink()
      ) {
        return { kind: "unavailable" };
      }
      for (const candidate of resolveOpenClawAgentDatabaseDiscoveryPaths({
        agentDir,
        agentId: entry.name,
        env,
      })) {
        candidates.add(candidate);
      }
    }
    for (const candidate of candidates) {
      const family = resolveSqliteDatabaseFilePaths(candidate);
      const main = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (
        (main && (!main.isFile() || main.size > 0)) ||
        family.slice(1).some((file) => fs.lstatSync(file, { throwIfNoEntry: false }))
      ) {
        return { kind: "existing" };
      }
    }
    if (
      resolveSqliteDatabaseFilePaths(pathname).some((file) =>
        fs.lstatSync(file, { throwIfNoEntry: false }),
      )
    ) {
      return { kind: "existing", nativeBootstrapEligible: true };
    }
    return { kind: "fresh" };
  } catch {
    return { kind: "unavailable" };
  }
}
