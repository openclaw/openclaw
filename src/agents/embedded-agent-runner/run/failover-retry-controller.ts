import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { sanitizeForLog } from "../../../../packages/terminal-core/src/ansi.js";
import { racePromiseWithAbortSignal } from "../../../infra/abort-signal.js";
import { emitAgentEvent } from "../../../infra/agent-events.js";
import { sleepWithAbort } from "../../../infra/backoff.js";
import { emitDiagnosticsTimelineEvent } from "../../../infra/diagnostics-timeline.js";
import { isNetworkOffline } from "../../../infra/net/network-offline.js";
import type { Model } from "../../../llm/types.js";
import { waitsForChatResult } from "../../../sessions/session-controller.contracts.js";
import { getSessionControllerEntryForOperation } from "../../../sessions/session-controller.state.js";
import { monotonicNow } from "../../../shared/monotonic-time.js";
import {
  type AuthProfileFailureReason,
  markAuthProfileFailure,
  markInlineProviderApiKeyFailure,
} from "../../auth-profiles.js";
import { revokeRuntimeAuthMaterializations } from "../../auth-profiles/runtime-materializations.js";
import {
  FailoverError,
  resolveFailoverReasonFromError,
  resolveFailoverStatus,
} from "../../failover-error.js";
import {
  hasLongWindowRateLimitEvidence,
  hasOrganizationTpmRateLimitEvidence,
} from "../../failover/retry-evidence.js";
import { isTemporaryProviderFailure, type FailoverReason } from "../../failover/signal.js";
import {
  renderRateLimitRecoveryStopped,
  renderRateLimitRetryExhaustion,
} from "../../failover/user-copy.js";
import { OAUTH_ACCESS_HASH } from "../../model-auth-runtime-shared.js";
import { isConfigBackedInlineProviderApiKey } from "../../model-auth.js";
import { hasDefaultModelRoute } from "../../provider-transport-fetch.js";
import { log } from "../logger.js";
import type { TraceAttempt } from "../types.js";
import { resolveAuthProfileFailureReason } from "./auth-profile-failure-policy.js";
import { outsideExecutionCapacity } from "./execution-capacity.js";
import type { PreparedEmbeddedRunInput } from "./execution-context.js";
import { createProviderRetryState, type ProviderRetryState } from "./retry-budget.js";
import type { prepareEmbeddedRunRuntime } from "./runtime.js";
import type { EmbeddedRunAttemptInternalResult, EmbeddedRunAttemptResult } from "./types.js";

const MAX_TRANSIENT_RETRIES = 8;
const MAX_SILENT_MODEL_RETRIES = 2;
const MAX_SILENT_MODEL_RETRIES_WITH_FALLBACK = 1;
const CONNECTION_FALLBACK_MAX_RETRIES = 2;
const CONNECTION_FAILURE_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);
const MAX_OUTPUT_LIMIT_RETRIES = 1;
const DEFAULT_TRANSIENT_RETRY_WINDOW_MS = 90_000;
const TRANSIENT_RETRY_BASE_DELAY_MS = 1_000;
const TRANSIENT_RETRY_MAX_DELAY_MS = 30_000;
const SILENT_MODEL_MAX_DELAY_MS = 300_000;
const SILENT_MODEL_NOTICE_RETRY = 6;
const RATE_LIMIT_RETRY_MAX_DELAY_MS = 60_000;
const NETWORK_CHECK_INTERVAL_MS = 3_000;
const SILENT_MODEL_CHECK_INTERVAL_MS = 1_000;
const SHARED_TPM_FALLBACK_MAX_RETRIES = 2;
const SHARED_TPM_FALLBACK_RETRY_TIME_MS = 15_000;

export function isConnectionFailureCode(code: string | undefined): boolean {
  return code !== undefined && CONNECTION_FAILURE_CODES.has(code);
}

function resolveTransientRetryDelayMs(params: {
  retryNumber: number;
  retryAfterMs?: number;
  retryDelaysMs?: readonly number[];
  remainingMs: number;
  maxDelayMs: number;
}): number | undefined {
  const { remainingMs } = params;
  if (
    remainingMs <= 0 ||
    (params.retryDelaysMs === undefined && params.retryAfterMs === Infinity)
  ) {
    return undefined;
  }
  const scheduledDelay = params.retryDelaysMs?.[params.retryNumber - 1];
  if (scheduledDelay !== undefined) {
    return scheduledDelay <= remainingMs ? scheduledDelay : undefined;
  }
  const { maxDelayMs } = params;
  const exponentialMs = Math.min(
    maxDelayMs,
    TRANSIENT_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, params.retryNumber - 1),
  );
  const jitteredMs = Math.min(maxDelayMs, Math.round(exponentialMs * (0.5 + Math.random())));
  const providerTiming = Number.isFinite(params.retryAfterMs);
  const retryAfterMs = providerTiming ? Math.max(0, Math.ceil(params.retryAfterMs ?? 0)) : 0;
  const delayMs = Math.max(jitteredMs, retryAfterMs);
  return delayMs <= remainingMs ? delayMs : undefined;
}

