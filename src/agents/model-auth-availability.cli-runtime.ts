import {
  normalizeProviderId,
  normalizeProviderIdForAuth,
} from "@openclaw/model-catalog-core/provider-id";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import { passesManifestOwnerBasePolicy } from "../plugins/manifest-owner-policy.js";
import type { PluginMetadataSnapshot } from "../plugins/plugin-metadata-snapshot.types.js";
import type { PreparedAgentCredentialModes } from "./agent-auth-credential-modes.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import {
  resolveCliRuntimeCanonicalProvider,
  resolveCliRuntimeModelBackendBinding,
} from "./cli-backends.js";
import { selectCliExecutionAuthProfile } from "./cli-execution-auth.js";
import { resolveBundledCliBackendAuthPolicy } from "./cli-runner/cli-backend-auth-policy.js";
import type {
  ModelAuthAvailabilityEvaluation,
  ModelAuthAvailabilityRef,
  ModelAuthAvailabilityResolver,
} from "./model-auth-availability.types.js";
import {
  resolveCliRuntimeExecutionProvider,
  type CliRuntimeAuthDirectories,
} from "./model-runtime-aliases.js";
import type { resolveModelRuntimePolicy } from "./model-runtime-policy.js";
import {
  collectPreparedModelRuntimeConfiguredRefs,
  collectPreparedModelRuntimeProviderIds,
} from "./prepared-model-runtime.configured.js";

export function createCliRuntimeModelAuthEvaluator(
  params: {
    cfg: OpenClawConfig;
    authStore: AuthProfileStore;
    agentId?: string;
    metadataSnapshot?: PluginMetadataSnapshot;
    preparedCliRuntimeAuthDirectories?: CliRuntimeAuthDirectories;
    preparedRuntimeAuthModes?: PreparedAgentCredentialModes;
    preparedSyntheticAuthComplete?: boolean;
  },
  evaluateProviderAuth: ModelAuthAvailabilityResolver["evaluateModelAuth"],
) {
  let configuredRuntimes: ReadonlySet<string> | undefined;
  return (
    provider: string,
    ref: ModelAuthAvailabilityRef,
    evaluation: ModelAuthAvailabilityEvaluation,
    configuredRuntimePolicy?: ReturnType<typeof resolveModelRuntimePolicy>,
  ): ModelAuthAvailabilityEvaluation | undefined => {
    const selectedProfileId = ref.pinnedProfileId?.trim() || ref.preferredProfileId?.trim();
    const explicitRuntimeId = ref.runtimeId === "auto" ? undefined : ref.runtimeId;
    const explicitRuntimeAuthPolicy = explicitRuntimeId
      ? resolveBundledCliBackendAuthPolicy(explicitRuntimeId)
      : undefined;
    if (
      explicitRuntimeId === "openclaw" ||
      (!explicitRuntimeAuthPolicy?.strictSelectedProfile &&
        ((explicitRuntimeId && evaluation.availability === true && evaluation.selectedProfileId) ||
          (evaluation.routeResolution !== null &&
            (!explicitRuntimeId || selectedProfileId || evaluation.selectedProfileId))))
    ) {
      return undefined;
    }
    const normalizedProvider = normalizeProviderId(provider);
    if (normalizedProvider === "openai") {
      return undefined;
    }
    const runtimeProvider = explicitRuntimeId
      ? explicitRuntimeId
      : (resolveCliRuntimeExecutionProvider(
          {
            provider,
            cfg: params.cfg,
            agentId: params.agentId,
            modelId: ref.modelId,
            authProfileId: selectedProfileId,
            metadataSnapshot: params.metadataSnapshot,
            preparedAuthDirectories: params.preparedCliRuntimeAuthDirectories,
          },
          configuredRuntimePolicy,
        ) ?? normalizedProvider);
    const normalizedRuntimeProvider = normalizeProviderId(runtimeProvider);
    const runtimeOwners =
      params.metadataSnapshot?.owners?.cliBackends.get(normalizedRuntimeProvider);
    const binding = resolveCliRuntimeModelBackendBinding({
      provider,
      runtime: runtimeProvider,
      config:
        runtimeOwners?.length && normalizedRuntimeProvider !== normalizedProvider
          ? params.cfg
          : undefined,
    });
    if (
      !binding &&
      !runtimeOwners?.length &&
      !resolveCliRuntimeCanonicalProvider({ runtime: runtimeProvider })
    ) {
      return undefined;
    }
    if (ref.runtimeId && runtimeProvider !== normalizedProvider && !binding) {
      return { availability: false, routeResolution: null, unavailableReason: "missing-auth" };
    }
    if (runtimeOwners?.length) {
      const normalizedPluginConfig = normalizePluginsConfig(params.cfg.plugins);
      if (
        !runtimeOwners.some((pluginId) =>
          passesManifestOwnerBasePolicy({
            plugin: { id: pluginId },
            normalizedConfig: normalizedPluginConfig,
          }),
        )
      ) {
        return {
          ...evaluation,
          availability: false,
          unavailableReason: "missing-auth",
          unavailableUntil: undefined,
        };
      }
    }
    const authPolicy =
      explicitRuntimeAuthPolicy ?? resolveBundledCliBackendAuthPolicy(runtimeProvider);
    if (
      selectedProfileId &&
      authPolicy?.strictSelectedProfile &&
      !authPolicy.nativeAuthProfileIds?.includes(selectedProfileId)
    ) {
      return ref.pinnedProfileId
        ? evaluateProviderAuth(provider, {
            modelId: ref.modelId,
            requiredProfileId: selectedProfileId,
          })
        : evaluation;
    }
    if (!selectedProfileId && authPolicy?.strictSelectedProfile) {
      const profile = selectCliExecutionAuthProfile({
        cliExecutionProvider: runtimeProvider,
        authProfileProvider: provider,
        config: params.cfg,
        store: params.authStore,
        forModel: ref.modelId,
        readinessMode: "read-only",
        metadataSnapshot: params.metadataSnapshot,
      });
      if (profile?.kind === "stored") {
        return evaluateProviderAuth(profile.provider, {
          modelId: ref.modelId,
          requiredProfileId: profile.profileId,
        });
      }
    }
    const runtimeAuth = { id: runtimeProvider, source: "native" as const };
    const runtimeAuthMode =
      params.preparedRuntimeAuthModes?.[normalizeProviderIdForAuth(runtimeProvider)];
    if (normalizedRuntimeProvider === normalizedProvider && typeof runtimeAuthMode !== "object") {
      return runtimeOwners?.length ? { ...evaluation, runtimeAuth } : undefined;
    }
    if (runtimeAuthMode !== undefined) {
      return {
        availability: true,
        routeResolution: null,
        selectedAuthMode:
          typeof runtimeAuthMode === "string" ? runtimeAuthMode : runtimeAuthMode.mode,
        evidence: "runtime",
        runtimeAuth,
      };
    }
    configuredRuntimes ??= new Set(
      collectPreparedModelRuntimeProviderIds(
        params.cfg,
        {},
        false,
        collectPreparedModelRuntimeConfiguredRefs(params.cfg, params.agentId),
        params.agentId,
      ),
    );
    return params.preparedSyntheticAuthComplete || configuredRuntimes.has(normalizedRuntimeProvider)
      ? {
          availability: false,
          routeResolution: null,
          unavailableReason: "missing-auth",
          runtimeAuth,
        }
      : { availability: undefined, routeResolution: null, runtimeAuth };
  };
}
