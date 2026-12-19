import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { preparePhysicalSessionStorePath } from "../config/sessions/session-store-path.js";
import { prepareSystemEventStorePath } from "../infra/system-event-ownership.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { groupPluginRecords as groupRecords } from "../plugins/record-groups.js";
import { AgentDatabaseAdmissionError } from "../state/agent-database-admission.js";
import { waitForAgentDatabasePreparation } from "../state/agent-database-preparation-context.js";
import { executeExistingOpenClawStateRead } from "../state/openclaw-state-db-readonly.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { runSessionWatchOperation } from "./session-state-events.operation.js";
import { pruneSessionStateEvents } from "./session-state-events.prune.js";
import type { SessionStateSweepAddress } from "./session-state-events.types.js";
import { enqueueSessionStateNotice } from "./session-state-notices.js";

const log = createSubsystemLogger("sessions/state-events");

export async function sweepSessionStateWatchNotices(
  options: OpenClawStateDatabaseOptions & { now?: number; signal?: AbortSignal } = {},
): Promise<void> {
  try {
    const context = captureOpenClawStateWorkerContext(options);
    const assertCurrent = () => {
      options.signal?.throwIfAborted();
      context.admission.assertCurrent();
    };
    assertCurrent();
    const now = options.now ?? Date.now();
    const result = await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.initializationEnvironment },
      { type: "sessionState.pendingNotices", input: undefined },
      { context },
    );
    assertCurrent();
    const watchers = groupRecords(result?.cursors ?? [], (cursor) => cursor.watcherSessionKey);
    const cursors: SessionStateSweepAddress[] = [];
    for (const [sessionKey, addresses] of watchers) {
      const storePath = await prepareSystemEventStorePath(sessionKey);
      const input = {
        sessionKey,
        env: context.initializationEnvironment,
        storePath:
          storePath ??
          (await preparePhysicalSessionStorePath({
            sessionKey,
            env: context.initializationEnvironment,
          })),
      };
      const readWatcher = () =>
        withSessionEntryReadOnlyInWorker(input, assertCurrent, async (read) => {
          if (!read.ok && isInspectionPending(read.error)) {
            throw read.error;
          }
          return read.ok && Boolean(read.value);
        });
      const exists = await readWatcher().catch(async (error: unknown) => {
        if (!isInspectionPending(error)) {
          throw error;
        }
        const preparation = waitForAgentDatabasePreparation(error.refusal.agentId, {
          env: input.env,
          signal: options.signal,
        });
        if (!preparation) {
          throw error;
        }
        await preparation;
        assertCurrent();
        return readWatcher();
      });
      if (exists) {
        cursors.push(...addresses);
      }
    }
    if (cursors.length > 0) {
      await runSessionWatchOperation(
        context,
        async (scope) => {
          const notices = await scope.execute({
            type: "sessionState.sweep",
            input: { cursors, now },
          });
          for (const notice of notices) {
            enqueueSessionStateNotice({ ...notice, queueOnly: true });
          }
        },
        assertCurrent,
      );
    }
    assertCurrent();
    await pruneSessionStateEvents({ context, now, force: true });
  } catch (error) {
    if (!options.signal?.aborted) {
      log.warn(`failed to sweep session state notices: ${String(error)}`);
    }
  }
}

function isInspectionPending(error: unknown): error is AgentDatabaseAdmissionError {
  return (
    error instanceof AgentDatabaseAdmissionError &&
    error.refusal.code === "agent-database-inspection-pending"
  );
}
