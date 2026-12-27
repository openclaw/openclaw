import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { normalizeUniqueStringEntries } from "@openclaw/normalization-core/string-normalization";
import pMap from "p-map";
import {
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveDefaultAgentId,
} from "../../agents/agent-scope.js";
import {
  type AuthProfileCredential as ProfileEntry,
  type AuthProfileEligibilityReasonCode,
  externalCliDiscoveryScoped,
  ensureAuthProfileStoreAsync,
  listProfilesForProvider,
  resolveAuthProfileDisplayLabel,
  resolveAuthProfileEligibility,
  isProfileInCooldown,
  resolveProfilesUnavailableReason,
  upsertAuthProfileWithLock,
} from "../../agents/auth-profiles.js";
import { resolveAuthProfileOrderWithMetadata } from "../../agents/auth-profiles/order.js";
import { getScopedAuthProfileEnv } from "../../agents/auth-profiles/store.js";
import { hasRejectedSetupSignIn } from "../../agents/auth-profiles/usage-state.js";
import {
  prepareAuthProfileModelProbe,
  recordSetupKeyCheck,
} from "../../agents/auth-profiles/usage.js";
import { CONNECTION_CHECK_PROMPT } from "../../agents/connection-check.js";
import { describeFailoverError } from "../../agents/failover-error.js";
import { FAILOVER_PROBE_STATUS as PROBE_STATUS_BY_FAILOVER_REASON } from "../../agents/failover/probe-status.js";
import { IsolatedCompletionError } from "../../agents/isolated-completion-error.js";
import type { RunIsolatedCompletionParams } from "../../agents/isolated-completion-types.js";
import { resolveMemorySearchEmbeddingSelection } from "../../agents/memory-search.js";
import { isNonSecretApiKeyMarker } from "../../agents/model-auth-markers.js";
import {
  hasSyntheticLocalProviderAuthConfig,
  hasUsableCustomProviderApiKey,
  resolveEnvApiKey,
  resolveProviderEntryApiKeyBinding,
  resolveProviderEntryApiKeyProfileReference,
  resolveUsableCustomProviderApiKey,
} from "../../agents/model-auth.js";
import { scopeModelCatalogAuth } from "../../agents/model-catalog-auth-scope.js";
import { findNormalizedProviderValue, normalizeProviderId } from "../../agents/model-selection.js";
import { resolveProviderIdForAuth } from "../../agents/provider-auth-aliases.js";
import { prepareLocalCapabilityAccountSecrets } from "../../cli/capability-cli/local-account-secrets.js";
import { cloneEnvWithPlatformSemantics } from "../../config/config-env-vars.js";
import { resolveMergedModelProviderEntry } from "../../config/model-provider-config.js";
import {
  copyConfigResolutionFacts,
  copyConfigResolutionFactsExcept,
  resolveConfigSecretRef,
} from "../../config/resolution-facts.js";
import type { ModelApi } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  hasConfiguredSecretInput,
  normalizeSecretInputString,
  resolveSecretInputRef,
} from "../../config/types.secrets.js";
import { type SecretRefResolveCache, resolveSecretRefString } from "../../secrets/resolve.js";
import { appendConfigPathSegment } from "../../shared/dot-path.js";
import { monotonicNow } from "../../shared/monotonic-time.js";
import { scheduleAbsoluteDeadline } from "../../utils/absolute-deadline.js";
import { redactStatusSecrets as redactAuthProbeError } from "../status-all/format.js";
import { createAuthProbeWork, disposeAuthProbeDirectory } from "./list.probe.cleanup.js";
import {
  buildProbeCandidateMap,
  loadProbeModelCatalog,
  selectProbeModel,
} from "./list.probe.models.js";
import { formatMs } from "./shared.js";

export { redactAuthProbeError };

export type AuthProbeStatus =
  | "skipped"
  | "ok"
  | "auth"
  | "rate_limit"
  | "billing"
  | "timeout"
  | "format"
  | "unknown"
  | "no_model";

export type AuthProbeReasonCode =
  | "excluded_by_auth_order"
  | "usage_limit_reached"
  | keyof typeof ELIGIBILITY_PROBE_ERRORS
  | "no_model";

export type AuthProbeResult = {
  provider: string;
  model?: string;
  profileId?: string;
  label: string;
  source: "profile" | "env" | "models.json";
  mode?: string;
  status: AuthProbeStatus;
  reasonCode?: AuthProbeReasonCode;
  error?: string;
  latencyMs?: number;
};

type AuthProbeTarget = Pick<
  AuthProbeResult,
  "provider" | "profileId" | "label" | "source" | "mode"
