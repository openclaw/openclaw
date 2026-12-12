import { raceWithTimeout } from "../../../packages/retry/src/index.js";
/** Formatting, retry, and idempotency policy for direct cron delivery. */
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
  hasReplyOnAccount,
  pendingRepliesTo,
} from "../../auto-reply/reply/active-reply-destinations.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { TtsAutoMode } from "../../config/types.tts.js";
import { sleepWithAbort } from "../../infra/backoff.js";
import {
  captureDeliveryQueueStateContext,
  type DeliveryQueueStateContext,
  inspectDeliveryQueueReceipt,
} from "../../infra/delivery-queue-sqlite.js";
import * as deliveryRecovery from "../../infra/delivery-recovery.shared.js";
import { isFastTestRuntimeEnv } from "../../infra/env.js";
import { normalizeTargetForProvider } from "../../infra/outbound/target-normalization.js";
import { retryAsync } from "../../infra/retry.js";
import { stringifyRouteThreadId } from "../../plugin-sdk/channel-route.js";
import { toAgentStoreSessionKey } from "../../routing/session-key.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { shouldAttemptTtsPayload } from "../../tts/tts-config.js";
import { prepareTtsPreferences } from "../../tts/tts-preferences.js";
import { firstCronActiveTimeInRange } from "../active-hours.js";
import { hasExplicitCronDeliveryTarget } from "../delivery-target-validation.js";
import { createCronExecutionId, DIRECT_CRON_DELIVERY_COMPLETION_RETENTION } from "../run-id.js";
import { hasScheduledNextRunAtMs } from "../service/jobs-scheduling.js";
import { waitsForCronDestinationReply } from "../session-target.js";
import type {
  DispatchCronDeliveryParams,
  SuccessfulCronDeliveryTarget,
} from "./delivery-dispatch-types.js";

/**
 * Returns the conversation key when a successful persistent-session run notified its own
 * conversation. Outbound skips that producer conversation, so the run records it itself.
 */
export function deliveredToPersistentExecution(
  params: Pick<
    DispatchCronDeliveryParams,
    | "job"
    | "undeliveredRunStatus"
    | "resolvedDelivery"
    | "agentId"
    | "agentSessionKey"
    | "cfgWithAgentDefaults"
  >,
  status: string | undefined,
): string | undefined {
  const routeKey = params.resolvedDelivery.ok
    ? params.resolvedDelivery.sessionRoute?.sessionKey
    : undefined;
  const executionKey = toAgentStoreSessionKey({
    agentId: params.agentId,
    requestKey: params.agentSessionKey,
    mainKey: params.cfgWithAgentDefaults.session?.mainKey,
  });
  return status === "delivered" &&
    params.undeliveredRunStatus === "ok" &&
    params.job.sessionTarget.startsWith("session:") &&
    routeKey === executionKey
    ? routeKey
    : undefined;
}

/** Carry the implicit source's generation through outbound custody and recovery. */
export function resolveDirectCronDeliveryGeneration(
  params: Pick<
    DispatchCronDeliveryParams,
    | "job"
    | "sourceSessionKey"
    | "sourceSessionGeneration"
    | "deliveryPlan"
    | "agentId"
    | "cfgWithAgentDefaults"
  >,
) {
  return (params.job.sessionTarget === "isolated" || params.job.sessionTarget === "current") &&
    params.sourceSessionKey &&
    params.sourceSessionGeneration &&
    !hasExplicitCronDeliveryTarget(params.deliveryPlan)
    ? chatRef({
        agentId: params.agentId,
        storePath: resolveSessionStorePathCore(params.cfgWithAgentDefaults.session?.store, {
          agentId: params.agentId,
        }),
        sessionKey: params.sourceSessionKey,
      })
    : undefined;
}

function normalizeDeliveryTarget(channel: string, to: string): string {
  const toTrimmed = to.trim();
  return normalizeTargetForProvider(channel, toTrimmed) ?? toTrimmed;
}