const MAX_RATE_LIMIT_ATTEMPTS = 16;
const MAX_OVERLOAD_PROFILE_ROTATIONS = 1;
const MAX_RATE_LIMIT_PROFILE_ROTATIONS = 1;
const RETRY_SLEEP_CHUNK_MS = 24 * 60 * 60 * 1000;

type PreparedRuntime = Awaited<ReturnType<typeof prepareEmbeddedRunRuntime>>;
export type EmbeddedRunFailoverRetryController = ReturnType<
  typeof createEmbeddedRunFailoverRetryController
>;
type AuthRetryTrace = TraceAttempt & { reason: FailoverReason };
type TransientRetryReason = FailoverReason | "output_limit";

type RateLimitAuthProfileContext = {
  failoverProvider: string;
  failoverModel: string;
  logFallbackDecision: (decision: "fallback_model", extra?: { status?: number }) => void;
};

export function createEmbeddedRunFailoverRetryController(input: {
  retryState?: ProviderRetryState;
  runInput: Pick<
    PreparedEmbeddedRunInput,
    "runParams" | "globalLane" | "agentDir" | "fallbackConfigured" | "startedAtMs"
  >;
  preparedRuntime: Pick<
    PreparedRuntime,
    "provider" | "modelId" | "profileFailureStore" | "getApiKeyInfo" | "advanceAttemptAuthProfile"
  > & {
    snapshot: () => {
      lastProfileId?: string;
      activePreparedAuthPlan?: ReturnType<PreparedRuntime["snapshot"]>["activePreparedAuthPlan"];
      pluginHarnessOwnsTransport: boolean;
      agentHarness: { id: string };
      transportConfig?: PreparedEmbeddedRunInput["runParams"]["config"];
      effectiveModel?: Model;
    };
  };
  getSessionId: () => string;
}) {
  const { runInput, preparedRuntime } = input;
  const { runParams: params, globalLane, agentDir, fallbackConfigured } = runInput;
  const fallbackRunStartMonotonicMs = fallbackConfigured
    ? monotonicNow() - (Date.now() - runInput.startedAtMs)
    : 0;
  const { provider, modelId } = preparedRuntime;
  let attemptedAuth: ReturnType<PreparedRuntime["getApiKeyInfo"]> = null;
  const retries = input.retryState ?? createProviderRetryState();
  const modelWorkState = params.modelWorkState ?? retries;
  const hasFallback = fallbackConfigured && params.isFinalFallbackAttempt !== true;
  if (!hasFallback) {
    retries.sharedTpmFallback = false;
  }
  let transientRetryBudget: number | undefined;
  let transientRetryWindowMs = DEFAULT_TRANSIENT_RETRY_WINDOW_MS;
  let retryLimitsConfigured = false;
  let providerRequestTimeoutExplicit = false;
  let rateLimitRetriesExhausted: number | undefined;
  let connectionFailureFallback = false;
  let offlineCheck: Promise<boolean> | undefined;
  let failedAt: number | undefined;

  const resolveProfileFailureReason = (
    failoverReason: FailoverReason | null,
    opts?: { providerStarted?: boolean; transientRateLimit?: boolean },
  ) =>
    connectionFailureFallback
      ? null
      : resolveAuthProfileFailureReason({
          failoverReason,
          providerStarted: opts?.providerStarted,
          transientRateLimit: opts?.transientRateLimit,
          policy: params.authProfileFailurePolicy,
        });

  type ProfileFailure = {
    profileId?: string;
    reason?: AuthProfileFailureReason | null;
    modelId?: string;
    message?: string;
    retryAfterMs?: number;
  };
  const maybeMarkAuthProfileFailure = async (failure: ProfileFailure): Promise<void> => {
    const observedAt = failure.reason === "timeout" ? failedAt : undefined;
    if (offlineCheck && failure.reason === "timeout") {
      void offlineCheck
        .then((offline) =>
          offline || params.abortSignal?.aborted
            ? undefined
            : markProfileFailure(failure, observedAt),
        )
        .catch((error: unknown) => log.warn(`profile failure mark failed: ${String(error)}`));
      return;
    }
    await markProfileFailure(failure, observedAt);
  };
  const markProfileFailure = async (failure: ProfileFailure, observedAt?: number) => {
    const { profileId, reason, message } = failure;
    if (
      preparedRuntime.snapshot().pluginHarnessOwnsTransport &&
      (reason === "auth" || reason === "auth_permanent")
    ) {
      revokeRuntimeAuthMaterializations({
        agentDir,
        provider,
        runtimeOwnerId: preparedRuntime.snapshot().agentHarness.id,
      });
    }
    if (params.authProfileStateMode === "read-only" || !reason) {
      return;
    }
    if (preparedRuntime.snapshot().pluginHarnessOwnsTransport && reason === "timeout") {
      return;
    }
    const failureParams = {
      store: preparedRuntime.profileFailureStore,
      reason,
      cfg: preparedRuntime.snapshot().transportConfig ?? params.config,
      agentDir,
      runId: params.runId,
      modelId: failure.modelId,
      retryAfterMs: failure.retryAfterMs,
    };
    if (profileId) {
      await markAuthProfileFailure({
        ...failureParams,
        profileId,
        message,
        observedAt,
        rejectedOAuthAccessHash:
          reason === "auth" && attemptedAuth?.profileId === profileId
            ? attemptedAuth[OAUTH_ACCESS_HASH]
            : undefined,
      });
      return;
    }
    const apiKeyInfo = preparedRuntime.getApiKeyInfo();
    if (
      apiKeyInfo?.mode !== "api-key" ||
      !isConfigBackedInlineProviderApiKey({
        cfg: preparedRuntime.snapshot().transportConfig ?? params.config,
        provider,
        source: apiKeyInfo.source,
        store: preparedRuntime.profileFailureStore,
      })
    ) {
      return;
    }
    await markInlineProviderApiKeyFailure({
      ...failureParams,
      provider,
    });
  };

  const advanceAttemptAuthProfile = async (rateLimit = false) => {
    const track = rateLimit || retries.rateLimitRotation !== undefined;
    const previousProfileId = track ? preparedRuntime.snapshot().lastProfileId : undefined;
    const rotated = await preparedRuntime.advanceAttemptAuthProfile();
    if (rotated && track) {
      const { lastProfileId, activePreparedAuthPlan } = preparedRuntime.snapshot();
      retries.rateLimitRotation = {
        provider,
        modelId,
        previousProfileId,
        profileId: lastProfileId,
        source: activePreparedAuthPlan?.credentialSource,
      };
      if (rateLimit) {
        retries.rateLimitProfileRotations += 1;
      }
    }
    return rotated;
  };
  const rateLimitProfileRotationExhausted = () =>
    fallbackConfigured && retries.rateLimitProfileRotations >= MAX_RATE_LIMIT_PROFILE_ROTATIONS;
  const advanceRateLimitAuthProfile = async (context: RateLimitAuthProfileContext) => {
    if (retries.sharedTpmFallback) {
      return false;
    }
    if (rateLimitProfileRotationExhausted()) {
      const status = resolveFailoverStatus("rate_limit");
      log.warn(
        `rate-limit profile rotation cap reached for ${sanitizeForLog(provider)}/${sanitizeForLog(modelId)} after ${retries.rateLimitProfileRotations} rotations; escalating to model fallback`,
      );
      context.logFallbackDecision("fallback_model", { status });
      throw new FailoverError(
        renderRateLimitRetryExhaustion(rateLimitRetriesExhausted) ??
          "The AI service is temporarily rate-limited. Please try again in a moment.",
        {
          reason: "rate_limit",
          rateLimitRetriesExhausted,
          provider: context.failoverProvider,
          model: context.failoverModel,
          profileId: preparedRuntime.snapshot().lastProfileId,
          sessionId: input.getSessionId(),
          lane: globalLane,
          status,
        },
      );
    }
    return advanceAttemptAuthProfile(true);
  };

  const waitableProviderUrl = () => {
    const { effectiveModel, pluginHarnessOwnsTransport } = preparedRuntime.snapshot();
    return params.retryConnectionErrors !== false &&
      transientRetryBudget !== 0 &&
      !pluginHarnessOwnsTransport &&
      effectiveModel?.baseUrl &&
      hasDefaultModelRoute(effectiveModel)
      ? effectiveModel.baseUrl
      : undefined;
  };
  const isOffline = async () => {
    const baseUrl = waitableProviderUrl();
    return (
      baseUrl !== undefined &&
      (await racePromiseWithAbortSignal(
        isNetworkOffline(baseUrl, params.abortSignal),
        params.abortSignal,
        (stopped) => stopped.reason,
      ))
    );
  };

  const emitWaitStatus = async (reason: "offline" | "silent", tellPerson?: boolean) => {
    const message = reason === "offline" ? "Waiting for network" : "Waiting for the AI service";
    const event = {
      stream: "run_status",
      data: { phase: "retrying", message, reason, ...(tellPerson ? { tellPerson } : {}) },
    };
    emitAgentEvent({ runId: params.runId, sessionKey: params.sessionKey, ...event });
    await params.onAgentEvent?.(event);
  };
  const waitWithoutCapacity = async (
    cause: string,
    onWait: (() => void | Promise<void>) | undefined,
    checkIntervalMs: number,
    keepWaiting: () => boolean | Promise<boolean>,
  ): Promise<void> => {
    log.info(`${cause}; waiting to continue runId=${JSON.stringify(params.runId)}`);
    try {
      await onWait?.();
    } catch {
      log.warn("wait status callback failed; continuing to wait");
    }
    const ownedWait = params.replyOperation?.watchdog.beginWait({
      kind: "runtime_owned",
      releaseStartsSemanticWindow: true,
      isCurrent: () => params.abortSignal?.aborted !== true,
    });
    try {
      await outsideExecutionCapacity(async () => {
        do {
          await sleepWithAbort(checkIntervalMs, params.abortSignal);
        } while (await keepWaiting());
      });
    } catch (error) {
      params.abortSignal?.throwIfAborted();
      throw error;
    } finally {
      ownedWait?.close();
    }
    log.info(`wait over; continuing runId=${JSON.stringify(params.runId)}`);
  };

  return {
    overloadProfileRotationLimit: MAX_OVERLOAD_PROFILE_ROTATIONS,
    rateLimitProfileRotationExhausted,
    get rateLimitProfileRotations() {
      return retries.rateLimitProfileRotations;
    },
    get transientRetryCount() {
      return retries.transientRetryCount;
    },
    get rateLimitRetriesExhausted() {
      return rateLimitRetriesExhausted;
    },
    get sharedTpmRetryDeadline() {
      return retries.sharedTpmFallback && retries.transientRetryWindowStartMs !== null
        ? retries.transientRetryWindowStartMs + SHARED_TPM_FALLBACK_RETRY_TIME_MS
        : undefined;
    },
    observeAttempt: (
      attempt: Pick<
        EmbeddedRunAttemptInternalResult,
        | "providerRetryMaxRetries"
        | "providerRetryMaxWindowMs"
        | "providerRequestTimeoutExplicit"
        | "hasSuccessfulModelResponse"
      > &
        Partial<
          Pick<
            EmbeddedRunAttemptResult,
            | "assistantTexts"
            | "toolMetas"
            | "currentAttemptAssistant"
            | "currentAttemptCompletedAssistant"
          >
        >,
    ) => {
      const { pluginHarnessOwnsTransport } = preparedRuntime.snapshot();
      attemptedAuth = pluginHarnessOwnsTransport ? null : preparedRuntime.getApiKeyInfo();
      transientRetryBudget = attempt.providerRetryMaxRetries;
      retryLimitsConfigured =
        transientRetryBudget !== undefined || attempt.providerRetryMaxWindowMs !== undefined;
      transientRetryWindowMs = pluginHarnessOwnsTransport
        ? DEFAULT_TRANSIENT_RETRY_WINDOW_MS
        : (attempt.providerRetryMaxWindowMs ?? DEFAULT_TRANSIENT_RETRY_WINDOW_MS);
      providerRequestTimeoutExplicit = attempt.providerRequestTimeoutExplicit === true;
      rateLimitRetriesExhausted = undefined;
      connectionFailureFallback = false;
      offlineCheck = undefined;
      failedAt = Date.now();
      modelWorkState.hasModelWork ||= Boolean(
        attempt.hasSuccessfulModelResponse ||
        attempt.assistantTexts?.length ||
        attempt.toolMetas?.length ||
        attempt.currentAttemptAssistant?.content.length ||
        attempt.currentAttemptCompletedAssistant?.content.length,
      );
      if (attempt.hasSuccessfulModelResponse) {
        retries.transientRetryCount = 0;
        retries.idleRetryCount = 0;
        retries.silentSinceMs = null;
        retries.rateLimitSeen = false;
        retries.sharedTpmFallback = false;
        retries.transientRetryWindowStartMs = null;
        retries.transientRetryResumedAtMs = null;
      }
    },
    advanceAuthProfile: (reason: FailoverReason | null, context: RateLimitAuthProfileContext) => {
      if (
        connectionFailureFallback ||
        (params.retryTransientErrors === false &&
          (reason === "rate_limit" || isTemporaryProviderFailure(reason)))
      ) {
        return Promise.resolve(false);
      }
      return reason === "rate_limit"
        ? advanceRateLimitAuthProfile(context)
        : advanceAttemptAuthProfile();
    },
    maybeMarkAuthProfileFailure,
    resolveAuthProfileFailureReason: resolveProfileFailureReason,
    recoverThrownHarnessAuthFailure: async (error: unknown): Promise<AuthRetryTrace | null> => {
      if (!preparedRuntime.snapshot().pluginHarnessOwnsTransport) {
        return null;
      }
      const failoverReason = resolveFailoverReasonFromError(error, provider);
      if (failoverReason !== "auth" && failoverReason !== "auth_permanent") {
        return null;
      }
      const failedProfileId = preparedRuntime.snapshot().lastProfileId;
      const profileFailureReason = resolveProfileFailureReason(failoverReason);
      const userPinnedProfile =
        params.authProfileIdSource === "user" && failedProfileId === params.authProfileId;
      const rotated = userPinnedProfile ? false : await advanceAttemptAuthProfile();
      try {
        await maybeMarkAuthProfileFailure({
          profileId: failedProfileId,
          reason: profileFailureReason,
          modelId,
        });
      } catch (markError) {
        log.warn(`profile failure mark failed: ${String(markError)}`);
      }
      return rotated
        ? {
            provider,
            model: modelId,
            result: "rotate_profile",
            reason: failoverReason,
            stage: "prompt",
          }
        : null;
    },
    maybeRetryTransient: async (retry: {
      reason: TransientRetryReason;
      rejectedWithoutOutput?: boolean;
      sameModelRetry?: boolean;
      retryDelaysMs?: readonly number[];
      message?: string;
      code?: string;
      retryAfterMs?: number;
      maxRetryDelayMs?: number;
      idleTimedOut?: boolean;
      providerAnswered?: boolean;
      failoverEligible?: boolean;
      closing?: boolean;
      connectionFailureReplaySafe?: boolean;
      onRetry?: (status: {
        attempt: number;
        maxRetries: number;
        delayMs: number;
        reason: TransientRetryReason;
      }) => void | Promise<void>;
      onWait?: (reason: "offline" | "silent", tellPerson?: boolean) => void | Promise<void>;
    }): Promise<boolean> => {
      params.abortSignal?.throwIfAborted();
      rateLimitRetriesExhausted = undefined;
      connectionFailureFallback = false;
      const recordDecision = (
        decision: "accepted" | "rejected",
        reason:
          | "non_transient"
          | "connection_retry_disabled"
          | "connection_fallback"
          | "transient_retry_disabled"
          | "long_window_rate_limit"
          | "retry_budget_exhausted"
          | "retry_delay_unavailable"
          | "retry_delay_exceeds_cap"
          | "wait_interrupted"
          | "backoff_completed"
          | "network_returned"
          | "silent_model_wait",
      ) =>
        emitDiagnosticsTimelineEvent(
          {
            type: "mark",
            name: "model.retry.decision",
            runId: params.runId,
            attributes: { decision, reason, retryCount: retries.transientRetryCount },
          },
          { config: params.config },
        );
      const retryRejectedStep =
        params.allowRejectedStepRetry === true &&
        retry.rejectedWithoutOutput === true &&
        retry.reason === "rate_limit" &&
        Number.isFinite(retry.retryAfterMs);
      if (
        params.retryTransientErrors === false &&
        retry.reason !== "output_limit" &&
        !retryRejectedStep
      ) {
        recordDecision("rejected", "transient_retry_disabled");
        return false;
      }
      if (params.retryConnectionErrors === false && isConnectionFailureCode(retry.code)) {
        recordDecision("rejected", "connection_retry_disabled");
        return false;
      }
      const noFallbackAvailable = !hasFallback || retry.failoverEligible === false || retry.closing;
      const connectionFailed = !retry.providerAnswered && retry.reason === "timeout";
      if (
        (noFallbackAvailable || modelWorkState.waitsForNetwork) &&
        connectionFailed &&
        (await isOffline())
      ) {
        await waitWithoutCapacity(
          "network offline",
          () => (retry.onWait ?? emitWaitStatus)("offline"),
          NETWORK_CHECK_INTERVAL_MS,
          isOffline,
        );
        recordDecision("accepted", "network_returned");
        return true;
      }
      const checkNetworkDuringFallback = () => {
        if (noFallbackAvailable || !connectionFailed || !waitableProviderUrl()) {
          return;
        }
        offlineCheck = isOffline().catch(() => false);
        modelWorkState.offline = Promise.all([modelWorkState.offline, offlineCheck]).then(
          (checks) => checks.includes(true),
        );
      };
      if (
        retry.reason !== "rate_limit" &&
        retry.reason !== "output_limit" &&
        !isTemporaryProviderFailure(retry.reason)
      ) {
        checkNetworkDuringFallback();
        recordDecision("rejected", "non_transient");
        return false;
      }
      const rateLimit = retry.reason === "rate_limit";
      retries.sharedTpmFallback =
        rateLimit &&
        hasFallback &&
        retry.failoverEligible !== false &&
        (retries.sharedTpmFallback || hasOrganizationTpmRateLimitEvidence(retry.message));
      if (rateLimit && hasLongWindowRateLimitEvidence(retry.message)) {
        recordDecision("rejected", "long_window_rate_limit");
        return false;
      }
      if (retry.sameModelRetry === false) {
        recordDecision("rejected", "non_transient");
        return false;
      }
      if (
        retry.idleTimedOut &&
        noFallbackAvailable &&
        !retryLimitsConfigured &&
        !params.oneShotCliRun
      ) {
        const now = monotonicNow();
        retries.silentSinceMs ??= now;
        const deadlineMs =
          params.timeoutMs > 0
            ? retries.silentSinceMs + params.timeoutMs
            : Number.POSITIVE_INFINITY;
        const mailbox =
          params.replyOperation &&
          getSessionControllerEntryForOperation(params.replyOperation).mailbox;
        const current = mailbox?.claim?.inputs.at(-1)?.sequence ?? 0;
        const mustEnd = () => {
          const laterTurnWaits =
            retries.idleRetryCount >= MAX_SILENT_MODEL_RETRIES &&
            mailbox?.entries.some(
              (entry) =>
                entry.writtenByPerson &&
                entry.sequence > current &&
                entry.custody.enqueued &&
                entry.phase === "waiting" &&
                !entry.abortSignal.aborted &&
                !entry.withdrawalHolds &&
                !waitsForChatResult(entry),
            );
          if (laterTurnWaits) {
            params.replyOperation?.supersede();
            params.abortSignal?.throwIfAborted();
          }
          return laterTurnWaits || monotonicNow() > deadlineMs;
        };
        if (mustEnd()) {
          recordDecision("rejected", "retry_delay_unavailable");
          return false;
        }
        const { lastProfileId, pluginHarnessOwnsTransport } = preparedRuntime.snapshot();
        if (
          retries.idleRetryCount >= MAX_SILENT_MODEL_RETRIES &&
          !pluginHarnessOwnsTransport &&
          !retry.closing &&
          (await advanceAttemptAuthProfile())
        ) {
          await maybeMarkAuthProfileFailure({
            profileId: lastProfileId,
            reason: resolveProfileFailureReason("timeout", { providerStarted: true }),
            modelId,
          });
          log.warn(`Profile ${lastProfileId} idle timeout (model silent). Trying next account...`);
          retries.idleRetryCount = 0;
          recordDecision("accepted", "silent_model_wait");
          return true;
        }
        const delayMs = resolveTransientRetryDelayMs({
          retryNumber: retries.idleRetryCount + 1,
          maxDelayMs: SILENT_MODEL_MAX_DELAY_MS,
          remainingMs: deadlineMs - now,
        });
        if (delayMs === undefined) {
          recordDecision("rejected", "retry_delay_unavailable");
          return false;
        }
        retries.idleRetryCount += 1;
        const tellPerson =
          !retries.silentNoticeSent && retries.idleRetryCount >= SILENT_MODEL_NOTICE_RETRY;
        retries.silentNoticeSent ||= tellPerson;
        const arrivals = mailbox?.nextSequence;
        await waitWithoutCapacity(
          "model silent",
          () => (retry.onWait ?? emitWaitStatus)("silent", tellPerson),
          SILENT_MODEL_CHECK_INTERVAL_MS,
          () => monotonicNow() - now < delayMs && mailbox?.nextSequence === arrivals,
        );
        if (mustEnd()) {
          recordDecision("rejected", "retry_delay_unavailable");
          return false;
        }
        recordDecision("accepted", "silent_model_wait");
        return true;
      }
      const retryDelayCapDisabled = retry.maxRetryDelayMs === 0;
      const retryDelayCapMs =
        retry.maxRetryDelayMs !== undefined &&
        Number.isFinite(retry.maxRetryDelayMs) &&
        retry.maxRetryDelayMs > 0
          ? retry.maxRetryDelayMs
          : undefined;
      const retryWaitMs = retry.retryDelaysMs?.[retries.transientRetryCount] ?? retry.retryAfterMs;
      const exceedsDelayCap =
        retryDelayCapMs !== undefined && retryWaitMs !== undefined && retryWaitMs > retryDelayCapMs;
      if (rateLimit && exceedsDelayCap) {
        recordDecision("rejected", "retry_delay_exceeds_cap");
        log.warn(
          `rate-limit retry wait ${retryWaitMs === Infinity ? "exceeds representable time" : `${retryWaitMs}ms`} exceeds retry.provider.maxRetryDelayMs=${retryDelayCapMs} for ${sanitizeForLog(provider)}/${sanitizeForLog(modelId)}; ${retry.failoverEligible === false ? "ending replay-unsafe attempt" : "failing over"}`,
        );
        return false;
      }
      retries.rateLimitSeen ||= rateLimit;
      const retryCount = retries.transientRetryCount;
      const connectionFallback =
        hasFallback &&
        params.isFinalFallbackAttempt === false &&
        retry.failoverEligible === true &&
        retry.connectionFailureReplaySafe === true &&
        !modelWorkState.hasModelWork &&
        retry.reason === "timeout" &&
        isConnectionFailureCode(retry.code) &&
        params.retryConnectionErrors === undefined &&
        transientRetryBudget === undefined &&
        !providerRequestTimeoutExplicit &&
        retry.retryDelaysMs === undefined &&
        retry.retryAfterMs === undefined &&
        !preparedRuntime.snapshot().pluginHarnessOwnsTransport;
      const retryBudget = Math.min(
        connectionFallback ? CONNECTION_FALLBACK_MAX_RETRIES : Infinity,
        transientRetryBudget ?? (rateLimit ? MAX_RATE_LIMIT_ATTEMPTS - 1 : MAX_TRANSIENT_RETRIES),
        retries.rateLimitSeen ? MAX_RATE_LIMIT_ATTEMPTS - 1 : Infinity,
        retries.sharedTpmFallback ? SHARED_TPM_FALLBACK_MAX_RETRIES : Infinity,
        retry.retryDelaysMs?.length ?? Infinity,
      );
      const idleRetryLimit =
        !retry.idleTimedOut ||
        (retry.closing && retryLimitsConfigured) ||
        transientRetryBudget !== undefined
          ? undefined
          : hasFallback
            ? MAX_SILENT_MODEL_RETRIES_WITH_FALLBACK
            : MAX_SILENT_MODEL_RETRIES;
      if (
        retryCount >= retryBudget ||
        (idleRetryLimit !== undefined && retries.idleRetryCount >= idleRetryLimit) ||
        (retry.reason === "output_limit" &&
          retries.outputLimitRetryCount >= MAX_OUTPUT_LIMIT_RETRIES)
      ) {
        if (rateLimit) {
          rateLimitRetriesExhausted = retryBudget === 0 ? 0 : retryCount;
        }
        checkNetworkDuringFallback();
        connectionFailureFallback = connectionFallback;
        recordDecision(
          "rejected",
          connectionFailureFallback ? "connection_fallback" : "retry_budget_exhausted",
        );
        log.error("same-model retries exhausted", {
          provider,
          model: modelId,
          reason: retry.reason,
          retries: retryCount,
          runId: params.runId,
        });
        return false;
      }
      const nowMs = monotonicNow();
      if (
        noFallbackAvailable &&
        retries.transientRetryWindowStartMs !== null &&
        retries.transientRetryResumedAtMs !== null
      ) {
        retries.transientRetryWindowStartMs += nowMs - retries.transientRetryResumedAtMs;
      }
      retries.transientRetryResumedAtMs = nowMs;
      const retryWindowStartMs = retries.transientRetryWindowStartMs ?? nowMs;
      const transient = !rateLimit && retry.reason !== "output_limit";
      const windowed = transient || retries.sharedTpmFallback || retry.retryDelaysMs !== undefined;
      const statedWaitWithinCap =
        retry.retryAfterMs !== undefined &&
        Number.isFinite(retry.retryAfterMs) &&
        retry.retryAfterMs > 0 &&
        (retryDelayCapDisabled ||
          (retryDelayCapMs !== undefined && retry.retryAfterMs <= retryDelayCapMs));
      const honorStatedWait =
        retry.retryDelaysMs === undefined && windowed && noFallbackAvailable && statedWaitWithinCap;
      const extensionBlockedByCap =
        transient && exceedsDelayCap && transientRetryWindowMs > DEFAULT_TRANSIENT_RETRY_WINDOW_MS;
      const maxWindowMs = retries.sharedTpmFallback
        ? SHARED_TPM_FALLBACK_RETRY_TIME_MS
        : transient && !extensionBlockedByCap
          ? transientRetryWindowMs
          : DEFAULT_TRANSIENT_RETRY_WINDOW_MS;
      const windowRemainingMs = maxWindowMs - Math.max(0, nowMs - retryWindowStartMs);
      const delayMs = resolveTransientRetryDelayMs({
        retryNumber: retryCount + 1,
        retryAfterMs: retry.retryAfterMs,
        retryDelaysMs: retry.retryDelaysMs,
        maxDelayMs: rateLimit ? RATE_LIMIT_RETRY_MAX_DELAY_MS : TRANSIENT_RETRY_MAX_DELAY_MS,
        remainingMs: windowed && !honorStatedWait ? windowRemainingMs : Infinity,
      });
      const reserveFallback =
        !noFallbackAvailable &&
        retry.reason !== "output_limit" &&
        transientRetryBudget === undefined &&
        !providerRequestTimeoutExplicit &&
        !preparedRuntime.snapshot().pluginHarnessOwnsTransport &&
        params.timeoutMs > 0 &&
        params.timeoutMs < MAX_TIMER_TIMEOUT_MS;
      const remainingRetryMs = reserveFallback
        ? params.timeoutMs / 2 - (nowMs - fallbackRunStartMonotonicMs)
        : Infinity;
      if (delayMs === undefined || delayMs >= remainingRetryMs) {
        checkNetworkDuringFallback();
        connectionFailureFallback = connectionFallback;
        recordDecision(
          "rejected",
          connectionFailureFallback ? "connection_fallback" : "retry_delay_unavailable",
        );
        const exceedsExplicitCap =
          extensionBlockedByCap ||
          (noFallbackAvailable && exceedsDelayCap && retryDelayCapMs > maxWindowMs);
        const cause =
          delayMs !== undefined
            ? "would use time reserved for fallback"
            : retryWaitMs === Infinity
              ? "floor exceeds representable time"
              : windowed && exceedsExplicitCap && retryWaitMs !== undefined
                ? `provider-stated wait of ${Math.ceil(retryWaitMs / 1000)}s exceeds retry.provider.maxRetryDelayMs=${retryDelayCapMs}`
                : windowed && retryWaitMs !== undefined && retryWaitMs > windowRemainingMs
                  ? `provider-stated wait of ${Math.ceil(retryWaitMs / 1000)}s exceeds the retry window`
                  : "window elapsed";
        log.warn(
          `transient retry ${cause} for ${sanitizeForLog(provider)}/${sanitizeForLog(modelId)} after ${retries.transientRetryCount}/${retryBudget} retries; stopping same-model retries`,
        );
        return false;
      }
      if (retry.reason !== "output_limit" && !honorStatedWait) {
        retries.transientRetryWindowStartMs = retryWindowStartMs;
      }
      if (rateLimit) {
        try {
          await maybeMarkAuthProfileFailure({
            profileId: preparedRuntime.snapshot().lastProfileId,
            reason: resolveProfileFailureReason("rate_limit", { transientRateLimit: true }),
            modelId,
            message: retry.message,
            retryAfterMs: retry.retryAfterMs,
          });
        } catch (error) {
          log.warn(`profile failure mark failed: ${String(error)}`);
        }
      }
      params.abortSignal?.throwIfAborted();
      const outputLimit = retry.reason === "output_limit";
      const attempt =
        (outputLimit
          ? retries.outputLimitRetryCount
          : idleRetryLimit !== undefined
            ? retries.idleRetryCount
            : retryCount) + 1;
      const maxRetries = outputLimit
        ? Math.min(retryBudget, MAX_OUTPUT_LIMIT_RETRIES)
        : idleRetryLimit !== undefined
          ? Math.min(idleRetryLimit, retries.idleRetryCount + retryBudget - retryCount)
          : retryBudget;
      if (outputLimit || log.isEnabled("debug")) {
        log[outputLimit ? "warn" : "debug"](
          `${outputLimit ? "output-limit continuation" : "transient same-model retry"} ${attempt}/${maxRetries} for ${sanitizeForLog(provider)}/${sanitizeForLog(modelId)} reason=${retry.reason}: delayMs=${delayMs} runId=${JSON.stringify(params.runId)} sessionId=${JSON.stringify(input.getSessionId())}`,
        );
      }
      try {
        await (retry.closing
          ? emitWaitStatus("silent")
          : retry.onRetry?.({ attempt, maxRetries, delayMs, reason: retry.reason }));
      } catch {
        log.warn("transient retry status callback failed; continuing retry");
      }
      params.abortSignal?.throwIfAborted();
      const closeRetryWait = params.onRetryWait?.(
        Date.now() + delayMs,
        params.abortSignal,
        rateLimit
          ? { rateLimitStopMessage: renderRateLimitRecoveryStopped(retryCount) }
          : undefined,
      );
      const sleepStartMs = monotonicNow();
      let completed = false;
      try {
        let remainingMs = delayMs;
        while (remainingMs > 0) {
          const chunkMs = Math.min(remainingMs, RETRY_SLEEP_CHUNK_MS);
          try {
            await sleepWithAbort(chunkMs, params.abortSignal);
          } catch (error) {
            params.abortSignal?.throwIfAborted();
            throw error;
          }
          remainingMs -= chunkMs;
        }
        completed = true;
      } finally {
        if (!completed) {
          recordDecision("rejected", "wait_interrupted");
        }
        closeRetryWait?.(completed);
      }
      if (honorStatedWait && retries.transientRetryWindowStartMs !== null) {
        retries.transientRetryWindowStartMs += Math.max(0, monotonicNow() - sleepStartMs);
      }
      retries.transientRetryResumedAtMs = monotonicNow();
      recordDecision("accepted", "backoff_completed");
      retries.transientRetryCount += 1;
      if (retry.reason === "output_limit") {
        retries.outputLimitRetryCount += 1;
      }
      if (retry.idleTimedOut) {
        retries.idleRetryCount += 1;
      }
      return true;
    },
  };
}
