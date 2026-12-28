import path from "node:path";
import { normalizeAgentId } from "@openclaw/normalization-core/agent-id";
import { listAgentIds } from "../../agents/agent-roster.js";
import { isTruthyEnvValue } from "../../infra/env.js";
import { resolveIdentityPathViaExistingAncestorSync } from "../../infra/path-existence.js";
import { isPathInside } from "../../infra/path-guards.js";
import { listOpenClawRegisteredAgentDatabases } from "../../state/openclaw-agent-db-registry-listing.js";
import { isSameOpenClawAgentDatabasePath } from "../../state/openclaw-agent-db.paths.js";
import { resolveUserPath } from "../../utils.js";
import { resolveStateDir } from "../paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { SessionStoreRegistryRead } from "./session-sqlite-target.js";
import { resolveConfiguredAgentDatabaseCandidatePaths } from "./targets.js";

function isSameReadableDatabase(left: string, right: string) {
  try {
    return isSameOpenClawAgentDatabasePath(left, right);
  } catch {
    return false;
  }
}

function isInsideDirectory(directory: string, pathname: string) {
  if (isPathInside(directory, pathname)) {
    return true;
  }
  try {
    return isPathInside(
      resolveIdentityPathViaExistingAncestorSync(directory),
      resolveIdentityPathViaExistingAncestorSync(pathname),
    );
  } catch {
    return false;
  }
}

export function createHeldFormerDatabaseMatcher(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registered?: SessionStoreRegistryRead,
) {
  const agentIds = new Set(listAgentIds(cfg).map((id) => normalizeAgentId(id)));
  const rows = Array.isArray(registered)
    ? registered
    : listOpenClawRegisteredAgentDatabases({ env, includeIncompatibleSchemaVersions: true });
  const former = rows.filter((row) => {
    const agentDirectory = path.dirname(row.path);
    const folderDirectory = path.dirname(agentDirectory);
    const folder = path.basename(folderDirectory);
    const directory = normalizeAgentId(folder);
    return (
      agentIds.has(row.agentId) &&
      !agentIds.has(directory) &&
      directory !== "main" &&
      path.basename(agentDirectory) === "agent" &&
      path.basename(path.dirname(folderDirectory)) === "agents" &&
      isSameReadableDatabase(
        row.path,
        path.join(resolveStateDir(env), "agents", folder, "agent", "openclaw-agent.sqlite"),
      )
    );
  });
  if (former.length === 0) {
    return () => false;
  }
  const configured = resolveConfiguredAgentDatabaseCandidatePaths(cfg, { env });
  const overrides = ["OPENCLAW_AGENT_DIR", "PI_CODING_AGENT_DIR"].flatMap((name) => {
    const value = env[name]?.trim();
    return value ? [resolveUserPath(value, env)] : [];
  });
  const held = former.filter(
    (row) =>
      !configured.some((pathname) => isSameReadableDatabase(pathname, row.path)) &&
      !overrides.some((directory) => isInsideDirectory(directory, row.path)),
  );
  return (databasePath: string) =>
    held.some((row) => isSameReadableDatabase(row.path, databasePath));
}

export function createUpdateHeldFormerDatabaseMatcher(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
  registered?: SessionStoreRegistryRead,
) {
  return isTruthyEnvValue(env.OPENCLAW_UPDATE_IN_PROGRESS)
    ? createHeldFormerDatabaseMatcher(cfg, env, registered)
    : () => false;
}
