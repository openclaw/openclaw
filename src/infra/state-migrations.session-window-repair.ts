import { assertAgentDatabaseMaintenanceAuthority } from "../state/openclaw-agent-db-maintenance-authority.js";
import { withAgentDatabaseMaintenanceLease } from "../state/openclaw-agent-db-maintenance-lease.js";
import { assertOpenClawAgentDatabaseOwner } from "../state/openclaw-agent-db-maintenance.js";
import { repairSessionWindowOrphans } from "../state/openclaw-agent-session-window-repair.js";
import { openNodeSqliteDatabase } from "./node-sqlite.js";
import type { AgentDatabaseMigrationTarget } from "./state-migrations.media-persistence-targets.js";

export async function repairDoctorSessionWindowsBeforeMigration(params: {
  env: NodeJS.ProcessEnv;
  targets: readonly AgentDatabaseMigrationTarget[];
  fullCheck: boolean;
}): Promise<string[]> {
  return withAgentDatabaseMaintenanceLease(
    { env: params.env, schemaPolicy: "existing", processBound: true },
    async (maintenance) => {
      const changes: string[] = [];
      for (const target of params.targets) {
        assertAgentDatabaseMaintenanceAuthority(maintenance);
        using database = openNodeSqliteDatabase(target.path);
        changes.push(
          ...repairSessionWindowOrphans(
            database,
            target.path,
            () => {
              assertAgentDatabaseMaintenanceAuthority(maintenance);
              assertOpenClawAgentDatabaseOwner(database, {
                agentId: target.agentId,
                pathname: target.path,
              });
            },
            params.fullCheck,
          ),
        );
      }
      return changes;
    },
  );
}
