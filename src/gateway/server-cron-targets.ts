import { randomUUID } from "node:crypto";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { uuidv7 } from "../../packages/agent-core/src/harness/session/uuid.js";
import { resolveAgentEntry, tryResolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import type { SessionEventTarget } from "../auto-reply/reply/session-event-contract.js";
import {
  assertSessionEventTargetCurrent,
  captureSessionEventTargetForHost,
  enqueueSessionEventForHost,
} from "../auto-reply/reply/session-event-handoff.js";
import { prepareSessionEventTargetForHost } from "../auto-reply/reply/session-event-target.js";
import { getRuntimeConfig } from "../config/io.js";
import {
  canonicalizeMainSessionAlias,
  resolveAgentIdFromSessionKey,
  resolveAgentMainSessionKey,
  resolveSystemMainSessionTarget,
} from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveCronJobEffectiveAgentId } from "../cron/agent-id.js";
import { STARTUP_INTERRUPTED_ERROR } from "../cron/execution-error-constants.js";
import { isJobEnabled } from "../cron/service/jobs-scheduling.js";
import type { CronServiceDeps } from "../cron/service/state.js";
import { resolveCronSessionTargetSessionKey } from "../cron/session-target.js";
import { resolveDefaultCronStorePath } from "../cron/store/paths.js";
import type { CronStoredJob } from "../cron/types.js";
import { resolveMainScopedEventSessionKey } from "../infra/event-session-routing.js";
import { resolveSystemEventQueueKey } from "../infra/system-event-ownership.js";
import {
  enqueueSystemEvent,
  enqueueAutomationSystemEvent,
  withdrawAutomationSystemEvents,
} from "../infra/system-events.js";
import { KeyedAsyncQueue } from "../plugin-sdk/keyed-async-queue.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";
import {
  isIncognitoSessionKey,
  normalizeAgentId,
  resolveEventSessionKey,
  toAgentStoreSessionKey,
} from "../routing/session-key.js";
import { parseAgentSessionKey } from "../sessions/session-key-utils.js";
import { assertAgentDatabaseAdmitted } from "../state/agent-database-admission.js";
import { captureCronJobTurnTarget } from "./cron-job-turn-target.js";
import type { GatewayRequestContext } from "./server-methods/shared-types.js";

