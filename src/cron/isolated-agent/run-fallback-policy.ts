import type { RunEntryModelResolve } from "../../agents/embedded-agent-runner/run-entry.types.js";
import { resolveModelCandidateChain } from "../../agents/model-fallback-candidates.js";
import type { ModelFallbackCandidate } from "../../agents/model-fallback.types.js";
import type { ModelRef } from "../../agents/model-ref-shared.js";
import { appendAuthProfileSuffix } from "../../agents/model-selection-config.js";
import { resolveAgentModelFallbackValues } from "../../config/model-input.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { buildAgentHookContextChannelFields } from "../../plugins/hook-agent-context.js";
import { createLazyImportLoader } from "../../shared/lazy-promise.js";
import { resolveCronSubscriptionPin } from "../inference-binding.js";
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
                savedSubscription
                  ? (configuredFallbackProfileId ??
                      resolveCronSubscriptionPin(params.job, provider))
                  : undefined,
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
