import { resolveModelProviderAuthConfig } from "../../agents/model-auth-provider-route.js";
import {
  resolveProviderIdForAuth,
  type ProviderAuthAliasLookupParams,
} from "../../agents/provider-auth-aliases.js";
import type { FollowupRun } from "./queue.js";

export function resolveRunAuthProfile(
  run: FollowupRun["run"],
  provider: string,
  params?: { config?: ProviderAuthAliasLookupParams["config"]; model?: string },
): { authProfileId?: string; authProfileIdSource?: "auto" | "user" } {
  const {
    provider: primaryProvider,
    authProfileId: requestedAuthProfileId,
    authProfileIdSource,
  } = run;
  const resolveAuthScope = (
    candidateProvider: string,
    model: string,
    config: ProviderAuthAliasLookupParams["config"],
  ) =>
    resolveProviderIdForAuth(candidateProvider, {
      config: resolveModelProviderAuthConfig({
        config,
        provider: candidateProvider,
        modelId: model,
        workspaceDir: run.workspaceDir,
      }),
      workspaceDir: run.workspaceDir,
    });
  const sharesAuthScope =
    resolveAuthScope(provider, params?.model ?? run.model, params?.config ?? run.config) ===
    resolveAuthScope(primaryProvider, run.model, run.config);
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
  params?: {
    configuredAuthProfileId?: string;
    config?: ProviderAuthAliasLookupParams["config"];
  },
): FollowupRun["run"] {
  const probe = run.autoFallbackPrimaryProbe;
  const isPrimaryProbeCandidate = probe && provider === probe.provider && model === probe.model;
  let candidateRun = run;
  if (
    probe &&
    provider === probe.fallbackProvider &&
    !isPrimaryProbeCandidate &&
    probe.fallbackAuthProfileId
  ) {
    candidateRun = {
      ...run,
      provider,
      model: probe.fallbackModel,
      authProfileId: probe.fallbackAuthProfileId,
    };
    if (probe.fallbackAuthProfileIdSource) {
      candidateRun.authProfileIdSource = probe.fallbackAuthProfileIdSource;
    } else {
      delete candidateRun.authProfileIdSource;
    }
  }
  const configuredAuthProfileId = params?.configuredAuthProfileId?.trim();
  if (
    !configuredAuthProfileId ||
    resolveRunAuthProfile(candidateRun, provider, { ...params, model }).authProfileIdSource ===
      "user"
  ) {
    return candidateRun;
  }
  return {
    ...candidateRun,
    provider,
    model,
    authProfileId: configuredAuthProfileId,
    authProfileIdSource: "user",
  };
}