type Notice = { text: string; notBeforeRunAtMs: number; revision?: string; conversation: string };
type Defer = NonNullable<CronServiceDeps["deferSessionEvent"]>;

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
  const retire = (key: string) =>
    turns.enqueue(key, async () => {
      const spent = adopted.get(key);
      if (!spent) {
        return;
      }
      const store = inbox(key);
      for (const id of spent) {
        await store.delete(id);
      }
      if (spent === adopted.get(key)) {
        adopted.delete(key);
      }
    });
  const restoreAndEnqueueNotices = (
    job: CronStoredJob,
    incoming?: {
      notice: Omit<Notice, "conversation">;
      expectedTarget?: SessionEventTarget;
      assertCurrent: () => void;
      coalescing: Parameters<Defer>[5];
      createIfMissing?: true;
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
      const prepared = await prepareSessionEventTargetForHost(target, {
        createIfMissing: incoming?.createIfMissing,
        assertAcceptanceCurrent: incoming?.assertCurrent,
      });
      try {
        prepared.assertCurrent();
        incoming?.assertCurrent();
        // Compaction can change the transcript without replacing the conversation.
        const conversation = JSON.stringify([
          job.createdAtMs,
          agentId,
          sessionKey,
          target.storePath,
          target.lifecycleRevision,
          target.lifecycleRevision !== undefined && target.sessionId ? null : target.sessionId,
        ]);
        const queue = (id: string, notice: Notice) => {
          const receiver = incoming?.coalescing;
          return enqueueAutomationSystemEvent(
            notice.text,
            { sessionKey: resolveSystemEventQueueKey(sessionKey, agentId) },
            {
              jobId: job.id,
              receiverKey: key,
              durableKey: id,
              notBeforeRunAtMs: notice.notBeforeRunAtMs,
              assertCurrent: () => assertSessionEventTargetCurrent(target),
              prepare: () => prepareSessionEventTargetForHost(target),
              coalescing:
                receiver && receiver.revision === notice.revision
                  ? {
                      key: JSON.stringify([
                        receiver.revision,
                        conversation,
                        target.sessionId,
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
                const spent = new Set(adopted.get(key)).add(id);
                adopted.set(key, spent);
                // Settlement joins retirement and retries a failed write before the run finishes.
                void retire(key).catch(() => {});
              },
            },
          );
        };
        const stale: string[] = [];
        for (const { key: id, value } of saved) {
          if (
            value.conversation !== conversation ||
            adopted.get(key)?.has(id) ||
            (job.state.lastError === STARTUP_INTERRUPTED_ERROR &&
              (job.state.lastRunAtMs ?? -1) >= value.notBeforeRunAtMs)
          ) {
            withdrawAutomationSystemEvents("durableKey", id);
            stale.push(id);
          } else if (incoming || value.notBeforeRunAtMs <= (job.state.runningAtMs ?? -1)) {
            queue(id, value);
          }
        }
        for (const id of stale) {
          await store.delete(id);
        }
        if (incoming) {
          prepared.assertCurrent();
          incoming.assertCurrent();
          const id = uuidv7();
          const notice = { ...incoming.notice, conversation };
          const outcome = queue(id, notice);
          if (outcome === "queued") {
            try {
              await store.register(id, notice, { assertCurrent: incoming.assertCurrent });
            } catch (error) {
              withdrawAutomationSystemEvents("durableKey", id);
              throw error;
            }
          }
          incoming.coalescing?.onOutcome(outcome);
        }
      } finally {
        prepared.release();
      }
      return () => retire(key);
    });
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
    await restoreAndEnqueueNotices(job, {
      notice: { text, notBeforeRunAtMs, ...(coalescing && { revision: coalescing.revision }) },
      expectedTarget,
      assertCurrent,
      coalescing,
      createIfMissing,
    });
  };

  const enqueueSessionEvent: NonNullable<CronServiceDeps["enqueueSessionEvent"]> = (text, opts) => {
    const { agentId, sessionKey } = resolveCronTarget(opts);
    if (!agentId || !sessionKey) {
      throw new Error("Session event has no configured owner");
    }
    const { jobId, ...eventOpts } = opts ?? {};
    // A job notice is fixed runtime text: post it to the conversation directly, so it shows even
    // when the conversation's own model cannot run. Its turn stays as the agent's hidden repair
    // input. With no session to post into yet, the turn's visible input carries it.
    const enqueue = async (expectedTarget = eventOpts.expectedTarget) => {
      const posted =
        jobId !== undefined &&
        (await postCronNotice({
          text,
          agentId,
          sessionKey,
          expectedTarget,
          deliver: eventOpts.deliver !== false && expectedTarget?.deliver !== false,
        }).catch((error: unknown) => {
          log.warn({ jobId, error: String(error) }, "cron: notice was not posted directly");
          return false;
        }));
      const receipt = enqueueSessionEventForHost(text, {
        ...eventOpts,
        ...(expectedTarget ? { expectedTarget } : {}),
        agentId,
        sessionKey,
        ...(posted
          ? // The user already has the notice; only the agent's authored reply follows it.
            { source: "cron_failure_repair" as const, suppressErrorDelivery: true as const }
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
    const context = jobId ? resolveGatewayContext?.() : undefined;
    const job = jobId ? context?.cron.getJob(jobId) : undefined;
    if (!context || !job) {
      return enqueue();
    }
    // A notice about a job acts for the job's requester, like the job's own runs.
    return captureCronJobTurnTarget({ job, agentId, sessionKey, context }).then(enqueue);
  };
  return {
    resolveCronAgent,
    resolveCronTarget,
    deferSessionEvent,
    restoreDeferredSessionEvents: async (job: CronStoredJob) =>
      job.state.runningAtMs !== undefined && isJobEnabled(job)
        ? restoreAndEnqueueNotices(job)
        : undefined,
    rescheduleDeferredSessionEvents(jobId: string, fromMs: number, toMs: number) {
      const key = jobKey(jobId);
      return turns.enqueue(key, async () => {
        const store = inbox(key);
        for (const { key: id, value } of await store.entries()) {
          if (value.notBeforeRunAtMs === fromMs) {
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
        await inbox(key).clear();
        adopted.delete(key);
      });
    },
    enqueueSessionEvent,
  };
}

/**
 * Posts a fixed cron notice through the session notice writer: one transcript row and a durable
 * send to the conversation's channel when it has one. Returns false when the conversation has no
 * current session to post into.
 */
async function postCronNotice(params: {
  text: string;
  agentId: string;
  sessionKey: string;
  deliver: boolean;
  expectedTarget?: SessionEventTarget;
}): Promise<boolean> {
  // Delivery and transcript runtimes stay lazy, as in the plugin notice runtime.
  const { captureSessionGeneration, postSessionNotice } =
    await import("../sessions/session-notice.js");
  const config = getRuntimeConfig();
  const generation = await captureSessionGeneration({
    config,
    agentId: params.agentId,
    sessionKey: params.sessionKey,
    storePath: params.expectedTarget?.storePath,
  });
  if (
    !generation ||
    (params.expectedTarget &&
      (generation.sessionId !== params.expectedTarget.sessionId ||
        generation.lifecycleRevision !== (params.expectedTarget.lifecycleRevision ?? null)))
  ) {
    return false;
  }
  params.expectedTarget?.assertCurrent?.();
  const posted = await postSessionNotice({
    config,
    // Core cron is the producer; no plugin owns or gates this notice.
    pluginId: "cron",
    generation,
    notice: { type: "system-notice", text: params.text, data: {} },
    // One post per notice occurrence; the notice's turn carries the text to the model.
    idempotencyKey: `cron-notice:${randomUUID()}`,
    ...(params.deliver ? { deliver: {} } : {}),
  });
  if (posted.status !== "posted") {
    throw new Error(
      posted.status === "skipped" ? posted.reason : `${posted.stage}: ${posted.error}`,
    );
  }
  return true;
}
