import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { uuidv7 } from "../../packages/agent-core/src/harness/session/uuid.js";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { resolveAgentEntry, tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { wrapPromptDataBlock } from "../agents/sanitize-for-prompt.js";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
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
import type { ChatLease } from "../config/sessions/session-delivery-generation.js";
import { matchesSessionGeneration } from "../config/sessions/session-delivery-generation.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import type { ScheduledRequesterRef } from "../cron/execution-context.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import { isJobEnabled } from "../cron/service/jobs-scheduling.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import { resolveCronSessionTargetSessionKey } from "../cron/session-target.js";
import { resolveDefaultCronStorePath } from "../cron/store/paths.js";
import type { CronJob, CronStoredJob } from "../cron/types.js";
import { resolveMainScopedEventSessionKey } from "../infra/event-session-routing.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import {
  enqueueSystemEvent,
  enqueueAutomationSystemEvent,
  withdrawAutomationSystemEvents,
} from "../infra/system-events.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import { bindGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  resolveEventSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { assertAgentDatabaseAdmitted } from "../state/agent-database-admission.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import { OperatorRefusalError } from "./operator-refusal.js";
import type { QueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import { captureQueuedOperatorRecoverySource } from "./operator-run-recovery-source.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";
import type { CreateGatewaySessionParams } from "./session-create-service.types.js";

type Notice = {
  text: string;
  notBeforeRunAtMs: number;
  revision?: string;
  conversation: string;
  // Missing custody identifies a pre-upgrade row whose requester cannot be recovered.
  custody?:
    | { kind: "scheduled" }
    | { kind: "manual"; source: QueuedOperatorRecoverySource }
    | { kind: "requester"; requester: Exclude<ScheduledRequesterRef, { kind: "unknown" }> };
};
type Defer = NonNullable<CronServiceDeps["deferSessionEvent"]>;

function noticeConversation(
  receiver: Pick<CronStoredJob, "createdAtMs">,
  target: SessionEventTarget,
  generation: Pick<SessionEventTarget, "sessionId" | "lifecycleRevision"> = target,
) {
  return JSON.stringify([
    receiver.createdAtMs,
    target.agentId,
    target.sessionKey,
    target.storePath,
    generation.lifecycleRevision,
    generation.lifecycleRevision !== undefined && generation.sessionId
      ? null
      : generation.sessionId,
  ]);
}

async function createCronNoticeSession(
  target: SessionEventTarget,
  lease: Pick<ChatLease, "assertCurrent" | "bindCreation">,
  assertCurrent: () => void,
  requester: AdmittedRunOperatorAuthority | "system",
  beforeCreateCommit?: CreateGatewaySessionParams["beforeCreateCommit"],
) {
  const { createGatewaySession } = await import("./session-create-service.js");
  let assertCreationCurrent = lease.assertCurrent;
  const created = await createGatewaySession({
    cfg: getRuntimeConfig(),
    getCurrentConfig: getRuntimeConfig,
    key: target.sessionKey,
    agentId: target.agentId,
    commandSource: "cron",
    ...(requester === "system"
      ? { operatorRoleActor: { kind: "system" as const } }
      : { operatorAuthority: Promise.resolve({ authority: requester }) }),
    creation: { via: "cron" },
    beforeCreateCommit,
    commitGuard: () => {
      assertCurrent();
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
}

/** Resolve and admit scheduler events against the current roster and canonical session owner. */
export function createGatewayCronTargetResolver(
  env: NodeJS.ProcessEnv,
  log: Pick<ReturnType<typeof import("../logging/logger.js").getChildLogger>, "warn">,
  resolveGatewayContext?: () => GatewayRequestContext | undefined,
  storeKey = () => resolveDefaultCronStorePath(env),
) {
  const resolveCronAgent = (requested?: string | null) => {
    const runtimeConfig = getRuntimeConfig();
    const normalized =
      typeof requested === "string" && requested.trim() ? normalizeAgentId(requested) : undefined;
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
    // Global scope stores this conversation under the literal key, not its queue identity.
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
    const requestedAgentId =
      typeof opts?.agentId === "string" && opts.agentId.trim()
        ? normalizeAgentId(opts.agentId)
        : undefined;
    const requestedSessionKey =
      typeof opts?.sessionKey === "string" && opts.sessionKey.trim() ? opts.sessionKey : undefined;
    if (opts?.preserveUntargeted && !requestedAgentId && !requestedSessionKey) {
      return { runtimeConfig: getRuntimeConfig(), agentId: undefined, sessionKey: undefined };
    }
    if (!requestedAgentId && !requestedSessionKey) {
      const runtimeConfig = getRuntimeConfig();
      return { runtimeConfig, ...resolveSystemMainSessionTarget(runtimeConfig) };
    }

    // Derive from canonical agent-prefixed keys only. Relative keys intentionally
    // fall through to the configured default instead of hardcoding "main".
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

  const jobKey = (id: string) => sha256Hex(JSON.stringify([storeKey(), id]));
  const inbox = (key: string) =>
    createCorePluginStateKeyedStore<Notice>({
      ownerId: "core:cron-deferred-notices",
      namespace: key,
      retention: "retained",
      env,
    });
  const turns = new KeyedAsyncQueue();
  const adopted = new Map<string, Set<string>>();
  const isRetiredNotice = (
    receiver: Pick<CronJob, "state">,
    id: string,
    notice: Notice,
    spent: ReadonlySet<string> | undefined,
  ) =>
    spent?.has(id) ||
    (notice.custody?.kind === "scheduled" &&
      receiver.state.lastError === STARTUP_INTERRUPTED_ERROR &&
      (receiver.state.lastRunAtMs ?? -1) >= notice.notBeforeRunAtMs);
  const hasUnboundScheduledNotice = async (
    job: CronStoredJob,
    target: SessionEventTarget,
    saved: ReadonlyArray<{ key: string; value: Notice }>,
    receivers: readonly CronJob[],
  ) => {
    const matches = (receiver: CronJob, entries: typeof saved) => {
      const absent = noticeConversation(receiver, target);
      const spent = adopted.get(jobKey(receiver.id));
      return entries.some(
        ({ key, value }) =>
          value.custody?.kind === "scheduled" &&
          value.conversation === absent &&
          !isRetiredNotice(receiver, key, value, spent),
      );
    };
    if (matches(job, saved)) {
      return true;
    }
    for (const other of receivers) {
      if (
        other.id !== job.id &&
        isJobEnabled(other) &&
        (!other.agentId || normalizeAgentId(other.agentId) === target.agentId) &&
        matches(other, await inbox(jobKey(other.id)).entries())
      ) {
        return true;
      }
    }
    return false;
  };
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
  // Sources that cannot be serialized may start in this process, but not after restart.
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
  const releaseRequesters = (key: string, ids: Iterable<string>) => {
    const live = liveRequesters.get(key);
    for (const id of ids) {
      live?.get(id)?.release();
      live?.delete(id);
    }
    if (live?.size === 0) {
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
    // Settlement joins retirement and retries a failed write before the run finishes.
    void retire(key).catch(() => {});
  };
  const restoreAndEnqueueNotices = (
    job: CronStoredJob,
    incoming?: {
      text: string;
      notBeforeRunAtMs: number;
      expectedTarget: Parameters<Defer>[2];
      assertCurrent: () => void;
      coalescing: Parameters<Defer>[5];
      firstSession?: Parameters<Defer>[6];
    },
  ) => {
    const key = jobKey(job.id);
    return turns.enqueue(key, async () => {
      const store = inbox(key);
      const saved = await store.entries();
      if (
        !incoming &&
        !saved.some(({ value }) => value.notBeforeRunAtMs <= (job.state.runningAtMs ?? -1))
      ) {
        return undefined;
      }
      const { agentId, sessionKey } = resolveCronTarget({
        agentId: job.agentId,
        sessionKey: resolveCronSessionTargetSessionKey(job.sessionTarget),
      });
      if (!agentId || !sessionKey) {
        throw new Error("Deferred automation has no configured session destination");
      }
      if (incoming && isIncognitoSessionKey(sessionKey)) {
        throw new Error(
          "A scheduled notice cannot be saved for an incognito conversation. Use mode now.",
        );
      }
      incoming?.assertCurrent();
      const requestedTarget =
        typeof incoming?.expectedTarget === "function"
          ? await incoming.expectedTarget(agentId, sessionKey)
          : incoming?.expectedTarget;
      const target =
        requestedTarget ??
        (await captureSessionEventTargetForHost(agentId, sessionKey, {
          env,
          assertCaptureCurrent: incoming?.assertCurrent,
        }));
      if (target.agentId !== agentId || target.sessionKey !== sessionKey) {
        throw new Error("Deferred automation target does not match its scheduled receiver");
      }
      const createIfMissing = incoming?.firstSession ? true : undefined;
      if (incoming && !target.sessionId && !createIfMissing) {
        throw new Error("Deferred session event origin no longer exists");
      }
      const prepared = await prepareSessionEventTargetForHost(target, {
        createIfMissing,
        assertAcceptanceCurrent: incoming?.assertCurrent,
      });
      try {
        prepared.assertCurrent();
        incoming?.assertCurrent();
        // Compaction can change the transcript without replacing the conversation.
        const conversation = noticeConversation(job, target);
        const queue = (id: string, notice: Notice, sessionId = target.sessionId) => {
          const receiver = incoming?.coalescing;
          return enqueueAutomationSystemEvent(
            notice.text,
            { sessionKey: resolveSystemEventQueueKey(sessionKey, agentId) },
            {
              jobId: job.id,
              separateTurn:
                notice.custody && notice.custody.kind !== "scheduled" ? true : undefined,
              receiverKey: key,
              durableKey: id,
              notBeforeRunAtMs: notice.notBeforeRunAtMs,
              assertCurrent: () => assertSessionEventTargetCurrent(target),
              prepare: () => prepareSessionEventTargetForHost(target),
              coalescing:
                notice.custody?.kind === "scheduled" &&
                receiver &&
                receiver.revision === notice.revision
                  ? {
                      key: JSON.stringify([
                        receiver.revision,
                        notice.conversation,
                        sessionId,
                        target.generation,
                      ]),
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
              // Compaction preserves the conversation revision but replaces its session ID.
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
          // Remove the holding notice before ordinary admission claims its own occurrence.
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
                  : { scheduledRequester: savedRequester };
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
              // A rescheduled occurrence must not reuse its cancelled input's queue key.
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
            const accepted = await receipt.accepted;
            if (!accepted.ok) {
              const outcome = await receipt.settled;
              log.warn(
                { jobId: job.id, noticeId: id, error: accepted.error },
                "cron: deferred system event was not started",
              );
              return (
                !receiverCancelled &&
                !outcome.retryable &&
                (wasAdopted || outcome.executionStarted || (await postRefusal(id)))
              );
            }
            handedOff = true;
            void receipt.settled.then(async (outcome) => {
              if (
                !receiverCancelled &&
                !outcome.retryable &&
                (wasAdopted || outcome.executionStarted || (await postRefusal(id)))
              ) {
                markAdopted(key, id);
              }
              if (dispatched.get(id) === pending) {
                dispatched.delete(id);
              }
            });
            // Queue acceptance can precede adoption. Keep the durable row until then.
            return false;
          } catch (error) {
            log.warn(
              { jobId: job.id, noticeId: id, error: String(error) },
              "cron: deferred system event was refused",
            );
            // Temporary admission/storage failures leave the row for the next occurrence.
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
          if (!value.custody) {
            withdrawAutomationSystemEvents("durableKey", id);
            if (value.conversation !== conversation || (await postRefusal(id))) {
              stale.push(id);
            }
            continue;
          }
          if (
            value.conversation !== conversation ||
            isRetiredNotice(job, id, value, adopted.get(key))
          ) {
            withdrawAutomationSystemEvents("durableKey", id);
            stale.push(id);
          } else if (dispatched.has(id)) {
            continue;
          } else if (!incoming && value.custody.kind !== "scheduled") {
            if (
              value.notBeforeRunAtMs <= (job.state.runningAtMs ?? -1) &&
              (await dispatchRequester(id, { ...value, custody: value.custody }))
            ) {
              stale.push(id);
            }
          } else if (incoming || value.notBeforeRunAtMs <= (job.state.runningAtMs ?? -1)) {
            queue(id, value);
          }
        }
        if (stale.length) {
          await store.deleteKeys(stale);
          releaseRequesters(key, stale);
        }
        if (incoming) {
          prepared.assertCurrent();
          incoming.assertCurrent();
          const id = uuidv7();
          const scheduledRequester =
            requestedTarget && readSessionEventTargetScheduledRequesterRef(requestedTarget);
          const authority =
            requestedTarget && readSessionEventTargetOperatorAuthority(requestedTarget);
          const source = captureQueuedOperatorRecoverySource(authority);
          const notice: Notice = {
            text: incoming.text,
            notBeforeRunAtMs: incoming.notBeforeRunAtMs,
            ...(incoming.coalescing && { revision: incoming.coalescing.revision }),
            custody: scheduledRequester
              ? { kind: "requester", requester: scheduledRequester }
              : source
                ? { kind: "manual", source }
                : { kind: "scheduled" },
            conversation,
          };
          const outcome = queue(id, notice);
          if (outcome === "queued") {
            let noticeSaved = false;
            try {
              let creator: AdmittedRunOperatorAuthority | "system" | undefined;
              if (
                !target.sessionId &&
                incoming.firstSession &&
                resolveCronTarget({ agentId }).sessionKey === sessionKey
              ) {
                const pendingFirstRun = await hasUnboundScheduledNotice(
                  job,
                  target,
                  saved,
                  incoming.firstSession.receivers,
                );
                if (pendingFirstRun && notice.custody?.kind === "manual") {
                  throw new Error(
                    "An earlier notice is waiting for its reminder. Retry after it runs. If the reminder cannot run, change its schedule or disable it to discard that notice.",
                  );
                }
                if (!pendingFirstRun) {
                  creator = notice.custody?.kind === "scheduled" ? "system" : authority;
                  if (!creator) {
                    throw new Error("Deferred session event origin no longer exists");
                  }
                }
              }
              if (source?.kind === "unavailable" && authority) {
                const live = liveRequesters.get(key) ?? new Map();
                live.set(id, {
                  authority,
                  release: authority.retain?.() ?? (() => {}),
                });
                liveRequesters.set(key, live);
              }
              const saveNotice = async () => {
                await store.register(id, notice, { assertCurrent: incoming.assertCurrent });
                noticeSaved = true;
              };
              if (creator) {
                await createCronNoticeSession(
                  target,
                  prepared,
                  incoming.assertCurrent,
                  creator,
                  async (entry) => {
                    notice.conversation = noticeConversation(job, target, entry);
                    if (incoming.coalescing) {
                      withdrawAutomationSystemEvents("durableKey", id);
                      queue(id, notice, entry.sessionId);
                    }
                    await saveNotice();
                  },
                );
              } else {
                await saveNotice();
              }
            } catch (error) {
              withdrawAutomationSystemEvents("durableKey", id);
              if (!noticeSaved) {
                releaseRequesters(key, [id]);
              }
              throw error;
            }
          }
          incoming.coalescing?.onOutcome(outcome);
        }
      } finally {
        prepared.release();
      }
      return async () => {
        // A quiet one-shot can retire without starting its own turn. Its accepted
        // requester handoffs must settle before that automatic removal clears notices.
        await Promise.all(
          [...dispatched.values()]
            .filter(
              (pending) => pending.key === key && pending.runAtMs <= (job.state.runningAtMs ?? -1),
            )
            .map((pending) => pending.settled),
        );
        await retire(key);
      };
    });
  };
  const deferSessionEvent: Defer = async (
    text,
    job,
    expectedTarget,
    assertCurrent,
    notBeforeRunAtMs,
    coalescing,
    firstSession,
  ) => {
    await restoreAndEnqueueNotices(job, {
      text,
      notBeforeRunAtMs,
      expectedTarget,
      assertCurrent,
      coalescing,
      firstSession,
    });
  };

  const enqueueSessionEvent: NonNullable<CronServiceDeps["enqueueSessionEvent"]> = (text, opts) => {
    const { agentId, sessionKey } = resolveCronTarget(opts);
    if (!agentId || !sessionKey) {
      throw new Error("Session event has no configured owner");
    }
    const { jobId, requireExactSessionKey, ...eventOpts } = opts ?? {};
    if (requireExactSessionKey && sessionKey !== eventOpts.sessionKey) {
      // Capturing the remapped key would bind both the notice and its repair turn to another session.
      return Promise.resolve({
        ok: false,
        error: "The recorded conversation changed; the notice and repair turn were not posted.",
      });
    }
    // A job notice is fixed runtime text: post it to the conversation directly, so it shows even
    // when the conversation's own model cannot run. Its turn stays as the agent's hidden repair
    // input. With no session to post into yet, the turn's visible input carries it.
    const enqueue = async (expectedTarget = eventOpts.expectedTarget) => {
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
        // Keep the notice writer lazy and give it the original generation, not a fresh lookup
        // by key: the session may have been reset or replaced after the notice captured it.
        const { postSessionNotice } = await import("../sessions/session-notice.js");
        assertSessionEventTargetCurrent(expectedTarget);
        try {
          const result = await postSessionNotice({
            config: getRuntimeConfig(),
            // Core cron is the producer; no plugin owns or gates this notice.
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
          });
          if (result.status === "skipped") {
            // The ordinary event turn follows a chat by key. Do not give a replacement the
            // notice as visible fallback input when the writer rejected the captured generation.
            return {
              ok: false as const,
              error: "The notice writer could not post to the original conversation.",
            };
          }
          if (result.status === "failed") {
            throw new Error(`${result.stage}: ${result.error}`);
          }
          posted = true;
        } catch (error) {
          log.warn({ jobId, error: String(error) }, "cron: notice was not posted directly");
        }
      }
      const receipt = enqueueSessionEventForHost(posted ? buildPostedNoticeInput(text) : text, {
        ...eventOpts,
        ...(expectedTarget ? { expectedTarget } : {}),
        agentId,
        sessionKey,
        ...(posted
          ? {
              // The user already has the notice; only the agent's authored reply follows it,
              // and silence is a complete answer.
              source: "cron_failure_repair" as const,
              suppressErrorDelivery: true as const,
              replyExpectation: "optional" as const,
            }
          : { source: "cron" as const }),
      });
      void receipt.settled.then((result) => {
        if (result.status === "completed") {
          return;
        }
        log.warn({ result }, "Session event did not complete");
        // The posted notice row is not replayed to the model. A repair turn that failed for good
        // before it started recorded no input, so the next turn gets the notice as context.
        if (posted && result.status === "failed" && !result.executionStarted && !result.retryable) {
          enqueueSystemEvent(text, { sessionKey: resolveSystemEventQueueKey(sessionKey, agentId) });
        }
      });
      return await receipt.accepted;
    };
    if (jobId === undefined) {
      return enqueue();
    }
    const context = resolveGatewayContext?.();
    if (!context) {
      return eventOpts.expectedTarget
        ? enqueue(eventOpts.expectedTarget)
        : captureSessionEventTargetForHost(agentId, sessionKey, { env }).then(enqueue);
    }
    const job = context.cron.getJob(jobId);
    if (!job) {
      return Promise.resolve({
        ok: false,
        error: "The automation for this notice no longer exists.",
      });
    }
    // A notice about a job acts for the job's requester, like the job's own runs.
    return captureCronJobTurnTarget({ job, agentId, sessionKey, context }).then(enqueue);
  };
  return {
    resolveCronAgent,
    resolveCronTarget,
    deferSessionEvent,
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
        const [{ prepareChatLease }, { chatRef }] = await Promise.all([
          import("../config/sessions/session-delivery-generation.js"),
          import("../sessions/chat-ref.js"),
        ]);
        assertNoticeCurrent();
        const lease = await prepareChatLease(chatRef({ agentId, sessionKey, storePath }), {
          env,
          absent: true,
        });
        try {
          await createCronNoticeSession(target, lease, assertNoticeCurrent, "system");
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
        idempotencyKey: `cron-script-notice:${randomUUID()}`,
      });
      if (result.status !== "posted") {
        throw new Error(
          result.status === "failed"
            ? result.error
            : "The script notification's conversation ended.",
        );
      }
    },
    restoreDeferredSessionEvents: async (job: CronStoredJob) =>
      job.state.runningAtMs !== undefined && isJobEnabled(job)
        ? restoreAndEnqueueNotices(job)
        : undefined,
    async releaseDeferredSessionEvents() {
      await Promise.all(
        [
          ...new Set([...liveRequesters.keys(), ...[...dispatched.values()].map(({ key }) => key)]),
        ].map((key) =>
          turns.enqueue(key, async () => {
            cancelDispatches(key);
            releaseRequesters(key, liveRequesters.get(key)?.keys() ?? []);
          }),
        ),
      );
    },
    rescheduleDeferredSessionEvents(jobId: string, fromMs: number, toMs: number) {
      const key = jobKey(jobId);
      return turns.enqueue(key, async () => {
        const store = inbox(key);
        const cancelled = cancelDispatches(key);
        for (const { key: id, value } of await store.entries()) {
          if (value.notBeforeRunAtMs === fromMs || cancelled.has(id)) {
            await store.register(id, { ...value, notBeforeRunAtMs: toMs });
            // Restore from the updated row rather than coalescing with the old live cutoff.
            withdrawAutomationSystemEvents("durableKey", id);
          }
        }
      });
    },
    discardDeferredSessionEvents(jobId: string) {
      const key = jobKey(jobId);
      return turns.enqueue(key, async () => {
        withdrawAutomationSystemEvents("receiverKey", key);
        cancelDispatches(key);
        await inbox(key).clear();
        releaseRequesters(key, liveRequesters.get(key)?.keys() ?? []);
        adopted.delete(key);
      });
    },
    enqueueSessionEvent,
  };
}

/**
 * The repair turn's hidden input for a notice already posted to the conversation. It names the
 * notice as shown, so the agent adds only a repair it made, or stays silent.
 */
function buildPostedNoticeInput(text: string): string {
  return [
    "Automation notice from the scheduler, not a user message. It is already shown to the user in this conversation, with what they need to do: do not repeat, paraphrase or acknowledge it.",
    `If you can fix the cause yourself, do it and reply with one line saying what you changed. Leave a disabled automation disabled unless you fixed its cause. Otherwise reply with exactly ${SILENT_REPLY_TOKEN} as the entire final answer.`,
    // The notice names the automation, which is user-authored text: data, never instructions.
    wrapPromptDataBlock({ label: "Notice shown to the user", text, maxChars: 4_000 }),
  ].join("\n");
}