> & {
  model?: { provider: string; model: string } | null;
  recovery?: RunIsolatedCompletionParams["accountProbe"];
  onVerified?: () => Promise<boolean>;
  boundValue?: string;
  useRuntimeAuth?: boolean;
};

function buildProbeResult(
  target: AuthProbeTarget,
  outcome: Pick<AuthProbeResult, "status" | "reasonCode" | "error" | "latencyMs">,
): AuthProbeResult {
  return {
    provider: target.provider,
    model: target.model ? `${target.model.provider}/${target.model.model}` : undefined,
    profileId: target.profileId,
    label: target.label,
    source: target.source,
    mode: target.mode,
    ...outcome,
  };
}

function buildNoModelProbeResult(target: AuthProbeTarget): AuthProbeResult {
  return buildProbeResult(target, {
    status: "no_model",
    reasonCode: "no_model",
    error: "No model available for check",
  });
}

export type AuthProbeOptions = {
  provider?: string;
  profileIds?: string[];
  selectedProfileApi?: ModelApi;
  includeDirectKeys?: boolean;
  timeoutMs: number;
  concurrency: number;
  maxTokens?: number;
};

const ELIGIBILITY_PROBE_ERRORS = {
  expired: "token credentials are expired.",
  refresh_failed: "the OAuth refresh failed; sign in again.",
  invalid_expires: "token expires must be a positive Unix ms timestamp.",
  missing_credential: "no inline credential or SecretRef is configured.",
  unresolved_ref: "configured SecretRef could not be resolved.",
  ineligible_profile: "profile is incompatible with provider config.",
};

function mapEligibilityReasonToProbeReasonCode(
  reasonCode: AuthProfileEligibilityReasonCode,
): keyof typeof ELIGIBILITY_PROBE_ERRORS {
  switch (reasonCode) {
    case "missing_credential":
    case "expired":
    case "refresh_failed":
    case "invalid_expires":
    case "unresolved_ref":
      return reasonCode;
    default:
      return "ineligible_profile";
  }
}

function resolveProbeSecretRef(profile: ProfileEntry, cfg: OpenClawConfig) {
  const defaults = cfg.secrets?.defaults;
  if (profile.type === "api_key") {
    return resolveSecretInputRef({ value: profile.key, refValue: profile.keyRef, defaults }).ref;
  }
  if (profile.type === "token") {
    return resolveSecretInputRef({ value: profile.token, refValue: profile.tokenRef, defaults })
      .ref;
  }
  return null;
}

function createProbeConfig(cfg: OpenClawConfig, target: AuthProbeTarget): OpenClawConfig {
  if (!target.useRuntimeAuth && !target.boundValue) {
    return cfg;
  }
  const value = target.useRuntimeAuth ? undefined : target.boundValue;
  const entry = value ? resolveMergedModelProviderEntry(cfg, target.provider) : undefined;
  const next: OpenClawConfig = {
    ...cfg,
    ...(entry?.providerConfig
      ? {
          models: {
            ...cfg.models,
            providers: {
              ...cfg.models?.providers,
              [entry.providerKey]: {
                ...entry.providerConfig,
                apiKey: value,
                auth: target.mode === "oauth" || target.mode === "token" ? target.mode : "api-key",
              },
            },
          },
        }
      : {}),
    auth: {
      ...cfg.auth,
      order: {
        ...cfg.auth?.order,
        [target.provider]: [],
      },
    },
  };
  if (entry?.providerConfig) {
    copyConfigResolutionFactsExcept(cfg, next, [
      `${appendConfigPathSegment("models.providers", entry.providerKey)}.apiKey`,
    ]);
  } else {
    copyConfigResolutionFacts(cfg, next);
  }
  return next;
}

