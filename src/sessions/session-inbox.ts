import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalMap, resolveGlobalSingleton } from "../shared/global-singleton.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import { executeOpenClawStateWorker } from "../state/openclaw-state-worker-store.js";
import type {
  SessionInboxInsert,
  SessionInboxKind,
  SessionInboxMark,
  SessionInboxRow,
} from "./session-inbox.kernel.js";

export type { SessionInboxInsert, SessionInboxKind, SessionInboxRow };

/**
 * A kind's deliverer receives every open row of its kind for one target, oldest first, and
 * returns the transitions it made durable. Rows it leaves out stay owed for the next drain.
 */
export type SessionInboxDeliverer = (
  rows: readonly SessionInboxRow[],
) => Promise<readonly SessionInboxMark[]>;

const log = createSubsystemLogger("sessions/inbox");
const RETRY_BASE_MS = 5_000;
const RETRY_MAX_MS = 10 * 60_000;

const deliverers = resolveGlobalMap<SessionInboxKind, SessionInboxDeliverer>(
  Symbol.for("openclaw.sessionInbox.deliverers"),
);
const lanes = resolveGlobalMap<string, Promise<void>>(Symbol.for("openclaw.sessionInbox.lanes"));
const retry = resolveGlobalSingleton(Symbol.for("openclaw.sessionInbox.retry"), () => ({
  timer: undefined as NodeJS.Timeout | undefined,
  at: Number.POSITIVE_INFINITY,
}));

export function registerSessionInboxDeliverer(
  kind: SessionInboxKind,
  deliverer: SessionInboxDeliverer,
): void {
  deliverers.set(kind, deliverer);
}

export function retryDelayMs(attempts: number): number {
  return Math.min(RETRY_BASE_MS * 2 ** attempts, RETRY_MAX_MS);
}

async function mark(marks: readonly SessionInboxMark[]): Promise<void> {
  for (const input of marks) {
    await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
      type: "sessionInbox.mark",
      input,
    });
  }
}

function scheduleRetry(rows: readonly SessionInboxRow[]): void {
  const next = Math.min(
    ...rows.map((row) => row.nextAttemptAt ?? Number.POSITIVE_INFINITY),
    Number.POSITIVE_INFINITY,
  );
  if (!Number.isFinite(next) || next >= retry.at) {
    return;
  }
  clearTimeout(retry.timer);
  retry.at = next;
  retry.timer = setTimeout(
    () => {
      retry.at = Number.POSITIVE_INFINITY;
      void drainAllSessionInboxes();
    },
    Math.max(0, next - Date.now()),
  );
  retry.timer.unref?.();
}

async function drainTarget(targetSessionKey: string): Promise<void> {
  const rows: SessionInboxRow[] = await executeOpenClawStateWorker(
    captureOpenClawStateWorkerContext(),
    { type: "sessionInbox.listOpen", input: { targetSessionKey } },
  );
  const now = Date.now();
  const due = rows.filter((row) => (row.nextAttemptAt ?? 0) <= now);
  for (const kind of new Set(due.map((row) => row.kind))) {
    const deliverer = deliverers.get(kind);
    if (!deliverer) {
      continue;
    }
    const batch = due.filter((row) => row.kind === kind);
    try {
      await mark(await deliverer(batch));
    } catch (error) {
      log.warn("Session inbox delivery failed; the rows stay owed", { kind, error });
      await mark([
        {
          ids: batch.map((row) => row.id),
          failure: {
            error: error instanceof Error ? error.message : String(error),
            nextAttemptAt: now + retryDelayMs(Math.min(...batch.map((row) => row.attempts))),
          },
        },
      ]);
    }
  }
  scheduleRetry(
    await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
      type: "sessionInbox.listOpen",
      input: { targetSessionKey },
    }),
  );
}

/** Drain one target. Calls for the same target run one after another, never concurrently. */
export function drainSessionInbox(targetSessionKey: string): Promise<void> {
  const previous = lanes.get(targetSessionKey) ?? Promise.resolve();
  const next = previous.then(() => drainTarget(targetSessionKey));
  const settled = next.catch((error: unknown) => {
    log.warn("Session inbox drain failed", { error });
  });
  lanes.set(targetSessionKey, settled);
  void settled.then(() => {
    if (lanes.get(targetSessionKey) === settled) {
      lanes.delete(targetSessionKey);
    }
  });
  return settled;
}

/** Gateway start and the retry timer: every target with owed rows. This is restart recovery. */
export async function drainAllSessionInboxes(): Promise<void> {
  const rows: SessionInboxRow[] = await executeOpenClawStateWorker(
    captureOpenClawStateWorkerContext(),
    { type: "sessionInbox.listOpen", input: {} },
  );
  await Promise.all(
    [...new Set(rows.map((row) => row.targetSessionKey))].map((key) => drainSessionInbox(key)),
  );
  await executeOpenClawStateWorker(captureOpenClawStateWorkerContext(), {
    type: "sessionInbox.prune",
    input: {},
  });
}
