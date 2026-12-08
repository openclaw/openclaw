import { captureSystemEventStoreCurrentCheck } from "../infra/system-event-ownership.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import type { SessionStateNotice } from "./session-state-events.kernel.js";
import {
  runSessionWatchOperation,
  type SessionWatchOptions,
} from "./session-state-events.operation.js";
import type { SessionStateWatchAddress } from "./session-state-events.worker-contract.js";

const log = createSubsystemLogger("sessions/state-events");

/** Publish committed followups while their original worker and watcher authority remains current. */
export async function acknowledgeSessionStateNoticesInWorker(
  watcherSessionKey: string,
  notices: readonly SessionStateWatchAddress[],
  publishNotice: (notice: SessionStateNotice) => void,
  options: SessionWatchOptions = {},
): Promise<void> {
  try {
    const context = captureOpenClawStateWorkerContext(options);
    const now = options.now ?? Date.now();
    const isStoreCurrent = captureSystemEventStoreCurrentCheck(watcherSessionKey);
    const cursors = [
      ...new Map(
        notices
          .filter((notice) => isStoreCurrent(notice.watcherStorePath))
          .map((notice) => [notice.targetSessionKey, { ...notice }]),
      ).values(),
    ];
    const assertCurrent = () => {
      options.assertCurrent?.();
      for (const cursor of cursors) {
        if (!isStoreCurrent(cursor.watcherStorePath)) {
          throw new Error("Session watch acknowledgment lost its system-event store");
        }
      }
    };
    await runSessionWatchOperation(
      context,
      async (scope) => {
        if (cursors.length === 0) {
          return;
        }
        const followups = await scope.execute({
          type: "sessionState.acknowledge",
          input: {
            watcherSessionKey,
            cursors,
            now,
            sessionEntryCurrentSources: options.sessionEntriesCurrent?.sources,
          },
        });
        context.admission.assertCurrent();
        assertCurrent();
        for (const followup of followups) {
          publishNotice(followup);
        }
      },
      assertCurrent,
      options.sessionEntriesCurrent,
    );
  } catch (error) {
    log.warn(`failed to acknowledge session state notices: ${String(error)}`);
  }
}

export async function consumeAmbientSessionStateNoticesInWorker(
  watcherSessionKey: string,
  watcherStorePath: string | null,
  cursors: readonly SessionStateWatchAddress[],
  options: SessionWatchOptions = {},
) {
  const context = captureOpenClawStateWorkerContext(options);
  const isStoreCurrent = captureSystemEventStoreCurrentCheck(watcherSessionKey);
  const assertCurrent = () => {
    options.assertCurrent?.();
    if (!isStoreCurrent(watcherStorePath)) {
      throw new Error("Ambient session notice lost its system-event store");
    }
  };
  return runSessionWatchOperation(
    context,
    async (scope) => {
      const result = await scope.execute({
        type: "sessionState.consumeAmbient",
        input: { watcherSessionKey, watcherStorePath, cursors, now: options.now ?? Date.now() },
      });
      assertCurrent();
      return result;
    },
    assertCurrent,
  );
}
