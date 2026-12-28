import { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { classifyOAuthRefreshFailureError } from "../../agents/auth-profiles/oauth-refresh-failure.js";
import { isFailedOAuthRefreshFence } from "../../agents/auth-profiles/oauth-refresh-marker.js";
import {
  resolveAuthProfileEligibility,
  resolveAuthProfileOrder,
} from "../../agents/auth-profiles/order.js";
import { createSelectedAuthProfileUnavailableError } from "../../agents/auth-profiles/selection-error.js";
import type { RunEntryModelResolve } from "../../agents/embedded-agent-runner/run-entry.types.js";
import { FailoverError } from "../../agents/failover/error.js";
import { isNonSecretApiKeyMarker } from "../../agents/model-auth-markers.js";
import { isAuthModeAllowedForModel } from "../../agents/model-auth-policy.js";
import {
  hasSyntheticLocalProviderAuthConfig,
  resolveConfigAwareEnvApiKey,
  resolveUsableCustomProviderApiKey,
} from "../../agents/model-auth-provider-config.js";
import { resolveModelCandidateChain } from "../../agents/model-fallback-candidates.js";
import type { RunWithModelFallbackParams } from "../../agents/model-fallback-runner.types.js";
import type { ModelFallbackCandidate } from "../../agents/model-fallback.types.js";
import {
  EXPLICIT_LOCAL_HOSTNAMES,
  isLocalProviderBaseUrl,
  isSelfHostedProviderId,
} from "../../agents/model-provider-local.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { appendAuthProfileSuffix } from "../../agents/model-selection-config.js";
import { resolveProviderModelAuthRoutes } from "../../agents/provider-model-route-fence.js";
import { resolveAgentModelFallbackValues } from "../../config/model-input.js";
import { resolveMergedModelProviderConfig } from "../../config/model-provider-config.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  refuseMissingCronPinnedAccount,
  refuseUnavailableCronSubscription,
} from "../../gateway/operator-refusal.js";
import { buildAgentHookContextChannelFields } from "../../plugins/hook-agent-context.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { resolveCronFallbackAuth, resolveCronSubscriptionPin } from "../inference-binding.js";
import { resolveCronExecutionRetryHint } from "../retry-hint.js";
import type { CronJob, CronStoredJob } from "../types.js";
import { resolveCurrentChannelTarget } from "./channel-output-policy.js";
import {
  resolveEffectiveModelFallbacks,
  resolveSubagentModelFallbacksOverride,
} from "./run-execution.runtime.js";
import { logWarn } from "./run.runtime.js";

const cronModelPreflightRuntimeLoader = createLazyImportLoader(
  () => import("./model-preflight.runtime.js"),
);

export async function prepareCronModelResolveInput(
  params: Pick<RunEntryModelResolve, "cwd" | "prompt"> & {
    cronSession: { sessionEntry: Pick<SessionEntry, "modelSelectionLocked"> };
    job: Pick<CronJob, "id">;
    trigger?: "cron" | "event";
    runSessionKey: string;
    resolvedDelivery: Pick<Parameters<typeof resolveCurrentChannelTarget>[0], "to" | "threadId"> & {
      accountId?: string;
    };
    messageChannel: string | undefined;
  },
) {
  const currentChannelId = await resolveCurrentChannelTarget({
    channel: params.messageChannel,
    to: params.resolvedDelivery.to,
    threadId: params.resolvedDelivery.threadId,
  });
  const modelResolve: RunEntryModelResolve = {
    prompt: params.prompt,
    cwd: params.cwd,
    modelSelectionLocked: params.cronSession.sessionEntry.modelSelectionLocked,
    context: {
      trigger: params.trigger === "event" ? "event" : "cron",
      jobId: params.job.id,
      ...buildAgentHookContextChannelFields({
        sessionKey: params.runSessionKey,
        messageChannel: params.messageChannel,
        messageTo: params.resolvedDelivery.to,
        currentChannelId,
        agentAccountId: params.resolvedDelivery.accountId,
      }),
    },
  };
  return { modelResolve, currentChannelId };
}