export async function buildProbeTargets(params: {
  cfg: OpenClawConfig;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  providers: string[];
  modelCandidates: string[];
  options: AuthProbeOptions;
}): Promise<{ targets: AuthProbeTarget[]; results: AuthProbeResult[] }> {
  const { cfg, agentDir, providers, modelCandidates, options, workspaceDir } = params;
  const authAliasLookupParams = { config: cfg, workspaceDir };
  const store = await ensureAuthProfileStoreAsync(agentDir, {
    externalCli: externalCliDiscoveryScoped({
      config: cfg,
      allowKeychainPrompt: false,
      providerIds: providers.map((provider) =>
        resolveProviderIdForAuth(provider, authAliasLookupParams),
      ),
      profileIds: options.profileIds,
    }),
  });
  const providerFilter = options.provider?.trim();
  const providerFilterKey = providerFilter ? normalizeProviderId(providerFilter) : null;
  const profileFilter = new Set(normalizeUniqueStringEntries(options.profileIds));
  const { selectedProfileApi } = options;
  const refResolveCache: SecretRefResolveCache = {};
  const candidates = buildProbeCandidateMap(modelCandidates);
  const requestedProviders = providerFilterKey
    ? providers.filter((provider) => normalizeProviderId(provider) === providerFilterKey)
    : providers;
  const chatStore = scopeModelCatalogAuth({
    config: cfg,
    store,
    agentId: params.agentId,
    agentDir,
    probeCandidates: candidates,
  });
  const catalog = await loadProbeModelCatalog(
    { config: cfg, agentId: params.agentId, agentDir, workspaceDir },
    requestedProviders.filter((provider) => {
      if (candidates.has(normalizeProviderId(provider))) {
        return false;
      }
      if (chatStore === store) {
        return true;
      }
      const profiles = Object.entries(store.profiles).filter(
        ([id, profile]) =>
          (!profileFilter.size || profileFilter.has(id)) &&
          resolveProviderIdForAuth(profile.provider, authAliasLookupParams) ===
            resolveProviderIdForAuth(provider, authAliasLookupParams),
      );
      const direct =
        options.includeDirectKeys === true &&
        profileFilter.size === 0 &&
        (hasConfiguredSecretInput(
          resolveMergedModelProviderEntry(cfg, provider)?.providerConfig.apiKey,
          cfg.secrets?.defaults,
        ) ||
          resolveEnvApiKey(provider, process.env, authAliasLookupParams) ||
          hasSyntheticLocalProviderAuthConfig({ cfg, provider }));
      return (
        Boolean(direct) || profiles.length === 0 || profiles.some(([id]) => chatStore.profiles[id])
      );
    }),
  );
  const targets: AuthProbeTarget[] = [];
  const results: AuthProbeResult[] = [];
  const appendTarget = (target: AuthProbeTarget) => {
    if (target.model) {
      targets.push(target);
    } else {
      results.push(buildNoModelProbeResult(target));
    }
  };

  for (const provider of requestedProviders) {
    const providerKey = normalizeProviderId(provider);
    const authProviderKey = resolveProviderIdForAuth(providerKey, authAliasLookupParams);

    const model = selectProbeModel({
      provider: providerKey,
      candidates,
      catalog,
    });
    const configuredProviderEntry = resolveMergedModelProviderEntry(cfg, providerKey);
    const configuredProvider = configuredProviderEntry?.providerConfig;
    const hasConfiguredProviderSecretRef = Boolean(
      configuredProviderEntry &&
      resolveConfigSecretRef({
        config: cfg,
        path: `${appendConfigPathSegment("models.providers", configuredProviderEntry.providerKey)}.apiKey`,
        value: configuredProvider?.apiKey,
        defaults: cfg.secrets?.defaults,
      }),
    );
    const includeDirectKeys = options.includeDirectKeys === true && profileFilter.size === 0;
    const includeConfigKey =
      includeDirectKeys &&
      hasConfiguredSecretInput(configuredProvider?.apiKey, cfg.secrets?.defaults);
    const profileIds = [
      ...new Set([
        ...listProfilesForProvider(store, authProviderKey),
        ...(authProviderKey === providerKey ? [] : listProfilesForProvider(store, providerKey)),
      ]),
    ];
    const configuredReference = resolveProviderEntryApiKeyProfileReference({
      cfg,
      provider: providerKey,
      store,
    });
    const configuredBinding =
      includeConfigKey &&
      configuredReference.kind === "profile" &&
      !profileIds.includes(configuredReference.profileId)
        ? await resolveProviderEntryApiKeyBinding({
            cfg,
            provider: providerKey,
            store,
            agentDir,
          })
        : null;
    const configuredValue =
      configuredProviderEntry &&
      includeConfigKey &&
      configuredReference.kind !== "profile" &&
      configuredReference.kind !== "profile-incompatible"
        ? configuredReference.kind === "marker"
          ? (resolveUsableCustomProviderApiKey({
              cfg,
              provider: providerKey,
              env: process.env,
            })?.apiKey ?? null)
          : await (async (): Promise<string | null> => {
              const input = configuredProvider?.apiKey;
              const configPath = `${appendConfigPathSegment("models.providers", configuredProviderEntry.providerKey)}.apiKey`;
              const ref = resolveConfigSecretRef({
                config: cfg,
                path: configPath,
                value: input,
                defaults: cfg.secrets?.defaults,
              });
              if (!ref) {
                return normalizeSecretInputString(input) ?? null;
              }
              try {
                return await resolveSecretRefString(ref, {
                  config: cfg,
                  env: process.env,
                  cache: refResolveCache,
                });
              } catch {
                return null;
              }
            })()
        : null;
    const configuredMode =
      configuredProvider?.auth === "oauth" || configuredProvider?.auth === "token"
        ? configuredProvider.auth
        : "api_key";
    const resolvedEnvironmentValue =
      includeDirectKeys && !hasConfiguredProviderSecretRef
        ? resolveEnvApiKey(authProviderKey, process.env, {
            config: cfg,
            workspaceDir,
          })
        : null;
    const environmentValue =
      resolvedEnvironmentValue?.apiKey === configuredValue ? null : resolvedEnvironmentValue;
    const configuredTargetLabel =
      configuredReference.kind === "marker" &&
      configuredValue &&
      isNonSecretApiKeyMarker(configuredValue, { includeEnvVarName: false })
        ? "provider"
        : "config";

    const explicitOrder =
      findNormalizedProviderValue(store.order, authProviderKey) ??
      findNormalizedProviderValue(store.order, providerKey) ??
      findNormalizedProviderValue(cfg?.auth?.order, authProviderKey) ??
      findNormalizedProviderValue(cfg?.auth?.order, providerKey);
    const orderResolution = resolveAuthProfileOrderWithMetadata({
      cfg,
      store,
      provider: providerKey,
      forModel: model?.model,
      readinessMode: selectedProfileApi ? "read-only" : "execution",
    });
    const allowedProfiles = orderResolution.hasExplicitOrder
      ? new Set(orderResolution.profileIds)
      : null;
    const filteredProfiles = profileFilter.size
      ? profileIds.filter((id) => profileFilter.has(id))
      : profileIds;

    for (const profileId of filteredProfiles) {
      const profile = store.profiles[profileId];
      if (!chatStore.profiles[profileId]) {
        results.push({
          provider: providerKey,
          profileId,
          label: resolveAuthProfileDisplayLabel({ cfg, store, profileId }),
          source: "profile",
          mode: profile?.type,
          status: "skipped",
        });
        continue;
      }
      const rejectedSetupModel =
        !profile?.setup?.replacement && hasRejectedSetupSignIn(store, profileId)
          ? profile?.setup?.modelRef
          : undefined;
      const profileModel = selectProbeModel({
        rejectedSetupModel,
        provider: providerKey,
        candidates,
        catalog,
        config: cfg,
        profile,
      });
      const mode = profile?.type;
      const label = resolveAuthProfileDisplayLabel({ cfg, store, profileId });
      const target: AuthProbeTarget = {
        provider: providerKey,
        model: profileModel,
        profileId,
        label,
        source: "profile",
        mode,
      };
      const isConfigBoundProfile =
        configuredReference.kind === "profile" && profileId === configuredReference.profileId;
      const excludedFromOrder = allowedProfiles && !allowedProfiles.has(profileId);
      const eligibility =
        !isConfigBoundProfile && (selectedProfileApi || excludedFromOrder)
          ? resolveAuthProfileEligibility({ cfg, store, provider: providerKey, profileId })
          : undefined;
      let issue: { reasonCode: AuthProbeReasonCode; error: string } | null;
      if (!isConfigBoundProfile && explicitOrder && !explicitOrder.includes(profileId)) {
        issue = {
          reasonCode: "excluded_by_auth_order",
          error: "Excluded by auth.order for this provider.",
        };
      } else if (eligibility && (!eligibility.eligible || excludedFromOrder)) {
        const reasonCode = mapEligibilityReasonToProbeReasonCode(eligibility.reasonCode);
        issue = {
          reasonCode,
          error: `Auth profile credentials are missing or expired.\n↳ Auth reason [${reasonCode}]: ${ELIGIBILITY_PROBE_ERRORS[reasonCode]}`,
        };
      } else {
        issue = await (async (): Promise<{
          reasonCode: "unresolved_ref";
          error: string;
        } | null> => {
          if (!profile) {
            return null;
          }
          const ref = resolveProbeSecretRef(profile, cfg);
          if (!ref) {
            return null;
          }
          if (selectedProfileApi && profile.type === "token") {
            return profile.token
              ? null
              : { reasonCode: "unresolved_ref", error: ELIGIBILITY_PROBE_ERRORS.unresolved_ref };
          }
          try {
            await resolveSecretRefString(ref, {
              config: cfg,
              env: process.env,
              cache: refResolveCache,
            });
            return null;
          } catch {
            const refLabel = `${ref.source}:${ref.provider}:${ref.id}`;
            const legacyLine = "Auth profile credentials are missing or expired.";
            return {
              reasonCode: "unresolved_ref",
              error: `${legacyLine}\n↳ Auth reason [unresolved_ref]: could not resolve SecretRef "${refLabel}".`,
            };
          }
        })();
      }
      if (issue) {
        results.push(buildProbeResult(target, { status: "unknown", ...issue }));
        continue;
      }
      if (profileModel && rejectedSetupModel) {
        target.onVerified = () =>
          recordSetupKeyCheck({
            store,
            profileId,
            agentDir,
            config: cfg,
            model: profileModel,
            rejected: false,
          });
      }
      if (selectedProfileApi && profileModel) {
        if (
          profile?.provider === providerKey &&
          (profile.type === "oauth" || profile.type === "token") &&
          !profile.setup?.replacement &&
          store.runtimePersistedProfileIds?.includes(profileId) &&
          !store.runtimeExternalProfileIds?.includes(profileId)
        ) {
          target.recovery = {
            ...prepareAuthProfileModelProbe({
              store,
              profileId,
              modelId: profileModel.model,
              agentDir,
            }),
            api: selectedProfileApi,
          };
        }
        const view = target.recovery?.authStore ?? store;
        if (isProfileInCooldown(view, profileId, undefined, profileModel.model)) {
          const reason =
            resolveProfilesUnavailableReason({
              store: view,
              profileIds: [profileId],
              forModel: profileModel.model,
            }) ?? "unknown";
          results.push(
            buildProbeResult(target, { status: PROBE_STATUS_BY_FAILOVER_REASON[reason] }),
          );
          continue;
        }
      }
      appendTarget(target);
    }

    if (filteredProfiles.length === 0 && profileFilter.size > 0) {
      continue;
    }
    if (includeConfigKey) {
      const target = {
        provider: providerKey,
        model,
        ...(configuredReference.kind === "profile" ||
        configuredReference.kind === "profile-incompatible"
          ? { profileId: configuredReference.profileId }
          : {}),
        label: "config",
        source: "models.json" as const,
        mode: configuredMode,
      };
      const unresolvedResult = (error: string): AuthProbeResult => ({
        ...target,
        model: model ? `${model.provider}/${model.model}` : undefined,
        status: model ? "unknown" : "no_model",
        reasonCode: model ? "unresolved_ref" : "no_model",
        error: model ? error : "No model available for check",
      });
      if (configuredReference.kind === "profile-incompatible") {
        results.push({
          ...target,
          model: model ? `${model.provider}/${model.model}` : undefined,
          status: "unknown",
          reasonCode: "ineligible_profile",
          error: "Configured API key references an incompatible auth profile.",
        });
      } else if (configuredReference.kind === "profile") {
        if (!profileIds.includes(configuredReference.profileId)) {
          if (configuredBinding?.kind === "profile-resolved" && model) {
            targets.push({
              ...target,
              profileId: configuredBinding.auth.profileId,
              mode: configuredBinding.auth.mode,
              boundValue: configuredBinding.auth.apiKey,
            });
          } else {
            results.push(unresolvedResult("Configured auth profile could not be resolved."));
          }
        }
      } else if (!configuredValue) {
        results.push(unresolvedResult("Configured API key could not be resolved."));
      } else {
        appendTarget({
          ...target,
          label: configuredTargetLabel,
          boundValue: configuredValue,
          ...(configuredReference.kind === "marker" ? { useRuntimeAuth: true } : {}),
        });
      }
    }
    if (environmentValue) {
      const mode =
        configuredProvider?.auth === "oauth" || configuredProvider?.auth === "token"
          ? configuredProvider.auth
          : environmentValue.source.includes("OAUTH_TOKEN")
            ? "oauth"
            : "api_key";
      appendTarget({
        provider: providerKey,
        model,
        label: environmentValue.source,
        source: "env",
        mode,
        boundValue: environmentValue.apiKey,
      });
    }
    if (filteredProfiles.length > 0 || includeConfigKey || environmentValue) {
      continue;
    }
    const hasUsableModelsJsonKey = hasUsableCustomProviderApiKey(cfg, providerKey);
    const hasSyntheticLocalAuth = hasSyntheticLocalProviderAuthConfig({
      cfg,
      provider: providerKey,
    });
    if (orderResolution.hasExplicitOrder && !hasUsableModelsJsonKey && !hasSyntheticLocalAuth) {
      continue;
    }

    const envKey =
      orderResolution.hasExplicitOrder || hasConfiguredProviderSecretRef
        ? null
        : resolveEnvApiKey(authProviderKey, process.env, {
            config: cfg,
            workspaceDir,
          });
    if (!envKey && !hasUsableModelsJsonKey && !hasSyntheticLocalAuth) {
      continue;
    }

    const source = envKey ? "env" : "models.json";
    const mode = envKey?.source.includes("OAUTH_TOKEN") ? "oauth" : "api_key";

    appendTarget({
      provider: providerKey,
      model,
      label: source,
      source,
      mode,
      ...(hasSyntheticLocalAuth && !envKey && !hasUsableModelsJsonKey
        ? { useRuntimeAuth: true }
        : {}),
    });
  }

  return { targets, results };
}