const PERMANENT_DIRECT_CRON_DELIVERY_ERROR_PATTERNS: readonly RegExp[] = [
  /unsupported channel/i,
  /unknown channel/i,
  /chat not found/i,
  /user not found/i,
  /bot.*not.*member/i,
  /bot was blocked by the user/i,
  /forbidden: bot was kicked/i,
  /recipient is not a valid/i,
  /outbound not configured for channel/i,
];

const STALE_CRON_DELIVERY_MAX_START_DELAY_MS = 3 * 60 * 60_000;

const deliveryLoggerRuntimeLoader = createLazyImportLoader(() => import("../../logger.js"));
const ttsRuntimeLoader = createLazyImportLoader(() => import("../../tts/tts.runtime.js"));
const deliverySubagentRegistryRuntimeLoader = createLazyImportLoader(
  () => import("./delivery-subagent-registry.runtime.js"),
);

const subagentFollowupRuntimeLoader = createLazyImportLoader(
  () => import("./subagent-followup.runtime.js"),
);

/** Descendant-run outcome that decides which text cron delivery finalizes. */
type DescendantSubagentFollowup = {
  /** Descendant reply that replaces the interim cron text; undefined keeps the original. */
  finalReply: string | undefined;
  finalDisposition?: "visible" | "silent" | "empty";
  hasUnsettledDescendants: boolean;
};

/** Resolves whether descendant subagent output should replace the interim cron text. */
export async function resolveDescendantSubagentFollowup(params: {
  sessionKey: string;
  runStartedAt: number;
  timeoutMs: number;
  deliveryBestEffort: boolean;
  spawnOnlyHandoff: boolean;
  initialSynthesizedText: string;
  abortSignal?: AbortSignal;
}): Promise<DescendantSubagentFollowup> {
  const subagentRegistryRuntime = await deliverySubagentRegistryRuntimeLoader.load();
  let hasUnsettledDescendants = await subagentRegistryRuntime.hasUnsettledCronDescendants(
    params.sessionKey,
  );
  const shouldCheckCompletedDescendants =
    !params.abortSignal?.aborted &&
    !hasUnsettledDescendants &&
    (params.spawnOnlyHandoff || !params.initialSynthesizedText.trim());
  const needsFollowupRuntime = shouldCheckCompletedDescendants || hasUnsettledDescendants;
  const followupRuntime = needsFollowupRuntime
    ? await subagentFollowupRuntimeLoader.load()
    : undefined;
  if (params.spawnOnlyHandoff && followupRuntime) {
    const result = await followupRuntime.waitForDescendantSubagentResult({
      sessionKey: params.sessionKey,
      runStartedAt: params.runStartedAt,
      timeoutMs: params.timeoutMs,
      abortSignal: params.abortSignal,
    });
    return {
      finalReply: result?.reply,
      finalDisposition: result?.disposition,
      hasUnsettledDescendants: await subagentRegistryRuntime.hasUnsettledCronDescendants(
        params.sessionKey,
      ),
    };
  }
  // A settled child replaces absent parent output or a recorded handoff, not a finished synthesis.
  const completedDescendantReply = shouldCheckCompletedDescendants
    ? await followupRuntime?.readDescendantSubagentFallbackReply({
        sessionKey: params.sessionKey,
        runStartedAt: params.runStartedAt,
      })
    : undefined;
  if (!params.deliveryBestEffort && hasUnsettledDescendants) {
    let finalReply = await followupRuntime?.waitForDescendantSubagentSummary({
      sessionKey: params.sessionKey,
      initialReply: params.initialSynthesizedText,
      timeoutMs: params.timeoutMs,
      observedActiveDescendants: hasUnsettledDescendants,
      abortSignal: params.abortSignal,
    });
    hasUnsettledDescendants = await subagentRegistryRuntime.hasUnsettledCronDescendants(
      params.sessionKey,
    );
    if (!params.abortSignal?.aborted && !finalReply && !hasUnsettledDescendants) {
      finalReply = await followupRuntime?.readDescendantSubagentFallbackReply({
        sessionKey: params.sessionKey,
        runStartedAt: params.runStartedAt,
      });
    }
    // Apply only once every descendant settled; a live run still owns the turn.
    return {
      finalReply: finalReply && !hasUnsettledDescendants ? finalReply : undefined,
      hasUnsettledDescendants,
    };
  }
  return { finalReply: completedDescendantReply, hasUnsettledDescendants };
}

