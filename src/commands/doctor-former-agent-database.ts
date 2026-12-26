import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { listAgentIds } from "../agents/agent-roster.js";
import { resolveStateDir } from "../config/paths.js";
import {
  resolveConfiguredAgentDatabaseCandidatePaths,
  resolveConfiguredAgentDatabaseTargets,
} from "../config/sessions/targets.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { disposeOpenClawAgentDatabaseByPath } from "../state/openclaw-agent-db-disposal.js";
import { withOpenClawAgentDatabaseReadOnly } from "../state/openclaw-agent-db-readonly.js";
import {
  listOpenClawRegisteredAgentDatabases,
  unregisterOpenClawAgentDatabase,
} from "../state/openclaw-agent-db-registry.js";
import { isSameOpenClawAgentDatabasePath } from "../state/openclaw-agent-db.paths.js";
import { getOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import type { DoctorMaintenancePending } from "./doctor-maintenance-pending.js";

const DATABASE_NAME = "openclaw-agent.sqlite";

function moveReceiptKey(pathname: string): string {
  return `doctor.former-agent-database.v1.${sha256Hex(pathname)}`;
}

function findFormerAgentDatabases(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const agentIds = new Set(listAgentIds(cfg));
  const agentsDir = path.join(resolveStateDir(env), "agents");
  const registered = listOpenClawRegisteredAgentDatabases({
    env,
    includeIncompatibleSchemaVersions: true,
  });
  const rows = registered.filter((row) => {
    const directory = path.basename(path.dirname(path.dirname(row.path)));
    return (
      agentIds.has(row.agentId) &&
      directory !== row.agentId &&
      !agentIds.has(directory) &&
      isSameOpenClawAgentDatabasePath(
        row.path,
        path.join(agentsDir, directory, "agent", DATABASE_NAME),
      )
    );
  });
  if (rows.length === 0) {
    return [];
  }
  const configured = [
    ...resolveConfiguredAgentDatabaseCandidatePaths(cfg, { env }),
    ...resolveConfiguredAgentDatabaseTargets(cfg, { env }).map((target) => target.path),
  ];
  return rows.filter((row) => {
    if (configured.some((pathname) => isSameOpenClawAgentDatabasePath(pathname, row.path))) {
      return false;
    }
    if (
      registered.some(
        (other) =>
          other.agentId !== row.agentId && isSameOpenClawAgentDatabasePath(other.path, row.path),
      )
    ) {
      return false;
    }
    return (
      fs.existsSync(row.path) ||
      readConfigMachineState<string>(moveReceiptKey(row.path), { env }) !== undefined
    );
  });
}

function isOwnedBy(row: { agentId: string; path: string }, env: NodeJS.ProcessEnv): boolean {
  try {
    return withOpenClawAgentDatabaseReadOnly(() => true, {
      agentId: row.agentId,
      path: row.path,
      env,
    }).found;
  } catch {
    return false;
  }
}

function parkDatabase(pathname: string, env: NodeJS.ProcessEnv): string {
  const database = openNodeSqliteDatabase(pathname);
  try {
    const mode = database.prepare("PRAGMA journal_mode = DELETE").get();
    if (mode?.journal_mode !== "delete") {
      throw new Error(`Cannot set aside ${pathname}: the database is still in use`);
    }
  } finally {
    database.close();
  }
  const directory = path.dirname(pathname);
  for (let attempt = 1; ; attempt += 1) {
    const suffix = attempt === 1 ? "" : `-${attempt}`;
    const parked = path.join(directory, `openclaw-agent.former${suffix}`);
    if (!fs.existsSync(parked)) {
      writeConfigMachineState(moveReceiptKey(pathname), parked, { env });
      fs.renameSync(pathname, parked);
      return parked;
    }
  }
}

export function checkFormerAgentDatabasesPending(
  cfg: OpenClawConfig,
  env: NodeJS.ProcessEnv,
): DoctorMaintenancePending {
  return findFormerAgentDatabases(cfg, env).length > 0 ? "work" : "none";
}

export async function setAsideFormerAgentDatabases(cfg: OpenClawConfig, env: NodeJS.ProcessEnv) {
  const changes: string[] = [];
  const warnings: string[] = [];
  const former = findFormerAgentDatabases(cfg, env);
  if (former.length === 0) {
    return { changes, warnings };
  }
  const maintenance = getOpenClawDatabaseMaintenanceScope();
  if (!maintenance?.ownsSchemaMaintenance) {
    return { changes, warnings };
  }
  for (const row of former) {
    maintenance.assertAdmission();
    if (fs.existsSync(row.path)) {
      if (!isOwnedBy(row, env)) {
        continue;
      }
      await disposeOpenClawAgentDatabaseByPath(row.path);
      const parked = parkDatabase(row.path, env);
      warnings.push(
        `Set aside former database of agent ${row.agentId}: ${row.path} is now ${parked}. Its chats are not shown; the file is kept unchanged for manual recovery.`,
      );
    }
    unregisterOpenClawAgentDatabase({ agentId: row.agentId, path: row.path, env });
    changes.push(`Removed former database ${row.path} from the agent database registry.`);
  }
  return { changes, warnings };
}