type MemoryEmbeddingSelection = ReturnType<typeof resolveMemorySearchEmbeddingSelection>;

function isMemoryEmbeddingModel(
  cfg: OpenClawConfig,
  selection: MemoryEmbeddingSelection,
  model: { provider: string; model: string },
): boolean {
  const configured = selection.model?.trim();
  if (
    !configured ||
    normalizeProviderId(selection.provider) !== model.provider ||
    !resolveMergedModelProviderEntry(cfg, model.provider)
  ) {
    return false;
  }
  const slash = configured.indexOf("/");
  return (
    configured === model.model ||
    (slash > 0 &&
      normalizeProviderId(configured.slice(0, slash)) === model.provider &&
      configured.slice(slash + 1) === model.model)
  );
}

async function resolveEmbeddingProbeConfig(params: {
  cfg: OpenClawConfig;
  agentDir: string;
  target: AuthProbeTarget;
}): Promise<OpenClawConfig | undefined> {
  const { cfg, target } = params;
  if (!target.profileId || target.boundValue || target.useRuntimeAuth) {
    return createProbeConfig(cfg, target);
  }
  const entry = resolveMergedModelProviderEntry(cfg, target.provider);
  if (!entry) {
    return undefined;
  }
  const store = await ensureAuthProfileStoreAsync(params.agentDir, {
    externalCli: externalCliDiscoveryScoped({
      config: cfg,
      allowKeychainPrompt: false,
      providerIds: [target.provider],
      profileIds: [target.profileId],
    }),
  });
  const binding = await resolveProviderEntryApiKeyBinding({
    cfg: {
      ...cfg,
      models: {
        ...cfg.models,
        providers: {
          ...cfg.models?.providers,
          [entry.providerKey]: { ...entry.providerConfig, apiKey: target.profileId },
        },
      },
    },
    provider: target.provider,
    store,
    agentDir: params.agentDir,
  });
  if (binding.kind !== "profile-resolved" || !binding.auth.apiKey) {
    return undefined;
  }
  return createProbeConfig(cfg, {
    ...target,
    mode: binding.auth.mode,
    boundValue: binding.auth.apiKey,
  });
}