export function resolveCronFallbacksOverride(params: {
  cfg: OpenClawConfig;
  job: CronJob;
  agentId: string;
  selectedModel?: ModelRef;
  useSubagentFallbacks?: boolean;
  inheritDefaultFallbacksForAgentStringModel?: boolean;
  sessionModelOverrideSource?: "auto" | "user";
}): string[] | undefined {
  const payload = params.job.payload.kind === "agentTurn" ? params.job.payload : undefined;
  const payloadFallbacks = Array.isArray(payload?.fallbacks) ? payload.fallbacks : undefined;
  const hasCronPayloadModelOverride =
    typeof payload?.model === "string" && payload.model.trim().length > 0;
  if (payloadFallbacks !== undefined) {
    return payloadFallbacks;
  }
  if (params.sessionModelOverrideSource === "user" && !hasCronPayloadModelOverride) {
    return resolveEffectiveModelFallbacks({
      cfg: params.cfg,
      agentId: params.agentId,
      selectedModel: params.selectedModel,
      hasSessionModelOverride: true,
      modelOverrideSource: "user",
    });
  }
  if (params.useSubagentFallbacks === true && !hasCronPayloadModelOverride) {
    const subagentFallbacksOverride = resolveSubagentModelFallbacksOverride(
      params.cfg,
      params.agentId,
    );
    if (subagentFallbacksOverride !== undefined) {
      return subagentFallbacksOverride;
    }
  }
  if (!hasCronPayloadModelOverride && params.inheritDefaultFallbacksForAgentStringModel === true) {
    const defaultFallbacks = resolveAgentModelFallbackValues(params.cfg.agents?.defaults?.model);
    if (defaultFallbacks.length > 0) {
      return defaultFallbacks;
    }
  }
  return resolveEffectiveModelFallbacks({
    cfg: params.cfg,
    agentId: params.agentId,
    selectedModel: params.selectedModel,
    hasSessionModelOverride: hasCronPayloadModelOverride,
    modelOverrideSource: hasCronPayloadModelOverride ? "auto" : undefined,
  });
}

export function resolveCronPreflightCandidates(params: {
  cfg: OpenClawConfig;
  job: CronStoredJob;
  agentId: string;
  provider: string;
  model: string;
  useSubagentFallbacks?: boolean;
  inheritDefaultFallbacksForAgentStringModel?: boolean;
  sessionModelOverrideSource?: "auto" | "user";
}): ModelFallbackCandidate[] {
  const fallbacksOverride = resolveCronFallbacksOverride({
    ...params,
    selectedModel: { provider: params.provider, model: params.model },
  });
  return resolveModelCandidateChain({
    cfg: params.cfg,
    agentId: params.agentId,
    provider: params.provider,
    model: params.model,
    requestedRouteResolution: "resolved",
    fallbacksOverride,
  });
}

export async function resolveCronPreflight(
  params: Parameters<typeof resolveCronPreflightCandidates>[0] & { manualRun?: boolean },
) {
  const modelPreflightRuntime = await cronModelPreflightRuntimeLoader.load();
  const preflightCandidates = resolveCronPreflightCandidates(params);
  let firstUnavailableReason: string | undefined;
  for (const [index, candidate] of preflightCandidates.entries()) {
    const candidatePreflight = await modelPreflightRuntime.preflightCronModelProvider({
      cfg: params.cfg,
      provider: candidate.provider,
      model: candidate.model,
      manualRun: params.manualRun,
    });
    if (candidatePreflight.status === "unavailable") {
      firstUnavailableReason ??= candidatePreflight.reason;
      continue;
    }
    const savedSubscription = resolveCronSubscriptionPin(params.job, undefined);
    const modelFallbacksOverride =
      candidate.provider !== params.provider || candidate.model !== params.model
        ? preflightCandidates
            .slice(index + 1)
            .map(({ provider, model, configuredFallbackProfileId }) =>
              appendAuthProfileSuffix(
                `${provider}/${model}`,
                savedSubscription ? configuredFallbackProfileId : undefined,
              ),
            )
        : undefined;
    if (modelFallbacksOverride && firstUnavailableReason !== undefined) {
      logWarn(
        `[cron:${params.job.id}] ${firstUnavailableReason}; continuing with fallback ${candidate.provider}/${candidate.model}.`,
      );
    }
    return {
      ok: true as const,
      provider: candidate.provider,
      model: candidate.model,
      configuredFallbackProfileId: savedSubscription
        ? candidate.configuredFallbackProfileId
        : undefined,
      modelFallbacksOverride,
      runtimePluginCandidates: preflightCandidates.slice(index),
    };
  }
  if (firstUnavailableReason !== undefined) {
    return { ok: false as const, reason: firstUnavailableReason };
  }
  return {
    ok: true as const,
    provider: params.provider,
    model: params.model,
    modelFallbacksOverride: undefined,
    runtimePluginCandidates: preflightCandidates,
  };
}

