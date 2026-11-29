import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import { readSourceSidecars } from "../infra/sqlite-readonly-location.js";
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
 * through a read-only index and leaves every other family to the snapshot. Only that newly
 * enabled closed-family read falls back to the snapshot when it fails; every read the base
 * already made in place keeps its own failure.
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
  const sqlite = !getDatabaseEngineInput("agent");
  const sidecars = readSourceSidecars(input.pathname);
  const closedFamilyInPlace =
    sqlite &&
    options.purpose === "maintenance" &&
    options.preserveSourceArtifacts !== true &&
    isLiveStateRead() &&
    !getOpenClawDatabaseMaintenanceScope() &&
    !sidecars.wal &&
    !sidecars.shm &&
    !sidecars.journal;
  const read = inspect(
    {
      ...input,
      allowClosedWal: (options.purpose === "runtime" && isLiveStateRead()) || closedFamilyInPlace,
      preserveSourceArtifacts: options.preserveSourceArtifacts === true && sqlite,
    },
    options.signal,
  );
  if (!closedFamilyInPlace) {
    return await read;
  }
  try {
    return await read;
  } catch {
    options.signal?.throwIfAborted();
    return null;
  }
}