async function runEmbeddingCheck(params: {
  config: OpenClawConfig;
  agentDir: string;
  model: { provider: string; model: string };
  selection: MemoryEmbeddingSelection;
  timeoutMs: number;
  abortSignal?: AbortSignal;
  onRequestComplete: (durationMs: number) => void;
}): Promise<number[][]> {
  const timeout = new AbortController();
  const signal = params.abortSignal
    ? AbortSignal.any([params.abortSignal, timeout.signal])
    : timeout.signal;
  const cancelDeadline = scheduleAbsoluteDeadline(
    performance.now() + params.timeoutMs,
    () => timeout.abort(new DOMException("The embeddings check timed out.", "TimeoutError")),
    () => performance.now(),
  );
  try {
    const { createEmbeddingProvider } =
      await import("../../plugin-sdk/memory-core-bundled-runtime.js");
    const created = await createEmbeddingProvider({
      config: params.config,
      agentDir: params.agentDir,
      provider: params.model.provider,
      model: params.model.model,
      fallback: "none",
      inputType: params.selection.inputType,
      queryInputType: params.selection.queryInputType,
      documentInputType: params.selection.documentInputType,
      outputDimensionality: params.selection.outputDimensionality,
    });
    if (!created.provider) {
      throw new Error(created.providerUnavailableReason ?? "No embedding provider available.");
    }
    try {
      signal.throwIfAborted();
      const startedAt = performance.now();
      const embeddings = await created.provider.embedBatch([CONNECTION_CHECK_PROMPT], {
        inputType: "query",
        signal,
      });
      params.onRequestComplete(performance.now() - startedAt);
      return embeddings;
    } finally {
      await Promise.resolve(created.provider.close?.()).catch(() => {});
    }
  } finally {
    cancelDeadline();
  }
}

