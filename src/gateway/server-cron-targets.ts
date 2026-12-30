import { randomUUID } from "node:crypto";
import { estimateStringChars } from "@openclaw/normalization-core/cjk-chars";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { uuidv7 } from "../../packages/agent-core/src/harness/session/uuid.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentEntry, tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { wrapPromptDataBlock } from "../agents/sanitize-for-prompt.js";
import type {
  SessionEventOutcome,
  SessionEventTarget,
} from "../auto-reply/reply/session-event-contract.js";
import {
  assertSessionEventTargetCurrent,
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import {
  readSessionEventTargetOperatorAuthority,
  readSessionEventTargetScheduledRequesterRef,
  prepareSessionEventTargetForHost,
} from "../auto-reply/reply/session-event-target.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  canonicalizeMainSessionAlias,
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  resolveSystemMainSessionTarget,
} from "../config/sessions.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { activeCronJobNoticeIds, isCronJobActive } from "../cron/active-jobs.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { SavedScheduledRequesterRef } from "../cron/execution-context.js";
import { readNoticeRefusal } from "../cron/notice-refusal.js";
import { isJobEnabled, isRecurringTimeSchedule } from "../cron/service/jobs-scheduling.js";
import type { CronServiceDeps, DeferredNoticePickup } from "../cron/service/state.js";
import {
  canReceiveDeferredSessionEvents,
  noticeExposureThroughMs,
} from "../cron/service/timer-session-route.js";
import { resolveCronSessionTargetSessionKey } from "../cron/session-target.js";
import {
  CRON_DEFERRED_NOTICE_OWNER,
  cronDeferredNoticeKey,
  resolveDefaultCronStorePath,
} from "../cron/store/paths.js";
import type { CronJob, CronStoredJob } from "../cron/types.js";
import { resolveMainScopedEventSessionKey } from "../infra/event-session-routing.js";
import { scheduledNoticeStores } from "../infra/scheduled-notice.js";
import { hasSqliteWorkerOutcomeUnknown } from "../infra/sqlite-worker-contract.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import {
  AUTOMATION_NOTICE_PROMPT_CHARS,
  MAX_EVENTS,
  automationEndsAfterSuccess,
  enqueueSystemEvent,
  enqueueAutomationSystemEvent,
  withdrawAutomationSystemEvents,
} from "../infra/system-events.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import {
  deletePluginStateKeys,
  patchCorePluginStateEntries,
} from "../plugin-state/plugin-state-operation.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import type { PluginStateEntry } from "../plugin-state/plugin-state-store.types.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  normalizeOptionalAgentId,
  resolveEventSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { SCRIPT_NOTICE_IDEMPOTENCY_PREFIX } from "../shared/transcript-model-context.js";
import { assertAgentDatabaseAdmitted } from "../state/agent-database-admission.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureOrdinaryOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

type Notice = {
  text: string;
  notBeforeRunAtMs: number;
  overflowForJobCreatedAtMs?: number;
  revision?: string;
  wake?: true;
  conversation: string;
  custody?:
    | { kind: "scheduled"; pendingHandoff?: true; transportAtMs?: number }
    | { kind: "manual"; source: QueuedOperatorRecoverySource }
    | { kind: "requester"; requester: SavedScheduledRequesterRef };
};
type Defer = NonNullable<CronServiceDeps["deferSessionEvent"]>;

function conversationFor(
  job: Pick<CronJob, "createdAtMs">,
  target: SessionEventTarget,
  generation: Pick<SessionEventTarget, "sessionId" | "lifecycleRevision"> = target,
) {
  return JSON.stringify([
    job.createdAtMs,
    target.agentId,
    target.sessionKey,
    target.storePath,
    generation.lifecycleRevision,
    generation.lifecycleRevision !== undefined && generation.sessionId
      ? null
      : generation.sessionId,
  ]);
}

function isParkedOverflow(job: CronStoredJob, notice: Notice) {
  return (
    notice.overflowForJobCreatedAtMs === job.createdAtMs &&
    (!isJobEnabled(job) || automationEndsAfterSuccess(job))
  );
}

function activeOccurrenceAtMs(job: CronStoredJob) {
  return job.state.runningAtMs ?? (isCronJobActive(job.id) ? job.state.nextRunAtMs : undefined);
}

function runningNoticeIds({ id, state }: CronStoredJob) {
  return state.runningAtMs !== undefined && (state.nextRunAtMs ?? 0) <= state.runningAtMs
    ? activeCronJobNoticeIds(id)
    : undefined;
}

function interruptedNotice(job: CronStoredJob, notice: Notice) {
  if (notice.custody?.kind !== "scheduled") {
    return false;
  }
  const { transportAtMs, pendingHandoff } = notice.custody;
  if (transportAtMs !== undefined) {
    return (
      transportAtMs !== job.state.runningAtMs && transportAtMs !== readNoticeRefusal(job.state)
    );
  }
  return !pendingHandoff && (noticeExposureThroughMs(job) ?? -1) >= notice.notBeforeRunAtMs;
}

