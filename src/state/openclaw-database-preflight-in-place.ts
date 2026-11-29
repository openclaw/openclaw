import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import type { AgentDeletionJournalPurpose } from "./agent-deletion-journal.types.js";
import { isLiveStateRead } from "./artifact-preserving-state-reads.js";
import type { createAgentSchemaInspectionWorker } from "./openclaw-agent-schema-inspection-worker.js";
import type {
  AgentSchemaInspection,
  AgentSchemaInspectionInput,
} from "./openclaw-agent-schema-inspection.js";
import { getOpenClawDatabaseMaintenanceScope } from "./openclaw-state-db-async-lifecycle.js";

/**
 * Read one agent store's schema from the live file, or return null for the caller's private
 * snapshot. A full copy of a store the serving Gateway keeps writing never stabilizes.
 *
 * Under the Gateway's live-read policy a cleanly closed WAL family (no sidecars) is read in
 * place: one native read transaction adds only the empty sidecars that the Gateway's own
 * startup admission adds moments later. Doctor custody keeps the copy because the child reader
 * cannot borrow offline custody. Explicit artifact preservation reads only a live WAL family
 * through a read-only index and leaves every other family to the snapshot. A maintenance read
 * that fails in place falls back to the snapshot instead of refusing.
 */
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
  const read = inspect(
    {
      ...input,
      allowClosedWal: (options.purpose === "runtime" && isLiveStateRead()) || liveMaintenance,
      preserveSourceArtifacts:
        options.preserveSourceArtifacts === true && !getDatabaseEngineInput("agent"),
    },
    options.signal,
  );
  if (!liveMaintenance) {
    return await read;
  }
  try {
    return await read;
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
}
