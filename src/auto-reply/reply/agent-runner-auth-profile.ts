import {
  providersShareAuthScope,
  type ProviderAuthAliasLookupParams,
} from "../../agents/provider-auth-aliases.js";
import type { SavedSubscription } from "../../agents/provider-model-route-auth.js";
import { resolveCronSavedSubscription } from "../../cron/inference-binding.js";
import type { FollowupRun } from "./queue.js";

export function resolveRunAuthProfile(
  run: FollowupRun["run"],
  provider: string,
  params?: { config?: ProviderAuthAliasLookupParams["config"] },
): {
  authProfileId?: string;
  authProfileIdSource?: "auto" | "user";
  savedSubscription?: SavedSubscription;
} {
  const authProfileId = providersShareAuthScope(provider, run.provider, {
    config: params?.config ?? run.config,
    workspaceDir: run.workspaceDir,
  })
    ? run.authProfileId
    : undefined;
  return {
    authProfileId,
    authProfileIdSource: authProfileId ? run.authProfileIdSource : undefined,
    ...(run.scheduledAutomation && provider === run.provider
      ? { savedSubscription: resolveCronSavedSubscription(run.scheduledAutomation.job, provider) }
      : {}),
  };
}

export function resolveFallbackCandidateRun(
  run: FollowupRun["run"],
  provider: string,
  model: string,
): FollowupRun["run"] {
  const probe = run.autoFallbackPrimaryProbe;
  const isPrimaryProbeCandidate = probe && provider === probe.provider && model === probe.model;
  if (
    !probe ||
    provider !== probe.fallbackProvider ||
    isPrimaryProbeCandidate ||
    !probe.fallbackAuthProfileId
  ) {
    return run;
  }
  const candidateRun: FollowupRun["run"] = {
    ...run,
    provider,
    model,
    authProfileId: probe.fallbackAuthProfileId,
  };
  if (probe.fallbackAuthProfileIdSource) {
    candidateRun.authProfileIdSource = probe.fallbackAuthProfileIdSource;
  } else {
    delete candidateRun.authProfileIdSource;
  }
  return candidateRun;
}
