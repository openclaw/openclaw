import { createHash, randomUUID } from "node:crypto";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import {
  assertSessionEventTargetCurrent,
  captureSessionEventTargetForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { prepareSessionEventTargetForHost } from "../auto-reply/reply/session-event-target.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import { isJobEnabled } from "../cron/service/jobs-scheduling.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import type { CronStoredJob } from "../cron/types.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import {
  enqueueAutomationSystemEvent,
  withdrawAutomationSystemEvents,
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
  /** The latest due occurrence that began with this notice saved; one that adopts it deletes it. */
  retainedThroughRunAtMs?: number;
  text: string;
  coalescingRevision?: string;
};

/** Only notices explicitly assigned to a scheduled receiver cross the process boundary. */
export function createScheduledNoticeOwner(
  env: NodeJS.ProcessEnv,
  storeKey: () => string,
  resolveReceiverTarget: (job: CronStoredJob) => { agentId?: string; sessionKey?: string },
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
  // Started notices whose records this process has not yet deleted.
  const adopted = new Map<string, string>();
  const write = (key: string, notices: DeferredNotice[]) =>
    notices.length ? store.register(key, notices) : store.delete(key);
  const retireAdopted = async (key: string) => {
    const saved = (await store.lookup(key)) ?? [];
    const spent = saved.filter((notice) => adopted.has(notice.durableKey));
    if (spent.length) {
      await write(
        key,
        saved.filter((notice) => !adopted.has(notice.durableKey)),
      );
      for (const notice of spent) {
        adopted.delete(notice.durableKey);
      }
    }
  };
  // A run since the slot that no restore saw (an older Gateway's) may have spent the notice.
  const isSavedFor = (notice: DeferredNotice, job: CronStoredJob, target: SessionEventTarget) => {
    const lastRunAtMs = job.state.lastRunAtMs;
    return (
      !adopted.has(notice.durableKey) &&
      notice.jobCreatedAtMs === job.createdAtMs &&
      notice.agentId === target.agentId &&
      notice.sessionKey === target.sessionKey &&
      notice.storePath === target.storePath &&
      matchesSessionGeneration(
        {
          sessionId: notice.sessionId || null,
          lifecycleRevision: notice.lifecycleRevision,
          exact: notice.lifecycleRevision === undefined ? "transcript" : "lifecycle",
        },
        target.sessionId ? target : undefined,
      ) &&
      (lastRunAtMs === undefined ||
        lastRunAtMs < notice.notBeforeRunAtMs ||
        (lastRunAtMs <= (notice.retainedThroughRunAtMs ?? -1) &&
          job.state.lastError !== STARTUP_INTERRUPTED_ERROR))
    );
  };
  const queueDeferredNotice = (
    queueKey: string,
    target: SessionEventTarget,
    jobId: string,
    receiverKey: string,
    notice: { durableKey: string; text: string; notBeforeRunAtMs: number },
    receiver?: { revision: string; assertCurrent: () => void },
  ) =>
    enqueueAutomationSystemEvent(
      notice.text,
      { sessionKey: queueKey },
      {
        jobId,
        receiverKey,
        notBeforeRunAtMs: notice.notBeforeRunAtMs,
        durableKey: notice.durableKey,
        onSettled: (started) => {
          if (started) {
            adopted.set(notice.durableKey, receiverKey);
            // Begin retirement on adoption; settlement retries an unsuccessful write.
            void turns.enqueue(receiverKey, () => retireAdopted(receiverKey)).catch(() => {});
          }
        },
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
    const key = jobKey(job.id);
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
            key,
            value,
            value.coalescingRevision === receiver?.revision ? receiver : undefined,
          );
        }
      }
      return queueDeferredNotice(queueKey, target, job.id, key, notice, receiver);
    };
    const admit = async (target: SessionEventTarget) => {
      if (!target.sessionId && !createIfMissing) {
        throw new Error("Deferred session event origin no longer exists");
      }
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
        withdrawAutomationSystemEvents("durableKey", notice.durableKey);
        throw error;
      }
      coalescing?.onOutcome(outcome);
    };
    return turns.enqueue(key, async () =>
      admit(
        expectedTarget ??
          (await captureSessionEventTargetForHost(agentId, sessionKey, {
            env,
            assertCaptureCurrent: assertCurrent,
          })),
      ),
    );
  };

  const discardDeferredSessionEvents = (jobId: string) => {
    const key = jobKey(jobId);
    return turns.enqueue(key, async () => {
      withdrawAutomationSystemEvents("receiverKey", key);
      await store.delete(key);
      for (const [noticeKey, receiverKey] of adopted) {
        if (receiverKey === key) {
          adopted.delete(noticeKey);
        }
      }
    });
  };

  // A due occurrence takes its saved notices back into memory but keeps their records until it
  // starts with them, so a busy, quiet or failed occurrence leaves them for the next one. Each
  // record notes the occurrence it was retained through; a later run that no restore saw
  // retires it unreplayed. Startup recovery also retires an interrupted occurrence rather than
  // replaying it when adoption and a process exit overlapped.
  const restoreDeferredSessionEvents: NonNullable<
    CronServiceDeps["restoreDeferredSessionEvents"]
  > = (job, runAtMs) => {
    const key = jobKey(job.id);
    return turns.enqueue(key, async () => {
      // A manual run can see notices that an older Gateway left on a disabled job.
      if (runAtMs === undefined || !isJobEnabled(job)) {
        return undefined;
      }
      const saved = (await store.lookup(key)) ?? [];
      const { agentId, sessionKey } = resolveReceiverTarget(job);
      if (!agentId || !sessionKey || !saved.some((notice) => notice.notBeforeRunAtMs <= runAtMs)) {
        return undefined;
      }
      const target = await captureSessionEventTargetForHost(agentId, sessionKey, { env });
      const queueKey = resolveSystemEventQueueKey(sessionKey, agentId);
      const prepared = await prepareSessionEventTargetForHost(target);
      let retained: DeferredNotice[];
      try {
        prepared.assertCurrent();
        retained = saved.filter((notice) => isSavedFor(notice, job, target));
        for (const notice of retained) {
          if (notice.notBeforeRunAtMs <= runAtMs) {
            queueDeferredNotice(queueKey, target, job.id, key, notice);
            notice.retainedThroughRunAtMs = runAtMs;
          }
        }
      } finally {
        prepared.release();
      }
      await write(key, retained);
      return async () => {
        if (!retained.some((notice) => adopted.has(notice.durableKey))) {
          return;
        }
        await turns.enqueue(key, () => retireAdopted(key));
      };
    });
  };
  return { deferSessionEvent, restoreDeferredSessionEvents, discardDeferredSessionEvents };
}