export function resolveCronFallbackPolicy(
  job: CronStoredJob | undefined,
  current: {
    provider: string;
    authProfileId?: string;
    configuredProfileId?: string;
  },
  promotedByPreflight = false,
):
  | Pick<RunWithModelFallbackParams<unknown>, "resolveCandidatePin" | "onAttemptFailure">
  | undefined {
  const recorded = resolveCronSubscriptionPin(job, undefined);
  const recordedProvider = job?.inferenceBinding?.provider;
  if (!job || !recorded || typeof recordedProvider !== "string") {
    return undefined;
  }
  const fallbackPin = (provider: string, id?: string) =>
    resolveCronFallbackAuth(job, current, provider, id)?.authProfileId;
  const refused = new Set<string>();
  let substitute: string | undefined;
  let nextSubscription: (() => string | undefined) | undefined;
  let recovering = false;
  let transientFailure = false;
  let namedKeyRemaining = false;
  let requireNamedKey = false;
  let retryableRefresh: Error | undefined;
  function finishRecovery(): "stop" | undefined {
    requireNamedKey = namedKeyRemaining;
    return requireNamedKey ? undefined : "stop";
  }
  return {
    onAttemptFailure(attempt, error, pin) {
      const { retryable } = resolveCronExecutionRetryHint({
        classifiedReason: attempt.reason,
        error: undefined,
      });
      if (error !== undefined) {
        transientFailure = retryable;
      }
      const saved = resolveCronSubscriptionPin(job, attempt.provider);
      const renewal = classifyOAuthRefreshFailureError(error);
      const failed =
        (error instanceof FailoverError ? error.profileId : undefined) ?? renewal?.profileId ?? pin;
      if (renewal && (saved || pin)) {
        if (!renewal.reason && !renewal.retryable) {
          return finishRecovery();
        }
        if (!renewal.reason && !recovering && error instanceof Error) {
          retryableRefresh = error;
          return undefined;
        }
        if (nextSubscription && pin && failed === pin && !refused.has(pin)) {
          refused.add(pin);
          if (nextSubscription()) {
            return "retry";
          }
        }
        return finishRecovery();
      }
      const recoveryProfile = saved ?? (refused.size > 0 ? pin : undefined);
      if (recovering && recoveryProfile) {
        if (namedKeyRemaining) {
          return finishRecovery();
        }
        if (retryable || attempt.reason === "context_overflow") {
          if (error instanceof Error) {
            throw error;
          }
          return "stop";
        }
        const unavailable = createSelectedAuthProfileUnavailableError({
          provider: attempt.provider,
          modelId: attempt.model,
          profileId: recoveryProfile,
        });
        unavailable.message += ` ${attempt.error}`;
        unavailable.cause = error;
        throw unavailable;
      }
      if (saved && (!failed || failed === saved || failed === substitute)) {
        return attempt.reason === "auth" || attempt.reason === "auth_permanent"
          ? finishRecovery()
          : undefined;
      }
      return undefined;
    },
    resolveCandidatePin(candidate, auth, remaining = []) {
      const nextCandidate = remaining[0];
      const saved = resolveCronSubscriptionPin(job, candidate.provider);
      const fallback = candidate.configuredFallbackProfileId;
      const pin = fallbackPin(candidate.provider, fallback);
      const selected =
        pin ?? (candidate.provider === current.provider ? current.authProfileId : undefined);
      const credential = selected ? auth?.store.profiles[selected] : undefined;
      nextSubscription = undefined;
      const automatic =
        job.inferenceBinding?.source === "auto" &&
        !fallback &&
        !(candidate.routeOrigin === "requested" && current.configuredProfileId);
      const failed = credential?.type === "oauth" && isFailedOAuthRefreshFence(credential);
      recovering = failed || refused.size > 0;
      const unavailable = (profileId: string) =>
        createSelectedAuthProfileUnavailableError({
          provider: candidate.provider,
          modelId: candidate.model,
          profileId,
        });
      if (!auth) {
        return pin;
      }
      const namedKey = (id?: string) =>
        id && id !== recorded && auth.store.profiles[id]?.type === "api_key";
      namedKeyRemaining = remaining.some((next) =>
        namedKey(fallbackPin(next.provider, next.configuredFallbackProfileId)),
      );
      const useNamedKey = namedKey(pin);
      if (useNamedKey || requireNamedKey) {
        recovering = false;
        return useNamedKey ? pin : null;
      }
      const original = auth.store.profiles[recorded];
      const usingRecorded = current.authProfileId === recorded && !current.configuredProfileId;
      const recordedRefusal = original?.type === "oauth" && isFailedOAuthRefreshFence(original);
      if (candidate.routeOrigin !== "requested" && usingRecorded && recordedRefusal) {
        return null;
      }
      if (selected && failed && (!automatic || selected !== saved)) {
        if (transientFailure) {
          recovering = false;
          return null;
        }
        if (namedKeyRemaining) {
          requireNamedKey = true;
          return null;
        }
        throw unavailable(selected);
      }
      const eligibility = resolveAuthProfileEligibility({
        ...auth,
        provider: recordedProvider,
        profileId: recorded,
        includePendingOAuthRefresh: true,
      });
      const expired = eligibility.reasonCode === "expired";
      const replacing =
        retryableRefresh !== undefined ||
        (job.inferenceBinding?.source === "auto" &&
          usingRecorded &&
          (!original || original.type === "api_key" || expired));
      const blockedKey = credential?.type === "api_key" && selected === recorded;
      if (fallback && (blockedKey || (replacing && !credential))) {
        if (!nextCandidate && !transientFailure) {
          throw retryableRefresh ?? unavailable(recorded);
        }
        return null;
      }
      const backup = promotedByPreflight || candidate.routeOrigin !== "requested";
      const needsSubscription = saved ? selected === saved : backup && !pin;
      if (!needsSubscription) {
        return pin;
      }
      if (automatic || !saved) {
        const { store } = auth;
        const routes = resolveProviderModelAuthRoutes({
          provider: candidate.provider,
          modelId: candidate.model,
          config: auth.cfg,
        });
        const canServe = (id: string) => {
          const profile = store.profiles[id];
          if (!profile || profile.type === "api_key" || refused.has(id)) {
            return false;
          }
          const account = {
            provider: profile.provider,
            mode: profile.type,
            authFlow: profile.type === "oauth" ? profile.authFlow : undefined,
          };
          return routes?.kind === "routes"
            ? routes.routes.some(({ api, baseUrl }) =>
                isAuthModeAllowedForModel({ ...account, modelApi: api, modelBaseUrl: baseUrl }),
              )
            : isAuthModeAllowedForModel(account);
        };
        const { provider, model } = candidate;
        if (
          !saved &&
          !isCloudModelRef(model) &&
          !resolveAuthProfileOrder({ ...auth, provider }).length
        ) {
          const cfg = auth.cfg;
          const config = resolveMergedModelProviderConfig(cfg, provider);
          const env = resolveConfigAwareEnvApiKey(cfg, provider);
          const key = resolveUsableCustomProviderApiKey({ cfg, provider }) ?? env;
          const local = config
            ? isLocalProviderBaseUrl(config.baseUrl, EXPLICIT_LOCAL_HOSTNAMES, key?.apiKey)
            : isSelfHostedProviderId(provider);
          if (
            (!env || isNonSecretApiKeyMarker(env.apiKey)) &&
            (key
              ? local && isNonSecretApiKeyMarker(key.apiKey)
              : hasSyntheticLocalProviderAuthConfig({ cfg, provider }))
          ) {
            return undefined;
          }
        }
        nextSubscription = () =>
          resolveAuthProfileOrder({
            ...auth,
            provider: candidate.provider,
            forModel: candidate.model,
            includePendingOAuthRefresh: true,
          }).find(canServe);
        if (saved && eligibility.eligible && canServe(saved)) {
          return saved;
        }
        substitute = nextSubscription();
        if (substitute) {
          return substitute;
        }
        if (transientFailure) {
          return null;
        }
        if (
          (recovering && !namedKeyRemaining) ||
          ((expired || retryableRefresh) && !nextCandidate)
        ) {
          throw retryableRefresh ?? unavailable(recorded);
        }
        if (nextCandidate || (original && original.type !== "api_key")) {
          return null;
        }
      } else if (credential && credential.type !== "api_key") {
        return pin;
      }
      const cause = unavailable(recorded);
      throw job.inferenceBinding?.source === "auto"
        ? refuseUnavailableCronSubscription(cause)
        : refuseMissingCronPinnedAccount(cause);
    },
  };
}