export function createGatewayCronTargetResolver(
  env: NodeJS.ProcessEnv,
  log: Pick<ReturnType<typeof import("../logging/logger.js").getChildLogger>, "warn">,
  resolveGatewayContext?: () => GatewayRequestContext | undefined,
  storeKey = () => resolveDefaultCronStorePath(env),
  getLoadedJobs?: () => readonly CronStoredJob[] | undefined,
) {
  const resolveCronAgent = (requested?: string | null) => {
    const runtimeConfig = getRuntimeConfig();
    const normalized = normalizeOptionalAgentId(requested);
    const defaultAgentId = tryResolveAmbientOwnerAgentId(runtimeConfig);
    if (
      normalized !== undefined &&
      normalized !== defaultAgentId &&
      !resolveAgentEntry(runtimeConfig, normalized)
    ) {
      throw new Error(`cron job agent is unavailable: ${normalized}`);
    }
    const agentId = resolveCronJobEffectiveAgentId(
      normalized ? { agentId: normalized } : {},
      defaultAgentId,
    );
    assertAgentDatabaseAdmitted(agentId, { env });
    return { agentId, cfg: runtimeConfig };
  };

  const resolveCronSessionKey = (paramsValue: {
    runtimeConfig: OpenClawConfig;
    agentId: string;
    requestedSessionKey?: string | null;
  }) => {
    const requested = paramsValue.requestedSessionKey?.trim();
    const candidate =
      paramsValue.runtimeConfig.session?.scope === "global" && requested === "global"
        ? requested
        : toAgentStoreSessionKey({
            agentId: paramsValue.agentId,
            requestKey: requested,
            mainKey: paramsValue.runtimeConfig.session?.mainKey,
          });
    const canonical = canonicalizeMainSessionAlias({
      cfg: paramsValue.runtimeConfig,
      agentId: paramsValue.agentId,
      sessionKey: candidate,
    });
    if (canonical !== "global") {
      const sessionAgentId = resolveAgentIdFromSessionKey(canonical);
      if (normalizeAgentId(sessionAgentId) !== normalizeAgentId(paramsValue.agentId)) {
        return resolveAgentMainSessionKey({
          cfg: paramsValue.runtimeConfig,
          agentId: paramsValue.agentId,
        });
      }
    }
    return (
      resolveMainScopedEventSessionKey({
        cfg: paramsValue.runtimeConfig,
        sessionKey: canonical,
        agentId: paramsValue.agentId,
      }) ?? canonical
    );
  };

  const resolveCronTarget = (opts?: {
    agentId?: string | null;
    sessionKey?: string | null;
    preserveUntargeted?: boolean;
  }) => {
    const requestedAgentId = normalizeOptionalAgentId(opts?.agentId);
    const requestedSessionKey = readNonBlankString(opts?.sessionKey);
    if (!requestedAgentId && !requestedSessionKey) {
      const runtimeConfig = getRuntimeConfig();
      return opts?.preserveUntargeted
        ? { runtimeConfig, agentId: undefined, sessionKey: undefined }
        : { runtimeConfig, ...resolveSystemMainSessionTarget(runtimeConfig) };
    }

    const derivedAgentId =
      requestedSessionKey && parseAgentSessionKey(requestedSessionKey)
        ? resolveAgentIdFromSessionKey(requestedSessionKey)
        : undefined;
    const { agentId, cfg: runtimeConfig } = resolveCronAgent(requestedAgentId ?? derivedAgentId);
    const resolvedSessionKey = resolveCronSessionKey({
      runtimeConfig,
      agentId,
      requestedSessionKey,
    });
    const sessionKey =
      resolvedSessionKey && runtimeConfig.session?.scope === "global"
        ? resolveEventSessionKey(
            resolvedSessionKey,
            runtimeConfig.session?.mainKey,
            runtimeConfig.session?.scope,
          )
        : resolvedSessionKey;
    return { runtimeConfig, agentId, sessionKey };
  };

  const resolveReceiver = (job: Pick<CronJob, "agentId" | "sessionTarget">) =>
    resolveCronTarget({
      agentId: job.agentId,
      sessionKey: resolveCronSessionTargetSessionKey(job.sessionTarget),
    });
  const currentConversation = async (job: CronStoredJob) => {
    const { agentId, sessionKey } = resolveReceiver(job);
    if (!agentId || !sessionKey) {
      return undefined;
    }
    const target = await captureSessionEventTargetForHost(agentId, sessionKey, { env });
    return conversationFor(job, target);
  };
  const jobKey = (id: string) => cronDeferredNoticeKey(storeKey(), id);
  const inbox = (key: string) =>
    createCorePluginStateKeyedStore<Notice>({
      ownerId: CRON_DEFERRED_NOTICE_OWNER,
      namespace: key,
      retention: "retained",
      env,
    });
  const turns = new KeyedAsyncQueue();
  const adopted = new Map<string, Set<string>>();
  const waitingForRun = (job: CronStoredJob, key: string, id: string, notice: Notice) =>
    notice.custody?.kind === "scheduled" &&
    !adopted.get(key)?.has(id) &&
    !interruptedNotice(job, notice);
  const dispatched = new Map<
    string,
    { key: string; runAtMs: number; cancel: () => void; settled: Promise<unknown> }
  >();
  const cancelDispatches = (key: string) => {
    const cancelled = new Set<string>();
    for (const [id, pending] of dispatched) {
      if (pending.key === key) {
        pending.cancel();
        dispatched.delete(id);
        cancelled.add(id);
      }
    }
    return cancelled;
  };
  const liveRequesters = new Map<
    string,
    Map<
      string,
      {
        authority: AdmittedRunOperatorAuthority;
        release: () => void;
      }
    >
  >();
  const releaseRequesters = (key: string, ids?: Iterable<string>) => {
    const live = liveRequesters.get(key);
    if (!live) {
      return;
    }
    for (const id of ids ?? live.keys()) {
      live.get(id)?.release();
      live.delete(id);
    }
    if (live.size === 0) {
      liveRequesters.delete(key);
    }
  };
  const retire = (key: string) =>
    turns.enqueue(key, async () => {
      const spent = adopted.get(key);
      if (!spent) {
        return;
      }
      await inbox(key).deleteKeys([...spent]);
      releaseRequesters(key, spent);
      if (spent === adopted.get(key)) {
        adopted.delete(key);
      }
    });
  const markAdopted = (key: string, id: string) => {
    adopted.set(key, new Set(adopted.get(key)).add(id));
    void retire(key).catch(() => {});
  };
  const restoreAndEnqueueNotices = (
    job: CronStoredJob,
    incoming?: {
      id: string;
      runNoticeIds?: Set<string>;
      notice: Omit<Notice, "conversation">;
      expectedTarget?: SessionEventTarget;
      assertCurrent: () => void;
      coalescing: Parameters<Defer>[5];
      createIfMissing?: true;
      liveAuthority?: AdmittedRunOperatorAuthority;
    },
    onOverflow?: () => void,
    resolvePickup?: (notBeforeRunAtMs: number, noticeId: string) => number | undefined,
  ) => {
    const key = jobKey(job.id);
    const store = inbox(key);
    const paused = !incoming && !isJobEnabled(job);
    const isDue = (atMs: number, notice?: Notice) => {
      if (atMs > (job.state.runningAtMs ?? -1)) {
        return false;
      }
      if (!paused) {
        return true;
      }
      if (!job.state.oneShotEnded || job.state.lastRunStatus !== "error") {
        return false;
      }
      const unread = notice?.custody?.kind === "scheduled" && notice.custody.pendingHandoff;
      const cutoff =
        job.state.unreadNoticeThroughMs ?? (unread ? job.state.exposedNoticeThroughMs : undefined);
      return atMs <= (cutoff ?? -1);
    };
    const restore = async () => {
      const saved = await store.entries();
      if (resolvePickup) {
        const pendingPickup = (id: string, notice: Notice) =>
          notice.revision !== undefined &&
          notice.custody?.kind === "scheduled" &&
          notice.custody.transportAtMs === undefined &&
          waitingForRun(job, key, id, notice) &&
          !isParkedOverflow(job, notice)
            ? resolvePickup(notice.notBeforeRunAtMs, id)
            : undefined;
        for (let index = saved.length - 1; index >= 0; index--) {
          const entry = saved[index]!;
          const pickup = pendingPickup(entry.key, entry.value);
          if (pickup === undefined || pickup === entry.value.notBeforeRunAtMs) {
            continue;
          }
          withdrawAutomationSystemEvents("durableKey", entry.key);
          const observed = await store.observe(entry.key);
          if (!observed.value) {
            saved.splice(index, 1);
            continue;
          }
          entry.value = observed.value;
          const currentPickup = pendingPickup(entry.key, entry.value);
          if (currentPickup !== undefined && currentPickup !== entry.value.notBeforeRunAtMs) {
            const notice = { ...entry.value, notBeforeRunAtMs: currentPickup };
            const result = await store.compareAndApply(entry.key, observed.comparison, {
              operation: "update",
              action: "set",
              value: notice,
            });
            if (result.status === "conflict") {
              if (result.current.value) {
                throw new Error("Deferred notice changed while moving its deadline");
              }
              saved.splice(index, 1);
              continue;
            }
            entry.value = notice;
          }
        }
      }
      if (paused) {
        withdrawAutomationSystemEvents("receiverKey", key);
      }
      if (
        !incoming &&
        !saved.some(
          ({ value }) => paused || isDue(value.notBeforeRunAtMs) || isParkedOverflow(job, value),
        )
      ) {
        return undefined;
      }
      const { agentId, sessionKey } = resolveReceiver(job);
      if (!agentId || !sessionKey) {
        throw new Error("Deferred automation has no configured session destination");
      }
      if (incoming && isIncognitoSessionKey(sessionKey)) {
        throw new Error(
          "A scheduled notice cannot be saved for an incognito conversation. Use mode now.",
        );
      }
      const target =
        incoming?.expectedTarget ??
        (await captureSessionEventTargetForHost(agentId, sessionKey, {
          env,
          assertCaptureCurrent: incoming?.assertCurrent,
        }));
      if (target.agentId !== agentId || target.sessionKey !== sessionKey) {
        throw new Error("Deferred automation target does not match its scheduled receiver");
      }
      if (incoming && !target.sessionId && !incoming.createIfMissing) {
        throw new Error("Deferred session event origin no longer exists");
      }
      const accept = (generation?: Pick<SessionEventTarget, "sessionId" | "lifecycleRevision">) =>
        enqueue(target, { agentId, sessionKey }, saved, generation);
      const capturedHook =
        target.capturedEmptyDefaultMain ||
        (incoming?.expectedTarget &&
          incoming.notice.custody?.kind === "scheduled" &&
          incoming.notice.custody.pendingHandoff);
      if (
        target.sessionId ||
        !incoming?.createIfMissing ||
        (incoming.expectedTarget && !capturedHook && incoming.notice.custody?.kind !== "manual") ||
        resolveCronTarget({ agentId }).sessionKey !== sessionKey
      ) {
        return accept();
      }
      for (const receiver of getLoadedJobs?.() ?? [job]) {
        if (
          !isJobEnabled(receiver) ||
          !canReceiveDeferredSessionEvents(receiver) ||
          (receiver.agentId && normalizeAgentId(receiver.agentId) !== target.agentId)
        ) {
          continue;
        }
        const address = resolveReceiver(receiver);
        if (address.agentId !== target.agentId || address.sessionKey !== target.sessionKey) {
          continue;
        }
        const owner = jobKey(receiver.id);
        const absent = conversationFor(receiver, target);
        const pending = receiver.id === job.id ? saved : await inbox(owner).entries();
        if (
          pending.some(
            ({ key: id, value }) =>
              value.conversation === absent && waitingForRun(receiver, owner, id, value),
          )
        ) {
          if (incoming.notice.custody?.kind === "manual") {
            throw new Error(
              "An earlier notice is waiting for its reminder. Retry after it runs. If it cannot run, edit its active hours or schedule. Disabling the reminder discards the notice.",
            );
          }
          return accept();
        }
      }
      const authority = readSessionEventTargetOperatorAuthority(target);
      if (!authority && incoming.notice.custody?.kind !== "scheduled") {
        throw new Error("Deferred session event origin no longer exists");
      }
      const { createGatewaySession } = await import("./session-create-service.js");
      const cfg = getRuntimeConfig();
      const storePath = resolveSessionStorePathCore(cfg.session?.store, { agentId, env });
      if (storePath !== target.storePath) {
        throw new Error("The conversation location changed. Submit the event again.");
      }
      const agentHook = capturedHook && !target.capturedEmptyDefaultMain && incoming.coalescing;
      let reserved: Pick<SessionEventTarget, "sessionId" | "lifecycleRevision"> | undefined;
      try {
        const created = await createGatewaySession({
          cfg,
          getCurrentConfig: getRuntimeConfig,
          key: sessionKey,
          agentId,
          commandSource: "cron",
          creation: { via: "cron" },
          ...(authority
            ? { operatorAuthority: Promise.resolve({ authority }) }
            : { operatorRoleActor: { kind: "system" as const } }),
          commitGuard: () => {
            incoming.assertCurrent();
            assertSessionEventTargetCurrent(target);
          },
          beforeCreateCommit: async (entry, isNew) => {
            if (isNew) {
              if (agentHook) {
                incoming.id = `${incoming.id}:${entry.sessionId}`;
              }
              await accept(entry);
              reserved = entry;
              return;
            }
            if (!capturedHook) {
              return;
            }
            const creator =
              agentHook && saved.find(({ key: id }) => id.endsWith(`:${entry.sessionId}`));
            if (
              !creator ||
              adopted.get(key)?.has(creator.key) ||
              creator.value.custody?.kind !== "scheduled" ||
              !creator.value.custody.pendingHandoff ||
              creator.value.revision !== incoming.notice.revision ||
              creator.value.notBeforeRunAtMs !== incoming.notice.notBeforeRunAtMs ||
              creator.value.conversation !== conversationFor(job, target, entry)
            ) {
              throw new Error(
                "The main conversation opened while the webhook was waiting. Send the webhook again.",
              );
            }
          },
        });
        if (!created.ok) {
          throw new Error(created.error.message);
        }
        target.sessionId = created.entry.sessionId;
        target.lifecycleRevision = created.entry.lifecycleRevision;
        if (!reserved && capturedHook) {
          return accept(created.entry);
        }
      } catch (error) {
        if (!reserved) {
          throw error;
        }
        try {
          if (hasSqliteWorkerOutcomeUnknown(error)) {
            throw error;
          }
          const { readSessionEntryReadOnlyInWorker } =
            await import("../config/sessions/session-entry-read-runtime.js");
          const current = await readSessionEntryReadOnlyInWorker({
            agentId,
            sessionKey,
            storePath,
            env,
          });
          if (
            current &&
            conversationFor(job, target, current) === conversationFor(job, target, reserved)
          ) {
            target.sessionId = current.sessionId;
            target.lifecycleRevision = current.lifecycleRevision;
            reserved = undefined;
            return undefined;
          }
          releaseRequesters(key, [incoming.id]);
          await store.delete(incoming.id);
        } finally {
          if (reserved) {
            withdrawAutomationSystemEvents("durableKey", incoming.id);
          }
        }
        throw error;
      }
      return reserved ? undefined : accept();
    };
    const enqueue = async (
      target: SessionEventTarget,
      address: { agentId: string; sessionKey: string },
      saved: PluginStateEntry<Notice>[],
      generation: Pick<SessionEventTarget, "sessionId" | "lifecycleRevision"> = target,
    ) => {
      const { agentId, sessionKey } = address;
      const prepared = await prepareSessionEventTargetForHost(target, {
        createIfMissing: incoming?.createIfMissing,
        assertAcceptanceCurrent: incoming?.assertCurrent,
      });
      try {
        prepared.assertCurrent();
        incoming?.assertCurrent();
        if (
          target.sessionId &&
          !matchesSessionGeneration({ ...generation, exact: "transcript" }, target)
        ) {
          throw new Error("The reserved conversation changed. Submit the event again.");
        }
        const conversation = conversationFor(job, target, generation);
        const setTransportReservation = (
          keys: readonly string[],
          assertCurrent: () => void,
          transportAtMs?: number,
        ) =>
          turns.enqueue(key, () =>
            patchCorePluginStateEntries<Notice>(
              store,
              keys,
              {
                custody: {
                  kind: "scheduled",
                  pendingHandoff: true,
                  ...(transportAtMs !== undefined && { transportAtMs }),
                },
              },
              assertCurrent,
            ),
          );
        const queue = (id: string, notice: Notice) => {
          const receiver = incoming?.coalescing;
          const paced = job.pacing ? incoming?.runNoticeIds : undefined;
          const belongsToRun = paced && (id === incoming?.id || paced.has(id));
          const assertNoticeCurrent = () => assertSessionEventTargetCurrent(target);
          if (notice.custody?.kind === "scheduled") {
            scheduledNoticeStores.set(assertNoticeCurrent, {
              prepare: (keys, assertCurrent, transportAtMs) =>
                transportAtMs === undefined
                  ? turns.enqueue(key, () =>
                      deletePluginStateKeys(store.withCurrent({ assertCurrent }), keys),
                    )
                  : setTransportReservation(keys, assertCurrent, transportAtMs),
              restore: (keys, assertCurrent) =>
                setTransportReservation(keys, assertCurrent).catch(() => {
                  log.warn(
                    { jobId: job.id },
                    "cron: could not clear the notice transport reservation",
                  );
                  return false as const;
                }),
            });
          }
          return enqueueAutomationSystemEvent(
            notice.text,
            { sessionKey: resolveSystemEventQueueKey(sessionKey, agentId) },
            {
              jobId: job.id,
              separateTurn:
                notice.custody && notice.custody.kind !== "scheduled" ? true : undefined,
              receiverKey: key,
              durableKey: id,
              restored: id !== incoming?.id,
              notBeforeRunAtMs: notice.notBeforeRunAtMs,
              assertCurrent: assertNoticeCurrent,
              prepare: () => prepareSessionEventTargetForHost(target),
              coalescing:
                notice.custody?.kind === "scheduled" &&
                receiver &&
                receiver.revision === notice.revision
                  ? {
                      key: JSON.stringify([
                        receiver.revision,
                        conversation,
                        generation.sessionId,
                        target.generation,
                        belongsToRun ? job.state.runningReceiptId : undefined,
                        notice.wake,
                      ]),
                      onCoalesced: (existingId) => incoming?.runNoticeIds?.add(existingId),
                      assertCurrent: () => {
                        receiver.assertCurrent();
                        assertSessionEventTargetCurrent(target);
                      },
                    }
                  : undefined,
              onSettled: (started) => {
                if (!started) {
                  return;
                }
                markAdopted(key, id);
              },
            },
            paced,
          );
        };
        const postRefusal = async (id: string) => {
          if (!target.sessionId || !target.storePath) {
            return false;
          }
          try {
            const { captureSessionGeneration, postSessionNotice } =
              await import("../sessions/session-notice.js");
            const params = {
              config: getRuntimeConfig(),
              pluginId: "cron",
              generation: {
                agentId,
                sessionKey,
                storePath: target.storePath,
                sessionId: target.sessionId,
                lifecycleRevision: target.lifecycleRevision ?? null,
              },
              notice: {
                type: "system-notice",
                text: "A deferred system event could not run because its original sign-in could not be authorized. Submit the event again with your current sign-in.",
                data: {},
              },
              idempotencyKey: `cron-deferred-refusal:${id}`,
              deliver: {},
            };
            let result = await postSessionNotice(params);
            if (result.status === "skipped") {
              const current = await captureSessionGeneration({
                config: params.config,
                agentId,
                sessionKey,
                storePath: target.storePath,
              });
              if (
                !current ||
                !params.generation.lifecycleRevision ||
                !matchesSessionGeneration(
                  { ...params.generation, exact: "lifecycle" },
                  {
                    sessionId: current.sessionId,
                    lifecycleRevision: current.lifecycleRevision ?? undefined,
                  },
                )
              ) {
                log.warn(
                  { jobId: job.id, noticeId: id },
                  "cron: deferred refusal omitted because its conversation ended",
                );
                return true;
              }
              result = await postSessionNotice({ ...params, generation: current });
            }
            if (result.status === "posted") {
              return true;
            }
            log.warn(
              { jobId: job.id, noticeId: id, result },
              "cron: deferred refusal was not posted",
            );
          } catch (error) {
            log.warn(
              { jobId: job.id, noticeId: id, error: String(error) },
              "cron: deferred refusal was not posted",
            );
          }
          return false;
        };
        const dispatchRequester = async (
          id: string,
          notice: Notice & {
            custody: Exclude<NonNullable<Notice["custody"]>, { kind: "scheduled" }>;
          },
        ) => {
          const context = resolveGatewayContext?.();
          if (!context) {
            throw new Error("Gateway is unavailable for a deferred system event");
          }
          withdrawAutomationSystemEvents("durableKey", id);
          let requester:
            | Awaited<ReturnType<typeof restoreGatewayQueuedOperatorRecovery>>
            | undefined;
          let handedOff = false;
          let wasAdopted = false;
          let receiverCancelled = false;
          try {
            let requesterOptions: Parameters<typeof captureSessionEventTargetForHost>[2];
            if (notice.custody.kind === "manual") {
              requester = await restoreGatewayQueuedOperatorRecovery({
                source: notice.custody.source,
                liveAuthority: liveRequesters.get(key)?.get(id)?.authority,
                agentId,
                context,
                requiredQueuedStartScope: "operator.write",
                assertCurrent: prepared.assertCurrent,
              });
              requesterOptions = {
                operatorAuthority: requester.authority,
                requiredQueuedStartScope: "operator.write",
              };
            } else {
              const savedRequester = notice.custody.requester;
              requesterOptions =
                savedRequester.kind === "operator-source"
                  ? { operatorSource: savedRequester.source }
                  : { scheduledRequester: savedRequester, scheduledFollowup: true };
            }
            const requesterTarget = await captureSessionEventTargetForHost(agentId, sessionKey, {
              env,
              ...requesterOptions,
              assertCaptureCurrent: prepared.assertCurrent,
            });
            bindGatewayContextResolver(
              requesterTarget,
              context.resolveGatewayContext ?? (() => context),
            );
            const receipt = enqueueSessionEventForHost(notice.text, {
              agentId,
              sessionKey,
              source: "cron",
              sourceTurnId: `${id}:${notice.notBeforeRunAtMs}`,
              expectedTarget: requesterTarget,
              onAdopted: () => {
                if (receiverCancelled) {
                  throw new Error("Deferred system event receiver was cancelled before adoption");
                }
                wasAdopted = true;
                dispatched.delete(id);
                markAdopted(key, id);
              },
            });
            const pending = {
              key,
              runAtMs: notice.notBeforeRunAtMs,
              settled: receipt.settled,
              cancel: () => {
                receiverCancelled = true;
                receipt.cancel();
              },
            };
            if (!wasAdopted) {
              dispatched.set(id, pending);
            }
            const retireOnSettlement = (outcome: SessionEventOutcome) => {
              if (receiverCancelled || outcome.retryable) {
                return false;
              }
              return wasAdopted || outcome.executionStarted ? true : undefined;
            };
            const accepted = await receipt.accepted;
            if (!accepted.ok) {
              const outcome = await receipt.settled;
              log.warn(
                { jobId: job.id, noticeId: id, error: accepted.error },
                "cron: deferred system event was not started",
              );
              return retireOnSettlement(outcome) ?? (await postRefusal(id));
            }
            handedOff = true;
            void receipt.settled.then(async (outcome) => {
              if (retireOnSettlement(outcome) ?? (await postRefusal(id))) {
                markAdopted(key, id);
              }
              if (dispatched.get(id) === pending) {
                dispatched.delete(id);
              }
            });
            return false;
          } catch (error) {
            log.warn(
              { jobId: job.id, noticeId: id, error: String(error) },
              "cron: deferred system event was refused",
            );
            return error instanceof OperatorRefusalError && (await postRefusal(id));
          } finally {
            if (!handedOff) {
              dispatched.delete(id);
            }
            requester?.release();
          }
        };
        const stale: string[] = [];
        for (const { key: id, value } of saved) {
          const changedConversation = value.conversation !== conversation;
          if (
            !value.custody ||
            changedConversation ||
            adopted.get(key)?.has(id) ||
            interruptedNotice(job, value)
          ) {
            withdrawAutomationSystemEvents("durableKey", id);
            if (value.custody || changedConversation || (await postRefusal(id))) {
              stale.push(id);
            }
            continue;
          }
          if (isParkedOverflow(job, value)) {
            if (value.custody.kind === "scheduled") {
              onOverflow?.();
            }
            continue;
          }
          if (paused && value.overflowForJobCreatedAtMs !== undefined) {
            continue;
          }
          if (dispatched.has(id) || (!incoming && !isDue(value.notBeforeRunAtMs, value))) {
            continue;
          }
          if (incoming || value.custody.kind === "scheduled") {
            queue(id, value);
          } else if (await dispatchRequester(id, { ...value, custody: value.custody })) {
            stale.push(id);
          }
        }
        if (stale.length) {
          await store.deleteKeys(stale);
          releaseRequesters(key, stale);
        }
        if (incoming) {
          prepared.assertCurrent();
          incoming.assertCurrent();
          const { id } = incoming;
          const notice = { ...incoming.notice, conversation };
          const outcome = queue(id, notice);
          if (outcome === "queued") {
            try {
              if (incoming.liveAuthority) {
                const live = liveRequesters.get(key) ?? new Map();
                live.set(id, {
                  authority: incoming.liveAuthority,
                  release: incoming.liveAuthority.retain?.() ?? (() => {}),
                });
                liveRequesters.set(key, live);
              }
              await store.register(id, notice, { assertCurrent: incoming.assertCurrent });
              incoming.runNoticeIds?.add(id);
            } catch (error) {
              withdrawAutomationSystemEvents("durableKey", id);
              releaseRequesters(key, [id]);
              throw error;
            }
          }
          incoming.coalescing?.onOutcome(outcome);
        }
      } finally {
        prepared.release();
      }
      return async () => {
        await Promise.all(
          [...dispatched.values()]
            .filter((pending) => pending.key === key && isDue(pending.runAtMs))
            .map((pending) => pending.settled),
        );
        await retire(key);
      };
    };
    return turns.enqueue(key, restore);
  };
  const deferSessionEvent: Defer = async (
    text,
    job,
    expectedTarget,
    assertCurrent,
    notBeforeRunAtMs,
    coalescing,
    createIfMissing,
  ) => {
    const scheduledRequester =
      expectedTarget && readSessionEventTargetScheduledRequesterRef(expectedTarget);
    const authority = expectedTarget && readSessionEventTargetOperatorAuthority(expectedTarget);
    const source = captureOrdinaryOperatorRecoverySource(authority);
    await restoreAndEnqueueNotices(job, {
      id: uuidv7(),
      runNoticeIds: runningNoticeIds(job),
      notice: {
        text,
        notBeforeRunAtMs,
        ...(coalescing && { revision: coalescing.revision }),
        ...(coalescing?.hookAction === "wake" && { wake: true as const }),
        custody: scheduledRequester
          ? { kind: "requester", requester: scheduledRequester }
          : source
            ? { kind: "manual", source }
            : automationEndsAfterSuccess(job)
              ? { kind: "scheduled", pendingHandoff: true }
              : { kind: "scheduled" },
      },
      liveAuthority: source?.kind === "unavailable" ? authority : undefined,
      expectedTarget,
      assertCurrent,
      coalescing,
      createIfMissing,
    });
  };

  const enqueueSessionEvent: NonNullable<CronServiceDeps["enqueueSessionEvent"]> = (text, opts) => {
    const { jobId, requireExactSessionKey, skipRepairAfterPost, noticeMode, ...eventOpts } =
      opts ?? {};
    const postFailed = {
      ok: false,
      error: "The notice writer could not post to the original conversation.",
    } as const;
    let retryableNoSend = true;
    const enqueue = async () => {
      const { agentId, sessionKey } = resolveCronTarget(opts);
      if (!agentId || !sessionKey) {
        throw new Error("Session event has no configured owner");
      }
      if (requireExactSessionKey && sessionKey !== eventOpts.sessionKey) {
        return {
          ok: false as const,
          error: "The recorded conversation changed; the notice and repair turn were not posted.",
        };
      }
      let expectedTarget = eventOpts.expectedTarget;
      if (jobId !== undefined) {
        const context = resolveGatewayContext?.();
        if (context) {
          const job = context.cron.getJob(jobId);
          if (!job) {
            return {
              ok: false as const,
              error: "The automation for this notice no longer exists.",
            };
          }
          expectedTarget = await captureCronJobTurnTarget({
            job,
            agentId,
            sessionKey,
            context,
            purpose: "notice",
          });
        } else {
          expectedTarget ??= await captureSessionEventTargetForHost(agentId, sessionKey, { env });
        }
      }
      let posted = false;
      if (jobId !== undefined && expectedTarget?.sessionId) {
        const { storePath, sessionId, lifecycleRevision } = expectedTarget;
        if (
          !storePath ||
          expectedTarget.agentId !== agentId ||
          expectedTarget.sessionKey !== sessionKey
        ) {
          return { ok: false as const, error: "Cron notice target does not match its destination" };
        }
        const { postSessionNotice } = await import("../sessions/session-notice.js");
        assertSessionEventTargetCurrent(expectedTarget);
        try {
          const request = {
            ownerPost:
              noticeMode === "owner-post"
                ? {
                    onRetryableNoSend: () => {
                      retryableNoSend = true;
                    },
                    onChannelRejected: () => {
                      log.warn(
                        { jobId },
                        "cron: channel rejected the notice before dispatch, posting privately",
                      );
                    },
                  }
                : undefined,
            config: getRuntimeConfig(),
            pluginId: "cron",
            generation: {
              agentId,
              sessionKey,
              storePath,
              sessionId,
              lifecycleRevision: lifecycleRevision ?? null,
            },
            notice: { type: "system-notice", text, data: {} },
            idempotencyKey: `cron-notice:${randomUUID()}`,
            ...(eventOpts.deliver !== false && expectedTarget.deliver !== false
              ? { deliver: {} }
              : {}),
          } satisfies Parameters<typeof postSessionNotice>[0];
          retryableNoSend = false;
          const result = await postSessionNotice(request);
          if (result.status === "skipped") {
            return postFailed;
          }
          if (result.status === "failed") {
            throw new Error(`${result.stage}: ${result.error}`);
          }
          if (skipRepairAfterPost || noticeMode) {
            return { ok: true as const };
          }
          posted = true;
        } catch (error) {
          if (noticeMode === "owner-post") {
            throw error;
          }
          log.warn({ jobId, error: String(error) }, "cron: notice was not posted directly");
        }
      }
      if (noticeMode === "owner-post") {
        return postFailed;
      }
      if (noticeMode === "post-or-queue") {
        enqueueSystemEvent(text, { sessionKey: resolveSystemEventQueueKey(sessionKey, agentId) });
        return { ok: true as const };
      }
      const receipt = enqueueSessionEventForHost(posted ? buildPostedNoticeInput(text) : text, {
        ...eventOpts,
        ...(expectedTarget ? { expectedTarget } : {}),
        agentId,
        sessionKey,
        ...(posted
          ? {
              source: "cron_failure_repair" as const,
              suppressErrorDelivery: true as const,
              replyExpectation: "optional" as const,
            }
          : { source: "cron" as const }),
      });
      const queued = receipt.settled.then((result) => {
        if (result.status === "completed") {
          return false;
        }
        log.warn({ result }, "Session event did not complete");
        const keepsText = posted ? !result.retryable : jobId !== undefined;
        if (!keepsText || result.status !== "failed" || result.executionStarted) {
          return false;
        }
        enqueueSystemEvent(text, { sessionKey: resolveSystemEventQueueKey(sessionKey, agentId) });
        return true;
      });
      const accepted = await receipt.accepted;
      return !accepted.ok && !posted && (await queued) ? { ok: true as const } : accepted;
    };
    const pending = enqueue();
    if (noticeMode !== "owner-post") {
      return pending;
    }
    return pending.catch((error: unknown) => {
      log.warn({ jobId, error: String(error) }, "cron: owner notice failed");
      return retryableNoSend ? postFailed : { ...postFailed, deliveryUnknown: true as const };
    });
  };
  return {
    resolveCronAgent,
    resolveCronTarget,
    deferSessionEvent,
    async deferredNoticeWarning(previous: CronStoredJob, job: CronStoredJob) {
      if (
        !isRecurringTimeSchedule(previous.schedule) ||
        automationEndsAfterSuccess(previous) ||
        !automationEndsAfterSuccess(job) ||
        !isJobEnabled(job)
      ) {
        return undefined;
      }
      const key = jobKey(job.id);
      try {
        const saved = await inbox(key).entries();
        if (!saved.length) {
          return undefined;
        }
        const conversation = await currentConversation(job);
        if (
          saved.some(
            ({ key: id, value }) =>
              value.revision !== undefined &&
              value.conversation === conversation &&
              waitingForRun(job, key, id, value),
          )
        ) {
          return "Saved. A single run may not deliver all waiting webhook notices.";
        }
      } catch (error) {
        log.warn({ jobId: job.id, error: String(error) }, "cron: could not check waiting notices");
      }
      return undefined;
    },
    async postScriptNotice(text: string, target: SessionEventTarget, assertCurrent: () => void) {
      const { agentId, sessionKey, storePath } = target;
      if (!agentId || !sessionKey || !storePath) {
        throw new Error(
          "Script notification has no original conversation; inspect its run result.",
        );
      }
      const assertNoticeCurrent = () => {
        assertCurrent();
        assertSessionEventTargetCurrent(target);
      };
      if (!target.sessionId) {
        const [{ prepareChatLease }, { chatRef }, { createGatewaySession }] = await Promise.all([
          import("../config/sessions/session-delivery-generation.js"),
          import("../sessions/chat-ref.js"),
          import("./session-create-service.js"),
        ]);
        assertNoticeCurrent();
        const lease = await prepareChatLease(chatRef({ agentId, sessionKey, storePath }), {
          env,
          absent: true,
        });
        let assertCreationCurrent = lease.assertCurrent;
        try {
          const created = await createGatewaySession({
            cfg: getRuntimeConfig(),
            getCurrentConfig: getRuntimeConfig,
            key: sessionKey,
            agentId,
            commandSource: "cron",
            operatorRoleActor: { kind: "system" },
            creation: { via: "cron" },
            commitGuard: () => {
              assertNoticeCurrent();
              assertCreationCurrent();
            },
            bindSharingCreation: (operation) => {
              assertCreationCurrent = lease.bindCreation(operation);
            },
          });
          if (!created.ok) {
            throw new Error(created.error.message);
          }
          target.sessionId = created.entry.sessionId;
          target.lifecycleRevision = created.entry.lifecycleRevision;
        } finally {
          lease.release();
        }
      }
      const { sessionId, lifecycleRevision } = target;
      const { postSessionNotice } = await import("../sessions/session-notice.js");
      assertNoticeCurrent();
      const result = await postSessionNotice({
        config: getRuntimeConfig(),
        pluginId: "cron",
        generation: {
          agentId,
          sessionKey,
          storePath,
          sessionId,
          lifecycleRevision: lifecycleRevision ?? null,
        },
        notice: { type: "system-notice", text, data: {} },
        idempotencyKey: `${SCRIPT_NOTICE_IDEMPOTENCY_PREFIX}${randomUUID()}`,
      });
      if (result.status !== "posted") {
        throw new Error(
          result.status === "failed"
            ? result.error
            : "The script notification's conversation ended.",
        );
      }
    },
    restoreDeferredSessionEvents: async (
      job: CronStoredJob,
      onOverflow?: () => void,
      resolvePickup?: (notBeforeRunAtMs: number, noticeId: string) => number | undefined,
    ) =>
      canReceiveDeferredSessionEvents(job) && job.state.runningAtMs !== undefined
        ? restoreAndEnqueueNotices(job, undefined, onOverflow, resolvePickup)
        : undefined,
    async releaseDeferredSessionEvents() {
      await Promise.all(
        [
          ...new Set([...liveRequesters.keys(), ...[...dispatched.values()].map(({ key }) => key)]),
        ].map((key) =>
          turns.enqueue(key, async () => {
            cancelDispatches(key);
            releaseRequesters(key);
          }),
        ),
      );
    },
    rescheduleDeferredSessionEvents(
      jobId: string,
      from: number | ReadonlySet<string> | undefined,
      to: DeferredNoticePickup,
      overflowForJobCreatedAtMs?: number,
    ) {
      const key = jobKey(jobId);
      return turns.enqueue(key, async () => {
        const store = inbox(key);
        const cancelled = typeof from === "number" ? cancelDispatches(key) : undefined;
        const { toMs, edit, hookTo } =
          typeof to === "number" ? { toMs: to, edit: undefined, hookTo: to } : to;
        const saved = await store.entries();
        const entries = edit
          ? saved.filter(({ value }) => !isParkedOverflow(edit.previousJob, value))
          : saved;
        const previousJob = edit?.previousJob;
        let moveFrom = edit ? edit.nowMs + 1 : -1;
        if (edit && (edit.previousJob.state.nextRunAtMs ?? Infinity) <= edit.nowMs) {
          let latestPickup = -1;
          for (const { key: id, value } of entries) {
            if (value.revision !== undefined && waitingForRun(edit.previousJob, key, id, value)) {
              latestPickup = Math.max(latestPickup, value.notBeforeRunAtMs);
            }
          }
          moveFrom = Math.min(edit.nowMs, latestPickup);
        }
        const runningAtMs = previousJob && activeOccurrenceAtMs(previousJob);
        for (const { key: id, value } of entries) {
          const hook = value.revision !== undefined && value.custody?.kind === "scheduled";
          const pickup = hook ? hookTo : toMs;
          const matches =
            hook && previousJob
              ? waitingForRun(previousJob, key, id, value) &&
                value.notBeforeRunAtMs >= moveFrom &&
                value.notBeforeRunAtMs > (runningAtMs ?? -1) &&
                value.notBeforeRunAtMs !== pickup
              : typeof from === "number"
                ? value.notBeforeRunAtMs === from
                : from?.has(id);
          if (pickup !== undefined && (matches || cancelled?.has(id))) {
            const observed = await store.observe(id);
            if (!observed.value) {
              continue;
            }
            const { overflowForJobCreatedAtMs: _previous, ...notice } = observed.value;
            const result = await store.compareAndApply(id, observed.comparison, {
              operation: "update",
              action: "set",
              value: {
                ...notice,
                notBeforeRunAtMs: pickup,
                ...(overflowForJobCreatedAtMs !== undefined && { overflowForJobCreatedAtMs }),
              },
            });
            if (result.status === "conflict" && result.current.value) {
              throw new Error("Deferred notice changed while moving its deadline");
            }
            withdrawAutomationSystemEvents("durableKey", id);
          }
        }
      });
    },
    moveDeferredSessionEvents(
      from: CronStoredJob,
      findReceiver: Parameters<NonNullable<CronServiceDeps["moveDeferredSessionEvents"]>>[1],
    ) {
      const fromKey = jobKey(from.id);
      return turns.enqueue(fromKey, async () => {
        const source = inbox(fromKey);
        const runningAtMs = activeOccurrenceAtMs(from) ?? -1;
        const waiting = (await source.entries()).filter(
          ({ key: id, value }) =>
            value.wake &&
            value.overflowForJobCreatedAtMs === undefined &&
            value.notBeforeRunAtMs > runningAtMs &&
            waitingForRun(from, fromKey, id, value),
        );
        if (!waiting.length) {
          return;
        }
        const { agentId, sessionKey } = resolveReceiver(from);
        const receiver = agentId && sessionKey && findReceiver({ agentId, sessionKey });
        if (!receiver) {
          return;
        }
        const { job, notBeforeRunAtMs, revision } = receiver;
        const toKey = jobKey(job.id);
        await turns.enqueue(toKey, async () => {
          const target = await captureSessionEventTargetForHost(agentId, sessionKey, { env });
          const oldConversation = conversationFor(from, target);
          const conversation = conversationFor(job, target);
          const destination = inbox(toKey);
          const pending = (await destination.entries()).filter(
            ({ key: id, value }) =>
              value.conversation === conversation &&
              !isParkedOverflow(job, value) &&
              waitingForRun(job, toKey, id, value),
          );
          const repeats = pending.filter(
            ({ value }) =>
              value.wake &&
              value.revision === revision &&
              value.notBeforeRunAtMs === notBeforeRunAtMs,
          );
          const single = automationEndsAfterSuccess(job);
          let count = pending.length;
          let chars = 0;
          for (const { value } of pending) {
            if (value.notBeforeRunAtMs <= notBeforeRunAtMs) {
              chars += estimateStringChars(value.text) + 1;
            }
          }
          let full = false;
          const moved: string[] = [];
          const dropped: string[] = [];
          for (const { key: id, value } of waiting.toSorted((a, b) => a.key.localeCompare(b.key))) {
            if (value.conversation !== oldConversation) {
              continue;
            }
            const repeat = repeats.find((candidate) => candidate.value.text === value.text);
            if (repeat) {
              repeats.splice(repeats.indexOf(repeat), 1);
              const older = id.localeCompare(repeat.key) < 0;
              dropped.push(older ? repeat.key : id);
              if (older) {
                moved.push(id);
              }
              continue;
            }
            const noticeChars = estimateStringChars(value.text);
            full ||=
              count === MAX_EVENTS ||
              (single && chars + noticeChars > AUTOMATION_NOTICE_PROMPT_CHARS);
            if (full) {
              continue;
            }
            count += 1;
            chars += noticeChars + 1;
            moved.push(id);
          }
          if (!moved.length && !dropped.length) {
            return;
          }
          const running = runningNoticeIds(job);
          for (const id of [...moved, ...dropped]) {
            withdrawAutomationSystemEvents("durableKey", id);
          }
          for (const id of moved) {
            running?.add(id);
          }
          await patchCorePluginStateEntries<Notice>(
            source,
            moved,
            {
              conversation,
              notBeforeRunAtMs,
              revision,
              custody: single ? { kind: "scheduled", pendingHandoff: true } : { kind: "scheduled" },
            },
            () => {},
            { to: destination, deleteKeys: dropped },
          );
        });
      });
    },
    planDeferredSessionEventEdit(job: CronStoredJob) {
      const key = jobKey(job.id);
      return turns.enqueue(key, async () => {
        const overflow = new Set<string>();
        const discardOnEdit: string[] = [];
        const entries = await inbox(key).entries();
        const conversation = entries.length ? await currentConversation(job) : undefined;
        for (const { key: id, value } of entries) {
          const waiting = waitingForRun(job, key, id, value);
          if (
            waiting &&
            value.overflowForJobCreatedAtMs === job.createdAtMs &&
            value.conversation === conversation
          ) {
            overflow.add(id);
          } else if (!isJobEnabled(job) || (value.custody?.kind === "scheduled" && !waiting)) {
            discardOnEdit.push(id);
          }
        }
        return { overflow, discardOnEdit };
      });
    },
    discardDeferredSessionEvents(jobId: string, scope?: "live") {
      const key = jobKey(jobId);
      return turns.enqueue(key, async () => {
        withdrawAutomationSystemEvents("receiverKey", key);
        cancelDispatches(key);
        if (scope !== "live") {
          await inbox(key).clear();
        }
        releaseRequesters(key);
        adopted.delete(key);
      });
    },
    enqueueSessionEvent,
  };
}

function buildPostedNoticeInput(text: string): string {
  return [
    "Automation notice from the scheduler, not a user message. It is already shown to the user in this conversation, with what they need to do: do not repeat, paraphrase or acknowledge it.",
    `If you can fix the cause yourself, do it and reply with one line saying what you changed. Leave a disabled automation disabled unless you fixed its cause. Otherwise reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
    wrapPromptDataBlock({ label: "Notice shown to the user", text, maxChars: 4_000 }),
  ].join("\n");
}
