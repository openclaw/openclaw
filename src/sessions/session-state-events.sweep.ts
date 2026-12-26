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
  options: OpenClawStateDatabaseOptions & {
    now?: number;
    signal?: AbortSignal;
    trackDeferredSweep?: (run: () => Promise<void>) => Promise<void>;
  } = {},
): Promise<void> {
  const reportFailure = (error: unknown) => {
    if (!options.signal?.aborted) {
      log.warn(`failed to sweep session state notices: ${String(error)}`);
    }
  };
  try {
    const context = captureOpenClawStateWorkerContext(options);
    const assertCurrent = () => {
      options.signal?.throwIfAborted();
      context.admission.assertCurrent();
    };
    assertCurrent();
    const now = options.now ?? Date.now();
    const pendingNotices = await executeExistingOpenClawStateRead(
      { path: context.admission.databasePath, env: context.initializationEnvironment },
      { type: "sessionState.pendingNotices", input: undefined },
      { context },
    );
    assertCurrent();
    const publish = async (cursors: SessionStateSweepAddress[]) => {
      if (cursors.length === 0) {
        return;
      }
      await runSessionWatchOperation(
        context,
        async (scope) => {
          const notices = await scope.execute({
            type: "sessionState.sweep",
            input: { cursors, now },
          });
          assertCurrent();
          for (const notice of notices) {
            enqueueSessionStateNotice({ ...notice, queueOnly: true });
          }
        },
        assertCurrent,
      );
    };
    const watchers = groupRecords(
      pendingNotices?.cursors ?? [],
      (cursor) => cursor.watcherSessionKey,
    );
    const cursors: SessionStateSweepAddress[] = [];
    const deferred = new Map<
      string,
      Array<{
        read: () => Promise<boolean>;
        addresses: SessionStateSweepAddress[];
      }>
    >();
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
      const read = () =>
        withSessionEntryReadOnlyInWorker(input, assertCurrent, async (result) => {
          if (!result.ok && isInspectionPending(result.error)) {
            throw result.error;
          }
          return result.ok && Boolean(result.value);
        });
      try {
        if (await read()) {
          cursors.push(...addresses);
        }
      } catch (error) {
        if (!isInspectionPending(error)) {
          throw error;
        }
        const agentId = error.refusal.agentId;
        const pending = deferred.get(agentId) ?? [];
        pending.push({ read, addresses });
        deferred.set(agentId, pending);
      }
    }
    await publish(cursors);
    const finishSweep = async () => {
      await Promise.all(
        [...deferred].map(async ([agentId, pendingWatchers]) => {
          try {
            assertCurrent();
            await waitForAgentDatabasePreparation(agentId, {
              env: context.initializationEnvironment,
              signal: options.signal,
            });
            assertCurrent();
            const recoveredCursors: SessionStateSweepAddress[] = [];
            for (const { read, addresses } of pendingWatchers) {
              if (await read()) {
                recoveredCursors.push(...addresses);
              }
            }
            await publish(recoveredCursors);
          } catch (error) {
            reportFailure(error);
          }
        }),
      );
      assertCurrent();
      await pruneSessionStateEvents({ context, now, force: true });
    };
    assertCurrent();
    if (deferred.size > 0 && options.trackDeferredSweep) {
      void options.trackDeferredSweep(finishSweep).catch(reportFailure);
    } else {
      await finishSweep();
    }
  } catch (error) {
    reportFailure(error);
  }
}

function isInspectionPending(error: unknown): error is AgentDatabaseAdmissionError {
  return (
    error instanceof AgentDatabaseAdmissionError &&
    error.refusal.code === "agent-database-inspection-pending"
  );
}