export async function logCronDeliveryWarn(message: string): Promise<void> {
  const { logWarn } = await deliveryLoggerRuntimeLoader.load();
  logWarn(message);
}

export function resolveStaleCronDeliveryError(
  params: Pick<DispatchCronDeliveryParams, "job" | "runStartedAt" | "cfgWithAgentDefaults">,
): string | undefined {
  const scheduledAt = params.job.state?.nextRunAtMs;
  const scheduledAtMs = hasScheduledNextRunAtMs(scheduledAt) ? scheduledAt : params.runStartedAt;
  const activeHoursSinceMs = Math.max(
    scheduledAtMs,
    params.job.state?.admissionDeferred?.activeHoursEligibleAtMs ?? scheduledAtMs,
  );
  const eligibleAtMs =
    params.job.schedule.kind === "at"
      ? (firstCronActiveTimeInRange(
          params.job.activeHours,
          activeHoursSinceMs,
          params.runStartedAt,
          params.cfgWithAgentDefaults.agents?.defaults?.userTimezone,
        ) ?? activeHoursSinceMs)
      : scheduledAtMs;
  const startDelayMs = params.runStartedAt - eligibleAtMs;
  if (startDelayMs > STALE_CRON_DELIVERY_MAX_START_DELAY_MS) {
    const nowMs = Date.now();
    const eligibility =
      eligibleAtMs === scheduledAtMs ? "" : ` eligible at ${new Date(eligibleAtMs).toISOString()},`;
    return `skipping stale delivery scheduled at ${new Date(scheduledAtMs).toISOString()},${eligibility} started ${Math.round(startDelayMs / 60_000)}m late, current age ${Math.round((nowMs - scheduledAtMs) / 60_000)}m`;
  }
  return undefined;
}

export async function maybeApplyTtsToCronPayloads(params: {
  cfg: OpenClawConfig;
  payloads: ReplyPayload[];
  delivery: Pick<SuccessfulCronDeliveryTarget, "channel" | "accountId">;
  agentId: string;
  ttsAuto?: TtsAutoMode;
}): Promise<ReplyPayload[]> {
  const preparedTtsPreferences = await prepareTtsPreferences();
  if (
    !(await shouldAttemptTtsPayload({
      cfg: params.cfg,
      preparedTtsPreferences,
      ttsAuto: params.ttsAuto,
      agentId: params.agentId,
      channelId: params.delivery.channel,
      accountId: params.delivery.accountId,
    }))
  ) {
    return params.payloads;
  }
  const { maybeApplyTtsToPayload } = await ttsRuntimeLoader.load();
  return await Promise.all(
    params.payloads.map((payload) =>
      maybeApplyTtsToPayload({
        payload,
        preparedTtsPreferences,
        cfg: params.cfg,
        channel: params.delivery.channel,
        kind: "final",
        ttsAuto: params.ttsAuto,
        agentId: params.agentId,
        accountId: params.delivery.accountId,
      }),
    ),
  );
}

export function buildDirectCronDeliveryIdempotencyKey(params: {
  jobId: string;
  runStartedAt: number;
  delivery: Pick<SuccessfulCronDeliveryTarget, "channel" | "to" | "accountId" | "threadId">;
}): string {
  // Include route identity, not just the cron execution id, because one run can
  // target different channels/accounts/threads across retry and fallback paths.
  const executionId = createCronExecutionId(params.jobId, params.runStartedAt);
  const threadId =
    params.delivery.threadId == null || params.delivery.threadId === ""
      ? ""
      : (stringifyRouteThreadId(params.delivery.threadId) ?? "");
  const accountId = params.delivery.accountId?.trim() ?? "";
  const normalizedTo = normalizeDeliveryTarget(params.delivery.channel, params.delivery.to);
  // Escape route fields independently so colon-bearing identities cannot
  // collide while ordinary shipped channel and target keys stay unchanged.
  const routeIdentity = [params.delivery.channel, accountId, normalizedTo, threadId]
    .map(encodeURIComponent)
    .join(":");
  return `${DIRECT_CRON_DELIVERY_COMPLETION_RETENTION.idPrefix}${executionId}:${routeIdentity}`;
}

