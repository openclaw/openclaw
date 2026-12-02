import { createHash, randomUUID } from "node:crypto";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import {
  assertSessionEventTargetCurrent,
  captureSessionEventTargetForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { prepareSessionEventTargetForHost } from "../auto-reply/reply/session-event-target.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import type { CronStoredJob } from "../cron/types.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import {
  enqueueAutomationSystemEvent,
  withdrawAutomationSystemEvent,
} from "../infra/system-events.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { isIncognitoSessionKey } from "../routing/session-key.js";

type DeferredNotice = Pick<
  SessionEventTarget,
  "agentId" | "sessionKey" | "sessionId" | "lifecycleRevision" | "storePath"
> & {
  durableKey: string;
  jobCreatedAtMs: number;
  notBeforeRunAtMs: number;
  text: string;
  coalescingRevision?: string;
};

/** Only notices explicitly assigned to a scheduled receiver cross the process boundary. */
export function createScheduledNoticeOwner(
  env: NodeJS.ProcessEnv,
  storeKey: () => string,
  resolveReceiverTarget: (job: CronStoredJob) => { agentId?: string; sessionKey?: string },
  log: Pick<CronServiceDeps["log"], "warn">,
) {
  const store = createCorePluginStateKeyedStore<DeferredNotice[]>({
    ownerId: "core:cron-deferred-notices",
    namespace: "notices",
    retention: "retained",
    env,
  });
  const jobKey = (jobId: string) =>
    createHash("sha256")
      .update(JSON.stringify([storeKey(), jobId]))
      .digest("hex");
  const turns = new KeyedAsyncQueue();
  const isSavedFor = (notice: DeferredNotice, job: CronStoredJob, target: SessionEventTarget) =>
    notice.jobCreatedAtMs === job.createdAtMs &&
    notice.agentId === target.agentId &&
    notice.sessionKey === target.sessionKey &&
    notice.sessionId === target.sessionId &&
    notice.storePath === target.storePath &&
    notice.lifecycleRevision === target.lifecycleRevision &&
    (job.state.lastRunAtMs === undefined || job.state.lastRunAtMs < notice.notBeforeRunAtMs);
  const queueDeferredNotice = (
    queueKey: string,
    target: SessionEventTarget,
    jobId: string,
    notice: { durableKey: string; text: string; notBeforeRunAtMs: number },
    receiver?: { revision: string; assertCurrent: () => void },
  ) =>
    enqueueAutomationSystemEvent(
      notice.text,
      { sessionKey: queueKey },
      {
        jobId,
        notBeforeRunAtMs: notice.notBeforeRunAtMs,
        durableKey: notice.durableKey,
        assertCurrent: () => assertSessionEventTargetCurrent(target),
        prepare: () => prepareSessionEventTargetForHost(target),
        ...(receiver
          ? {
              coalescing: {
                key: JSON.stringify([
                  receiver.revision,
                  target.agentId,
                  target.sessionKey,
                  target.storePath,
                  target.sessionId,
                  target.lifecycleRevision,
                  target.generation,
                ]),
                assertCurrent: () => {
                  receiver.assertCurrent();
                  assertSessionEventTargetCurrent(target);
                },
              },
            }
          : {}),
      },
    );
  const deferSessionEvent: NonNullable<CronServiceDeps["deferSessionEvent"]> = (
    text,
    job,
    expectedTarget,
    assertCurrent,
    notBeforeRunAtMs,
    coalescing,
    createIfMissing,
  ) => {
    const { agentId, sessionKey } = resolveReceiverTarget(job);
    if (!agentId || !sessionKey) {
      throw new Error("Deferred automation has no configured session destination");
    }
    if (isIncognitoSessionKey(sessionKey)) {
      throw new Error(
        "A scheduled notice cannot be saved for an incognito conversation. Use mode now.",
      );
    }
    const queueKey = resolveSystemEventQueueKey(sessionKey, agentId);
    const notice = { durableKey: `${job.id}/${randomUUID()}`, text, notBeforeRunAtMs };
    const enqueue = (target: SessionEventTarget, saved: DeferredNotice[]) => {
      assertCurrent();
      if (target.agentId !== agentId || target.sessionKey !== sessionKey) {
        throw new Error("Deferred automation target does not match its scheduled receiver");
      }
      assertSessionEventTargetCurrent(target);
      const receiver = coalescing && {
        revision: coalescing.revision,
        assertCurrent: coalescing.assertCurrent,
      };
      // Notices saved before a restart count toward this slot's budget and coalescing.
      for (const value of saved) {
        if (isSavedFor(value, job, target)) {
          queueDeferredNotice(
            queueKey,
            target,
            job.id,
            value,
            value.coalescingRevision === receiver?.revision ? receiver : undefined,
          );
        }
      }
      return queueDeferredNotice(queueKey, target, job.id, notice, receiver);
    };
    const admit = async (target: SessionEventTarget) => {
      if (!target.sessionId && !createIfMissing) {
        throw new Error("Deferred session event origin no longer exists");
      }
      const key = jobKey(job.id);
      const saved = (await store.lookup(key)) ?? [];
      const prepared = await prepareSessionEventTargetForHost(target, {
        createIfMissing,
        assertAcceptanceCurrent: assertCurrent,
      });
      let outcome: "queued" | "coalesced";
      try {
        prepared.assertCurrent();
        outcome = enqueue(target, saved);
      } finally {
        prepared.release();
      }
      if (outcome === "coalesced") {
        coalescing?.onOutcome(outcome);
        return;
      }
      // An absent conversation saves its empty instance: the notice survives only while the
      // conversation is still absent, as its in-memory target does.
      const record: DeferredNotice = {
        durableKey: notice.durableKey,
        ...(target.lifecycleRevision !== undefined && {
          lifecycleRevision: target.lifecycleRevision,
        }),
        ...(target.storePath !== undefined && { storePath: target.storePath }),
        ...(coalescing && { coalescingRevision: coalescing.revision }),
        jobCreatedAtMs: job.createdAtMs,
        notBeforeRunAtMs,
        agentId,
        sessionKey,
        sessionId: target.sessionId,
        text,
      };
      try {
        await store.register(
          key,
          [...saved.filter((previous) => isSavedFor(previous, job, target)), record],
          { assertCurrent },
        );
      } catch (error) {
        // An unsaved notice is not accepted: withdraw it so the refusal leaves nothing to deliver.
        withdrawAutomationSystemEvent(queueKey, notice.durableKey);
        throw error;
      }
      coalescing?.onOutcome(outcome);
    };
    return turns.enqueue(jobKey(job.id), async () =>
      admit(
        expectedTarget ??
          (await captureSessionEventTargetForHost(agentId, sessionKey, {
            env,
            assertCaptureCurrent: assertCurrent,
          })),
      ),
    );
  };

  // A due occurrence takes its saved notices back into memory and retires their records before
  // it runs, so a run interrupted by restart never replays them. Accepted edge: an occurrence
  // that stops before adopting them keeps them in memory only, as without a restart.
  const restoreDeferredSessionEvents: NonNullable<
    CronServiceDeps["restoreDeferredSessionEvents"]
  > = (job, runAtMs) =>
    turns.enqueue(jobKey(job.id), async () => {
      if (runAtMs === undefined) {
        return;
      }
      const key = jobKey(job.id);
      const saved = (await store.lookup(key)) ?? [];
      const due = saved.filter((notice) => notice.notBeforeRunAtMs <= runAtMs);
      if (due.length === 0) {
        return;
      }
      const { agentId, sessionKey } = resolveReceiverTarget(job);
      if (agentId && sessionKey) {
        const target = await captureSessionEventTargetForHost(agentId, sessionKey, { env });
        const queueKey = resolveSystemEventQueueKey(sessionKey, agentId);
        const prepared = await prepareSessionEventTargetForHost(target);
        try {
          prepared.assertCurrent();
          for (const value of due) {
            if (isSavedFor(value, job, target)) {
              queueDeferredNotice(queueKey, target, job.id, value);
            }
          }
        } finally {
          prepared.release();
        }
      }
      const later = saved.filter((notice) => notice.notBeforeRunAtMs > runAtMs);
      if (later.length) {
        await store.register(key, later);
      } else {
        await store.delete(key);
      }
    });

  /** A removed receiver's saved notices are never delivered elsewhere. */
  const discardDeferredSessionEvents = (jobId: string) =>
    turns
      .enqueue(jobKey(jobId), () => store.delete(jobKey(jobId)))
      .catch((error: unknown) => {
        log.warn({ jobId, error: String(error) }, "cron: saved deferred notices were not removed");
      });
  return { deferSessionEvent, restoreDeferredSessionEvents, discardDeferredSessionEvents };
}
