import { note } from "../../packages/terminal-core/src/note.js";
import { reclaimColdSessionPlaceholders } from "../config/sessions/session-accessor.sqlite-cold-placeholders.js";
import type { ExistingAgentDatabaseTarget } from "../infra/session-sqlite-migration-readers.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  isOpenClawAgentDatabaseOpen,
} from "../state/openclaw-agent-db.js";
import { runDoctorAgentDatabaseOperationAsync } from "./doctor-agent-database-operation.js";

export async function repairColdSessionPlaceholders(params: {
  apply: boolean;
  env: NodeJS.ProcessEnv;
  targets: readonly ExistingAgentDatabaseTarget[];
}): Promise<{ found: number; repaired: number }> {
  let found = 0;
  let repaired = 0;
  for (const target of params.targets) {
    const scope = { agentId: target.agentId, env: params.env, path: target.sqlitePath };
    const wasOpen = isOpenClawAgentDatabaseOpen(target.sqlitePath);
    try {
      const operation = await runDoctorAgentDatabaseOperationAsync({
        agentId: target.agentId,
        path: target.sqlitePath,
        run: () => reclaimColdSessionPlaceholders(scope, params.apply),
      });
      if (operation.ok) {
        found += operation.value;
        repaired += params.apply ? operation.value : 0;
      }
    } finally {
      if (!wasOpen) {
        await closeOpenClawAgentDatabaseByPathAsync(target.sqlitePath);
      }
    }
  }
  if (found > 0) {
    note(
      [
        `- ${params.apply ? "Removed" : "Found"} ${found} leftover automation or sub-agent session row(s) from an earlier session cleanup, with their cold-stored transcripts.`,
        ...(params.apply ? [] : ['- Run "openclaw doctor --fix" to remove them.']),
      ].join("\n"),
      "Session cleanup",
    );
  }
  return { found, repaired };
}