/** Receipts own recipient delivery; projections never stand in for custody. */
export async function readDirectCronDeliveryReceipt(
  id: string,
  queueName: string,
  context = captureDeliveryQueueStateContext(),
) {
  return await inspectDeliveryQueueReceipt(queueName, id, false, context);
}

/** Wait only for an active recipient owner, never for crashed ambiguous sends. */
export async function waitForCompletedDirectCronDelivery(params: {
  id: string;
  queueName: string;
  context?: DeliveryQueueStateContext;
  signal?: AbortSignal;
}): Promise<Awaited<ReturnType<typeof inspectDeliveryQueueReceipt>> | undefined> {
  const context = params.context ?? captureDeliveryQueueStateContext();
  // SQLite producer leases fence cross-process sends for at most 30 seconds.
  for (let attempt = 0; attempt < 120; attempt += 1) {
    params.signal?.throwIfAborted();
    const receipt = await inspectDeliveryQueueReceipt(params.queueName, params.id, true, context);
    params.signal?.throwIfAborted();
    const { status, pendingEntry: owner } = receipt;
    if (status === "completed") {
      return receipt;
    }
    if (
      !owner ||
      (owner.recoveryState === "send_attempt_started"
        ? typeof owner.platformSendStartedAt !== "number" ||
          owner.platformSendStartedAt <= Date.now() - 30_000
        : owner.recoveryState !== "producer_claimed" ||
          typeof owner.availableAt !== "number" ||
          owner.availableAt <= Date.now())
    ) {
      return undefined;
    }
    if (attempt < 119) {
      await sleepWithAbort(250, params.signal);
    }
  }
  return undefined;
}

function summarizeDirectCronDeliveryError(error: unknown): string {
  if (error instanceof Error) {
    return error.message || "error";
  }
  if (typeof error === "string") {
    return error;
  }
  try {
    return JSON.stringify(error) || String(error);
  } catch {
    return String(error);
  }
}

function isTransientDirectCronDeliveryError(error: unknown): boolean {
  const typedRetryability = deliveryRecovery.resolveDeliveryNotSentRetryability(error);
  if (typedRetryability !== undefined) {
    return typedRetryability;
  }
  const message = summarizeDirectCronDeliveryError(error);
  if (!message) {
    return false;
  }
  if (PERMANENT_DIRECT_CRON_DELIVERY_ERROR_PATTERNS.some((re) => re.test(message))) {
    return false;
  }
  return deliveryRecovery.isProvenDeliveryNotSentError(error);
}
export async function retryTransientDirectCronDelivery<T>(params: {
  jobId: string;
  label?: string;
  signal?: AbortSignal;
  deadlineAtMs?: number;
  run: () => Promise<T>;
  shouldRetryError?: (err: unknown) => boolean;
}): Promise<T> {
  const retryDelaysMs = isFastTestRuntimeEnv() ? [0, 0, 0] : [5_000, 10_000, 20_000];
  const assertActive = () => {
    if (params.signal?.aborted) {
      throw new Error("cron delivery aborted");
    }
    if (params.deadlineAtMs !== undefined && Date.now() >= params.deadlineAtMs) {
      const error = new Error("cron delivery deadline exceeded");
      error.name = "TimeoutError";
      throw error;
    }
  };
  assertActive();
  const runWithAbortCheck = async () => {
    assertActive();
    return await params.run();
  };
  return await retryAsync(runWithAbortCheck, {
    attempts: retryDelaysMs.length + 1,
    minDelayMs: 0,
    maxDelayMs: Math.max(...retryDelaysMs),
    delayMs: ({ attempt }) => retryDelaysMs[attempt - 1] ?? 0,
    shouldRetry: (err) =>
      params.signal?.aborted !== true &&
      (params.deadlineAtMs === undefined || Date.now() < params.deadlineAtMs) &&
      isTransientDirectCronDeliveryError(err) &&
      (params.shouldRetryError?.(err) ?? true),
    onRetry: async ({ attempt, maxAttempts, delayMs, err }) => {
      await logCronDeliveryWarn(
        `[cron:${params.jobId}] transient ${params.label ?? "direct announce"} delivery failure, retrying ${attempt + 1}/${maxAttempts} in ${Math.round(delayMs / 1000)}s: ${summarizeDirectCronDeliveryError(err)}`,
      );
      if (delayMs === 0) {
        await sleepWithAbort(0, params.signal);
      }
    },
    sleep: async (delayMs) => {
      const remainingMs =
        params.deadlineAtMs === undefined ? delayMs : Math.max(0, params.deadlineAtMs - Date.now());
      await sleepWithAbort(Math.min(delayMs, remainingMs), params.signal);
      assertActive();
    },
  });
}

