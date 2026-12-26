// Lifecycle commit tracking that schedules disk-budget maintenance after committed writes.
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runWithSessionControllerCleanup } from "../../sessions/session-controller.cleanup-context.js";
import {
  deferOpenClawAgentPostCommitPublication,
  type OpenClawAgentDatabase,
  type OpenClawAgentDatabaseOptions,
} from "../../state/openclaw-agent-db.js";
import { finishDeletedSessionState } from "./session-deleted-state.js";
import { kickSessionHistoryDiskBudgetMaintenance } from "./session-history-eviction.js";

export type DetachedSessionStates = {
  databaseOptions: OpenClawAgentDatabaseOptions;
  sessionIds: Set<string>;
  background?: boolean;
  failed?: true;
};

async function finishDetachedSessionStates(detached: DetachedSessionStates): Promise<void> {
  for (const sessionId of detached.sessionIds) {
    await finishDeletedSessionState(detached.databaseOptions, { sessionId }).catch(
      (error: unknown) => {
        detached.failed = true;
        createSubsystemLogger("session-sqlite").warn(
          `deleted session cleanup stopped early; it finishes after the next restart: ${String(error)}`,
        );
      },
    );
  }
}

export async function withCommittedHistoryMaintenance<T>(
  { agentId, env, storePath }: { agentId?: string; env?: NodeJS.ProcessEnv; storePath: string },
  run: (
    recordCommit: (database: OpenClawAgentDatabase) => void,
    markCommitted: () => void,
  ) => Promise<T>,
  options: { scheduleNext?: boolean; detached?: DetachedSessionStates } = {},
): Promise<T> {
  let committed = false;
  try {
    return await run(
      (database) => {
        deferOpenClawAgentPostCommitPublication(database, () => {
          committed = true;
        });
      },
      () => {
        committed = true;
      },
    );
  } finally {
    // A partial commit still needs maintenance, but only after archive publication and
    // lifecycle-owner cleanup finish. Rejected preparation or rollback creates no pressure.
    const finish = async () => {
      if (options.detached) {
        await finishDetachedSessionStates(options.detached);
      }
      if (committed && options.scheduleNext !== false) {
        kickSessionHistoryDiskBudgetMaintenance({ agentId, env, storePath, force: true });
      }
    };
    if (options.detached?.background && options.detached.sessionIds.size > 0) {
      void runWithSessionControllerCleanup(finish).catch((error: unknown) =>
        createSubsystemLogger("session-sqlite").warn(
          `background history cleanup failed: ${String(error)}`,
        ),
      );
    } else {
      await finish();
    }
  }
}
