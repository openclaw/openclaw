/** CLI-runtime availability follows execution's forwarded account or native login. */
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
import {
  evaluateCliExecutionAuthProfileAdmission,
  selectCliExecutionAuthProfile,
} from "./cli-execution-auth.js";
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

/** Builds one resolver's CLI-runtime evaluator; undefined leaves provider auth in charge. */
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
    // Strict CLIs own plugin admission and forwarded-account readiness. Other explicit CLIs
    // can keep a usable provider account even without a route artifact.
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
    // Direct CLI refs have no alias, but still own plugin and selected-account checks.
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
    // Agent harnesses can use provider auth without registering a CLI backend.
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
      ref.pinnedProfileId?.trim() &&
      selectedProfileId &&
      authPolicy &&
      !authPolicy.nativeAuthProfileIds?.includes(selectedProfileId)
    ) {
      const admission = evaluateCliExecutionAuthProfileAdmission({
        cliExecutionProvider: runtimeProvider,
        canonicalProvider: resolveCliRuntimeCanonicalProvider({
          runtime: runtimeProvider,
          config: params.cfg,
          includeSetupRegistry: true,
          metadataSnapshot: params.metadataSnapshot,
        }),
        credential: params.authStore.profiles[selectedProfileId],
        explicitSelection: true,
      });
      if (admission.kind !== "accepted") {
        // Native login cannot rescue an account execution refuses to forward.
        return {
          availability: false,
          routeResolution: null,
          selectedProfileId,
          unavailableReason: admission.kind === "missing" ? "missing-auth" : "auth-failed",
        };
      }
      if (!authPolicy.strictSelectedProfile && admission.credential.type === "api_key") {
        // Forwarded static credentials still need materialization; a native OAuth login
        // cannot satisfy their SecretRefs. CLI-owned OAuth refresh stays with the runtime.
        return evaluateProviderAuth(admission.credential.provider, {
          modelId: ref.modelId,
          requiredProfileId: selectedProfileId,
        });
      }
    }
    if (
      selectedProfileId &&
      authPolicy?.strictSelectedProfile &&
      !authPolicy.nativeAuthProfileIds?.includes(selectedProfileId)
    ) {
      // This CLI forbids account substitution while materializing selected auth.
      // Neither shared profiles nor its native login can rescue that selection.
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
      // Without a forwarded account, the prepared native login owns readiness.
      return {
        availability: true,
        routeResolution: null,
        selectedAuthMode:
          typeof runtimeAuthMode === "string" ? runtimeAuthMode : runtimeAuthMode.mode,
        evidence: "runtime",
        runtimeAuth,
      };
    }
    if (normalizedRuntimeProvider === normalizedProvider) {
      return runtimeOwners?.length ? { ...evaluation, runtimeAuth } : undefined;
    }
    // Preparation probes the native login of every configured runtime; only routes found by
    // later discovery wait for the full catalog's probe.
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