// Resolve only under queue custody, before the platform-attempt marker. A timed-out
// lookup leaves the original route to the sender and cannot consume the run budget.
export async function prepareCronDeliveryConversation(
  params: Pick<
    DispatchCronDeliveryParams,
    "job" | "resolvedDelivery" | "onLaneWait" | "cfgWithAgentDefaults"
  >,
  signal?: AbortSignal,
) {
  const route = params.resolvedDelivery;
  if (!route.ok || !waitsForCronDestinationReply(params.job) || !hasReplyOnAccount(route)) {
    return;
  }
  signal?.throwIfAborted();
  let prepared: import("../../channels/plugins/types.core.js").PreparedQueuedRecipient | undefined;
  try {
    const prepare = getChannelPlugin(route.channel)?.messaging?.targetResolver
      ?.resolveConversationTarget;
    if (prepare) {
      const controller = new AbortController();
      const lookupSignal = signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal;
      const lookup = prepare({
        cfg: params.cfgWithAgentDefaults,
        to: route.to,
        accountId: route.accountId,
        signal: lookupSignal,
      });
      if (lookup) {
        params.onLaneWait?.({ waiting: true, stage: "delivery-preparation" });
        try {
          prepared = await raceWithTimeout(lookup, 2000, () => undefined, {
            signal,
            onAbort: () => undefined,
            ref: false,
          });
        } finally {
          controller.abort();
          params.onLaneWait?.({ waiting: false, stage: "delivery-preparation" });
        }
      }
    }
  } catch {
    // Transport owns unresolved addresses and retry classification.
  }
  signal?.throwIfAborted();
  const to = typeof prepared === "string" ? prepared : prepared?.to;
  await waitForCronDeliveryConversation({
    ...params,
    abortSignal: signal,
    resolvedDelivery: to ? { ...route, to } : route,
  });
  return prepared;
}

export async function waitForCronDeliveryConversation(
  params: Pick<
    DispatchCronDeliveryParams,
    "job" | "resolvedDelivery" | "abortSignal" | "onLaneWait"
  >,
  timeoutMs = 5 * 60_000,
): Promise<"idle" | "waited" | "timed-out"> {
  if (!params.resolvedDelivery.ok || !waitsForCronDestinationReply(params.job)) {
    return "idle";
  }
  const pending = pendingRepliesTo(params.resolvedDelivery);
  if (!pending.length) {
    return "idle";
  }
  params.onLaneWait?.({
    waiting: true,
    stage: "delivery-conversation",
    destination: {
      channel: params.resolvedDelivery.channel,
      accountId: params.resolvedDelivery.accountId,
      to: params.resolvedDelivery.to,
      threadId: params.resolvedDelivery.threadId,
    },
  });
  try {
    const settled = await raceWithTimeout(
      Promise.all(pending).then(() => true),
      timeoutMs,
      () => false,
      {
        signal: params.abortSignal,
        onAbort: () => false,
        ref: false,
      },
    );
    return settled ? "waited" : "timed-out";
  } finally {
    params.onLaneWait?.({ waiting: false, stage: "delivery-conversation" });
  }
}