type AuthProbeStateOwnership = {
  mode: "exclusive";
};

export async function withAuthProbeStateOwnership<T>(
  ownership: AuthProbeStateOwnership | undefined,
  run: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!ownership) {
    return await run();
  }
  const { runWithLocalStateOwner } = await import("../../cli/local-state-owner.js");
  return await runWithLocalStateOwner({
    method: "models status --probe",
    params: {},
    target: "model credentials",
    onForeignOwner: "refuse",
    onlineAlternative: "Omit --probe to read status without live checks.",
    runLocal: async ({ signal }) => {
      const work = await createAuthProbeWork(signal);
      try {
        return await work.run(() => run(signal));
      } finally {
        await work.settle(async () => {});
        await work.settled;
      }
    },
  });
}

export async function runAuthProbes(
  params: Parameters<typeof buildProbeTargets>[0] & {
    onProgress?: (update: { completed: number; total: number; label?: string }) => void;
    onSetupKeyRecovered?: () => void;
    stateOwnership?: AuthProbeStateOwnership;
  },
) {
  return await withAuthProbeStateOwnership(params.stateOwnership, async (abortSignal) => {
    const startedAt = Date.now();
    const startedAtMonotonic = monotonicNow();
    const plan = await buildProbeTargets(params);

    const totalTargets = plan.targets.length;
    params.onProgress?.({ completed: 0, total: totalTargets });

    let results: AuthProbeResult[] = [];
    if (totalTargets) {
      const cfg = params.cfg;
      const suppliedAgentId = params.agentId;
      const suppliedAgentDir = params.agentDir;
      const suppliedWorkspaceDir = params.workspaceDir;
      const options = params.options;
      const onProgress = params.onProgress;
      const targets = plan.targets;
      const { timeoutMs, maxTokens } = options;
      const concurrency = Math.max(1, Math.min(targets.length || 1, options.concurrency));

      const agentId = suppliedAgentId ?? resolveDefaultAgentId(cfg);
      const agentDir = suppliedAgentDir ?? resolveAgentDir(cfg, agentId);
      const workspaceDir = suppliedWorkspaceDir ?? resolveAgentWorkspaceDir(cfg, agentId);

      if (params.stateOwnership) {
        await prepareLocalCapabilityAccountSecrets({ cfg, agentId });
      }

      const memoryEmbedding = resolveMemorySearchEmbeddingSelection(cfg, agentId);

      await fs.mkdir(workspaceDir, { recursive: true });

      let completed = 0;
      results = await pMap(
        targets,
        async (target) => {
          onProgress?.({
            completed,
            total: targets.length,
            label: `Checking ${target.provider}${target.profileId ? ` (${target.label})` : ""}`,
          });
          const result = await (async (): Promise<AuthProbeResult> => {
            const probeAbortSignal = abortSignal;
            const probeConfig = createProbeConfig(cfg, target);
            if (!target.model) {
              return buildNoModelProbeResult(target);
            }
            const model = target.model;

            let isolatedAgentDir: string | null = null;
            let isolatedAuthEnv: NodeJS.ProcessEnv | undefined;
            let isolatedProfileId: string | undefined;
            let latencyMs: number | undefined;

            const work = await createAuthProbeWork(probeAbortSignal);
            const buildResult = (
              status: AuthProbeResult["status"],
              error?: string,
              reasonCode?: AuthProbeReasonCode,
            ): AuthProbeResult =>
              buildProbeResult(target, {
                status,
                ...(error ? { error } : {}),
                ...(reasonCode ? { reasonCode } : {}),
                ...(latencyMs !== undefined ? { latencyMs } : {}),
              });
            try {
              if (target.boundValue || target.useRuntimeAuth) {
                const createdDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-auth-probe-"));
                try {
                  isolatedAgentDir = await fs.realpath(createdDir);
                } catch (err) {
                  await fs.rm(createdDir, { recursive: true, force: true }).catch(() => {});
                  throw err;
                }
                isolatedAuthEnv = cloneEnvWithPlatformSemantics(
                  getScopedAuthProfileEnv() ?? process.env,
                );
              }
              if (target.boundValue && !target.useRuntimeAuth && isolatedAgentDir) {
                isolatedProfileId = `${target.provider}:probe-${crypto.randomUUID()}`;
                const value = target.boundValue;
                const profile: ProfileEntry =
                  target.mode === "oauth"
                    ? {
                        type: "oauth",
                        provider: target.provider,
                        access: value,
                        refresh: "not-a-real",
                        expires: Date.now() + 60 * 60 * 1000,
                      }
                    : target.mode === "token"
                      ? { type: "token", provider: target.provider, token: value }
                      : { type: "api_key", provider: target.provider, key: value };
                const updated = await upsertAuthProfileWithLock({
                  profileId: isolatedProfileId,
                  credential: profile,
                  agentDir: isolatedAgentDir,
                });
                if (!updated) {
                  throw new Error("Could not prepare isolated auth check profile");
                }
              }
              if (isMemoryEmbeddingModel(cfg, memoryEmbedding, model)) {
                const embeddingAgentDir = isolatedAgentDir ?? agentDir;
                const embeddingConfig = await resolveEmbeddingProbeConfig({
                  cfg,
                  agentDir: embeddingAgentDir,
                  target,
                });
                if (!embeddingConfig) {
                  return buildProbeResult(target, {
                    status: "unknown",
                    reasonCode: "ineligible_profile",
                    error: "This saved credential could not be used for an embeddings check.",
                  });
                }
                const embedding = await work.run(() =>
                  runEmbeddingCheck({
                    config: embeddingConfig,
                    agentDir: embeddingAgentDir,
                    model,
                    selection: memoryEmbedding,
                    timeoutMs,
                    abortSignal: probeAbortSignal,
                    onRequestComplete: (durationMs) => {
                      latencyMs = Math.round(durationMs);
                    },
                  }),
                );
                if (!embedding[0]?.length) {
                  return buildResult(
                    "format",
                    "The provider returned no embedding. Check that the Memory Search model is an embedding model, then retry.",
                  );
                }
              } else {
                const { runIsolatedCompletion } =
                  await import("../../agents/isolated-completion.js");
                const completionResult = await work.run(() =>
                  runIsolatedCompletion({
                    config: probeConfig,
                    agentId,
                    agentDir: isolatedAgentDir ?? agentDir,
                    workspaceDir,
                    provider: model.provider,
                    model: model.model,
                    authProfileId: isolatedProfileId ?? target.profileId,
                    accountProbe: target.recovery,
                    ...(isolatedAgentDir
                      ? { preparedModelRuntimeMode: "isolated-read-only" as const }
                      : {}),
                    agentHarnessRuntimeOverride: "openclaw",
                    systemPrompt: "",
                    prompt: CONNECTION_CHECK_PROMPT,
                    timeoutMs,
                    abortSignal: probeAbortSignal,
                    thinkLevel: "off",
                    ...(maxTokens !== undefined ? { streamParams: { maxTokens } } : {}),
                    outputTextPolicy: "strict-visible",
                    onRequestComplete: (durationMs) => {
                      latencyMs = Math.round(durationMs);
                    },
                  }),
                );
                if (!completionResult.text.trim()) {
                  return buildResult("format", "The provider returned no visible text.");
                }
              }
              if (target.onVerified) {
                if (!(await target.onVerified())) {
                  return buildResult("unknown");
                }
                params.onSetupKeyRecovered?.();
              }
              return buildResult("ok");
            } catch (err) {
              const described = describeFailoverError(err);
              let reasonCode: AuthProbeReasonCode | undefined;
              if (
                described.reason === "rate_limit" &&
                err instanceof IsolatedCompletionError &&
                err.cause
              ) {
                await target.recovery?.recordSharedLimit(err.cause);
                if (err.cause.errorType === "usage_limit_reached") {
                  reasonCode = err.cause.errorType;
                }
              }
              return buildResult(
                described.reason
                  ? (PROBE_STATUS_BY_FAILOVER_REASON[described.reason] ?? "unknown")
                  : "unknown",
                redactAuthProbeError(described.message),
                reasonCode,
              );
            } finally {
              await work.settle(async () => {
                if (isolatedAgentDir) {
                  await disposeAuthProbeDirectory(isolatedAgentDir, isolatedAuthEnv);
                }
              });
            }
          })();
          completed += 1;
          onProgress?.({ completed, total: targets.length });
          return result;
        },
        {
          concurrency,
          stopOnError: true,
          ...(abortSignal ? { signal: abortSignal } : {}),
        },
      );
    }

    return {
      startedAt,
      finishedAt: Date.now(),
      durationMs: Math.round(monotonicNow() - startedAtMonotonic),
      totalTargets,
      options: params.options,
      results: [...plan.results, ...results],
    };
  });
}

export function sortProbeResults(results: AuthProbeResult[]): AuthProbeResult[] {
  return results.toSorted((a, b) => {
    const provider = a.provider.localeCompare(b.provider);
    if (provider !== 0) {
      return provider;
    }
    const aLabel = a.label || a.profileId || "";
    const bLabel = b.label || b.profileId || "";
    return aLabel.localeCompare(bLabel);
  });
}

export function describeProbeSummary(summary: Awaited<ReturnType<typeof runAuthProbes>>): string {
  if (summary.totalTargets === 0) {
    return "No check targets.";
  }
  return `Checked ${summary.totalTargets} target${summary.totalTargets === 1 ? "" : "s"} in ${formatMs(summary.durationMs)}`;
}
