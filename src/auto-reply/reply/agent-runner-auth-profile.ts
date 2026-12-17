import {
  providersShareAuthScope,
  type ProviderAuthAliasLookupParams,
} from "../../agents/provider-auth-aliases.js";
import type { FollowupRun } from "./queue.js";

export function resolveRunAuthProfile(
  run: FollowupRun["run"],
  provider: string,
  params?: { config?: ProviderAuthAliasLookupParams["config"] },
): { authProfileId?: string; authProfileIdSource?: "auto" | "user" } {
  const {
    provider: primaryProvider,
    authProfileId: requestedAuthProfileId,
    authProfileIdSource,
  } = run;
  const aliasParams = { config: params?.config ?? run.config, workspaceDir: run.workspaceDir };
  const sharesAuthScope = providersShareAuthScope(provider, primaryProvider, aliasParams);
  const authProfileId = sharesAuthScope ? requestedAuthProfileId : undefined;
  return {
    authProfileId,
    authProfileIdSource: authProfileId ? authProfileIdSource : undefined,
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
