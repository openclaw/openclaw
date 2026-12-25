import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import type { AgentDeletionJournalPurpose } from "./agent-deletion-journal.types.js";
import { isLiveStateRead } from "./artifact-preserving-state-reads.js";
import type { createAgentSchemaInspectionWorker } from "./openclaw-agent-schema-inspection-worker.js";
import type {
  AgentSchemaInspection,
  AgentSchemaInspectionInput,
} from "./openclaw-agent-schema-inspection.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";

export async function inspectAgentSchemaInPlace(
  input: AgentSchemaInspectionInput,
  inspect: ReturnType<typeof createAgentSchemaInspectionWorker>["inspect"],
  options: {
    purpose: AgentDeletionJournalPurpose;
    preserveSourceArtifacts?: boolean;
    signal?: AbortSignal;
  },
): Promise<AgentSchemaInspection | null> {
  const liveMaintenance =
    options.purpose === "maintenance" &&
    isLiveStateRead() &&
    !getOpenClawDatabaseMaintenanceScope();
  return await inspect(
    {
      ...input,
      allowClosedWal: (options.purpose === "runtime" && isLiveStateRead()) || liveMaintenance,
      snapshotAfterClosedWalFailure: liveMaintenance,
      preserveSourceArtifacts:
        options.preserveSourceArtifacts === true && !getDatabaseEngineInput("agent"),
    },
    options.signal,
  );
}
