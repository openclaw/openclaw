import { prepareStartupClientCredentials } from "../commands/startup-client-credentials.js";
import { resolveStateDir } from "../config/state-dir.js";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  backfillMissingAgentDeletionJournalForNodeStartup,
  needsAgentDeletionJournalBackfillForNodeStartup,
} from "../state/agent-deletion-journal-recovery.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import { prepareStateDatabaseInitialization } from "../state/openclaw-state-db-initialization.js";
import { restoreCodexRuntimeFileModes } from "../state/openclaw-state-db-permissions.js";
import { withExistingOpenClawStateDatabaseReadOnly } from "../state/openclaw-state-db-readonly.js";
import { runOpenClawStateWriteTransaction } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";

const log = createSubsystemLogger("node-host/startup-state");

function backfillNodeLocalDeletionJournal(env: NodeJS.ProcessEnv): void {
  if (isStatePostgres()) {
    return;
  }
  const pathname = resolveOpenClawStateSqlitePath(env);
  if (prepareStateDatabaseInitialization(pathname, env).nativeBootstrapEligible !== true) {
    return;
  }
  try {
    const needsBackfill = withExistingOpenClawStateDatabaseReadOnly(
      ({ db }) => needsAgentDeletionJournalBackfillForNodeStartup(db),
      { env },
    );
    if (!needsBackfill) {
      return;
    }
    runOpenClawStateWriteTransaction(
      (database) => backfillMissingAgentDeletionJournalForNodeStartup(database),
      { env },
    );
  } catch (error) {
    log.warn(
      `Failed creating the missing agent deletion journal for node-local state: ${formatErrorMessage(error)}`,
    );
  }
}

export async function ensureNodeHostStateReady(): Promise<void> {
  restoreCodexRuntimeFileModes(resolveStateDir());
  await prepareStartupClientCredentials();
  backfillNodeLocalDeletionJournal(process.env);
}
