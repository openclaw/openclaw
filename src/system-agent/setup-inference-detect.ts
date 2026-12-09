import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import { areRuntimeModelRefsEquivalent } from "../agents/model-runtime-aliases.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import {
  resolveConfiguredPrimaryModelForAgent,
  resolveConfiguredSetupModelForAgent,
} from "../agents/utility-model.js";
import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import {
  isProviderAuthChoicePlatformSupported,
  resolveManifestProviderAuthChoices,
} from "../plugins/provider-auth-choices.js";
import { resolveProviderInstallCatalogEntries } from "../plugins/provider-install-catalog.js";
import { listRecommendedToolInstalls } from "../plugins/recommended-tool-installs.js";
import { getProviderEnvVarsCore } from "../secrets/provider-env-vars.js";
import {
  findSetupCredentialChoice,
  listSetupInferenceAuthOptions,
  listSetupInferenceEnableOptions,
  listSetupInferenceInstallOptions,
  listSetupInferenceManualProviders,
  listSetupInferencePrepareOptions,
  supportsSetupTextInference,
} from "./setup-inference-auth-options.js";
import {
  type SetupInferenceCandidate,
  type SetupInferenceDetection,
  type SetupInferenceUnavailableCandidate,
  invalidSetupConfigError,
  setupInferenceLog,
  resolveCandidatePresentation,
  resolveSetupInferenceWorkspace,
  toProviderAutoSetupKind,
  toSavedAuthSetupKind,
} from "./setup-inference-core.js";
import { rankSetupInferenceCandidates } from "./setup-inference-ranking.js";
import {
  listSetupNativeSessionCatalogs,
  requiresSetupNativeSessionCatalogConsent,
} from "./setup-native-session-catalogs.js";

function recommendSetupInferenceCandidate(
  candidates: SetupInferenceCandidate[],
): SetupInferenceCandidate[] {
  const recommended = rankSetupInferenceCandidates(candidates)[0];
  return candidates.map((candidate) => ({ ...candidate, recommended: candidate === recommended }));
}

function resolveConfiguredCandidateKind(
  config: Parameters<typeof resolveModelRuntimePolicy>[0]["config"],
  modelRef: string | undefined,
  agentId?: string,
): SetupInferenceCandidate["kind"] | undefined {
  if (!modelRef) {
    return undefined;
  }
  const ref = parseProviderModelRef(modelRef);
  if (!ref) {
    return undefined;
  }
  const runtime = normalizeOptionalAgentRuntimeId(
    resolveModelRuntimePolicy({
      config,
      provider: ref.provider,
      modelId: ref.model,
      agentId: resolveAmbientOwnerAgentId(config ?? {}, agentId),
    }).policy?.id,
  );
  if (runtime === "codex") {
    return "codex-cli";
  }
  if (runtime === "claude-cli") {
    return "claude-cli";
  }
  return undefined;
}

async function prepareSetupInferenceOptions(agentId?: string) {
  const { readConfigFileSnapshotWithPluginMetadata } = await import("../config/config.js");
  const { snapshot, pluginMetadataSnapshot } = await readConfigFileSnapshotWithPluginMetadata();
  if (snapshot.exists && !snapshot.valid) {
    throw new Error(invalidSetupConfigError(snapshot));
  }
  const cfg = snapshot.runtimeConfig ?? snapshot.config;
  const targetAgentId = resolveAmbientOwnerAgentId(cfg, agentId);
  const workspace = resolveSetupInferenceWorkspace(snapshot);
  const allAuthChoices = resolveManifestProviderAuthChoices({
    config: cfg,
    workspaceDir: workspace,
    metadataSnapshot: pluginMetadataSnapshot,
    includeUntrustedWorkspacePlugins: false,
    includeWorkspacePlugins: false,
    includeUnsupportedPlatforms: true,
  });
  const supportedAuthChoices = allAuthChoices.filter((choice) =>
    isProviderAuthChoicePlatformSupported(choice.platforms),
  );
  const detectionRequiredProviders = new Set(
    allAuthChoices
      .filter((choice) => choice.assistantVisibility === "detected-only")
      .map((choice) => normalizeProviderId(choice.providerId)),
  );
  for (const choice of supportedAuthChoices) {
    if (choice.assistantVisibility !== "detected-only") {
      detectionRequiredProviders.delete(normalizeProviderId(choice.providerId));
    }
  }
  const authChoices = supportedAuthChoices.filter(
    (choice) => enablePluginInConfig(cfg, choice.pluginId).enabled,
  );
  const disabledAuthChoices = supportedAuthChoices.filter(
    (choice) => !authChoices.includes(choice),
  );
  const setupComplete = Boolean(
    resolveConfiguredPrimaryModelForAgent({ cfg, agentId: targetAgentId }),
  );
  const setupSelection = resolveConfiguredSetupModelForAgent({ cfg, agentId: targetAgentId });
  const utilitySetting = readUtilityModelSetting(cfg, targetAgentId);
  let utilityModel: string | undefined;
  if (utilitySetting.kind === "explicit") {
    const { resolveSimpleCompletionSelectionForAgent } =
      await import("../agents/simple-completion-selection.js");
    const selection = resolveSimpleCompletionSelectionForAgent({
      cfg,
      agentId: targetAgentId,
      modelRef: utilitySetting.modelRef,
      manifestPlugins: pluginMetadataSnapshot,
    });
    // Bind candidates and repair actions to execution identity; keep the authored
    // alias and auth-profile suffix unchanged in the source configuration.
    if (selection) {
      utilityModel = `${selection.provider}/${selection.modelId}`;
    }
  }
  const installOptions = listSetupInferenceInstallOptions(
    resolveProviderInstallCatalogEntries({
      config: cfg,
      workspaceDir: workspace,
      includeUntrustedWorkspacePlugins: false,
    }),
    authChoices,
  );
  const authOptions = [
    ...listSetupInferenceAuthOptions(authChoices),
    ...listSetupInferenceEnableOptions(disabledAuthChoices),
    ...installOptions,
    {
      id: "custom-api-key",
      brandId: "custom",
      label: "Custom OpenAI/Anthropic-compatible endpoint",
      hint: "Connect a compatible endpoint running from this Gateway host.",
      kind: "custom" as const,
      featured: false,
    },
  ].filter(
    (option, index, options) => options.findIndex((entry) => entry.id === option.id) === index,
  );
  const nativeSessionCatalogs = listSetupNativeSessionCatalogs({
    config: cfg,
    workspaceDir: workspace,
    metadataSnapshot: pluginMetadataSnapshot,
  });
  const manual = {
    ...(utilityModel ? { utilityModel } : {}),
    ...(utilityModel && setupSelection?.modelTarget === "utility"
      ? { setupModel: utilityModel }
      : {}),
    manualProviders: listSetupInferenceManualProviders(authChoices).map((provider) =>
      Object.assign(provider, {
        secretNames: [
          ...(getProviderEnvVarsCore(provider.brandId ?? provider.id, {
            config: cfg,
            workspaceDir: workspace,
            metadataSnapshot: pluginMetadataSnapshot,
            includeUntrustedWorkspacePlugins: false,
          }) ?? []),
        ],
      }),
    ),
    authOptions,
    prepareOptions: listSetupInferencePrepareOptions(authChoices),
    nativeSessionCatalogs,
    nativeSessionCatalogPreferenceRequired: requiresSetupNativeSessionCatalogConsent({
      configExists: snapshot.exists,
      config: snapshot.sourceConfig ?? snapshot.config,
      catalogs: nativeSessionCatalogs,
    }),
    workspace,
    // Declining discovery must not turn an already configured install into fresh setup.
    setupComplete,
  };
  return {
    cfg,
    targetAgentId,
    authChoices,
    detectionRequiredProviders,
    manual,
    pluginMetadataSnapshot,
  };
}

/**
 * Known setup choices from config and manifests, never machine or credential probes.
 * Clients show these while discovery runs; install suggestions need a scan, so none are offered.
 */
export async function listManualSetupInferenceDetection(
  agentId?: string,
): Promise<SetupInferenceDetection> {
  const { cfg, targetAgentId, manual } = await prepareSetupInferenceOptions(agentId);
  const { resolveConfiguredModelCandidate } = await import("../commands/onboard-inference.js");
  const configuredModel = resolveConfiguredModelCandidate({
    config: cfg,
    agentId: targetAgentId,
  })?.modelRef;
  return {
    ...manual,
    candidates: [],
    unavailableCandidates: [],
    recommendedInstalls: [],
    ...(configuredModel ? { configuredModel } : {}),
  };
}

async function listSavedSetupInferenceCandidates(
  params: Pick<
    Awaited<ReturnType<typeof prepareSetupInferenceOptions>>,
    "cfg" | "targetAgentId" | "authChoices"
  > & { workspace: string; signal?: AbortSignal; persistedSetupOnly?: boolean },
): Promise<SetupInferenceCandidate[]> {
  const { cfg, targetAgentId: agentId, authChoices: choices, workspace, signal } = params;
  const providerParams = { cfg, agentId, choices, workspace, signal };
  const loadMethod = params.persistedSetupOnly
    ? undefined
    : (await import("./setup-provider-method.js")).withSetupProviderAuthMethod;
  const agentDir = resolveAgentDir(cfg, agentId);
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
  const candidates: SetupInferenceCandidate[] = [];
  for (const [profileId, credential] of Object.entries(store.profiles)) {
    signal?.throwIfAborted();
    const saved = credential.setup;
    const choice = findSetupCredentialChoice(choices, credential);
    let modelRef = saved?.modelRef;
    if (!modelRef && choice && loadMethod) {
      const loaded = await loadMethod({ ...providerParams, choice }, ({ method }) => ({
        modelRef: method.starterModel,
      }));
      signal?.throwIfAborted();
      if (!("error" in loaded)) {
        modelRef = loaded.modelRef;
      }
    }
    if (!modelRef) {
      continue;
    }
    candidates.push({
      kind: toSavedAuthSetupKind(profileId),
      ...(choice?.modelTarget ? { modelTarget: choice.modelTarget } : {}),
      modelRef,
      brandId: choice?.providerId ?? credential.provider,
      label: `Saved ${choice?.choiceLabel ?? credential.provider} sign-in`,
      detail: credential.setup?.replacement
        ? "Saved but inactive. Test this sign-in again, then choose whether to activate it."
        : "Verify this saved sign-in to use it. No new sign-in is needed.",
      recommended: false,
      credentials: true,
      ...(choice?.icon ? { icon: choice.icon } : {}),
      ...(choice?.website ? { website: choice.website } : {}),
    });
  }
  return candidates;
}

/** Refresh saved sign-ins for a retry without re-running service or CLI discovery. */
export async function listSavedSetupInferenceRetryCandidates(
  agentId?: string,
): Promise<SetupInferenceCandidate[]> {
  const prepared = await prepareSetupInferenceOptions(agentId);
  const saved = await listSavedSetupInferenceCandidates({
    ...prepared,
    workspace: prepared.manual.workspace,
    persistedSetupOnly: true,
  });
  return saved.filter((candidate) => {
    const ref = parseProviderModelRef(candidate.modelRef);
    return (
      ref !== null && !prepared.detectionRequiredProviders.has(normalizeProviderId(ref.provider))
    );
  });
}

export async function detectSetupInference(agentId?: string): Promise<SetupInferenceDetection> {
  const prepared = await prepareSetupInferenceOptions(agentId);
  let partial: SetupInferenceDetection = {
    ...prepared.manual,
    candidates: [],
    unavailableCandidates: [],
    recommendedInstalls: listRecommendedToolInstalls(),
  };
  const controller = new AbortController();
  // Preserve the shipped 30s discovery allowance.
  // This bounds asynchronous discovery; synchronous plugin loading shares the event loop.
  const timeoutMs = 30_000;
  return await raceWithTimeout(
    () =>
      (async (): Promise<SetupInferenceDetection> => {
        const {
          cfg,
          targetAgentId,
          authChoices,
          detectionRequiredProviders,
          manual,
          pluginMetadataSnapshot,
        } = prepared;
        const signal = controller.signal;
        const { workspace } = manual;
        const requiresDetection = (candidate: Pick<SetupInferenceCandidate, "modelRef">) => {
          const ref = parseProviderModelRef(candidate.modelRef);
          return ref !== null && detectionRequiredProviders.has(normalizeProviderId(ref.provider));
        };
        const idleProviders: SetupInferenceUnavailableCandidate[] = [];
        // Provider services, saved sign-ins, and CLI version probes are independent.
        // Overlap them so cold detection waits for the slowest probe instead of their sum.
        const appGuided = (async (): Promise<SetupInferenceCandidate[]> => {
          const metadataSnapshot = pluginMetadataSnapshot;
          const discoveryChoices = authChoices.filter(
            (choice) =>
              choice.appGuidedDiscovery === true &&
              supportsSetupTextInference(choice.onboardingScopes),
          );
          if (discoveryChoices.length === 0) {
            return [];
          }
          const { probeSetupProviderChoices } =
            await import("../plugins/provider-setup-availability.js");
          const discovered = await probeSetupProviderChoices(
            {
              config: cfg,
              workspaceDir: workspace,
              choices: discoveryChoices,
              metadataSnapshot,
              signal,
            },
            async (choice, provider, context): Promise<SetupInferenceCandidate | null> => {
              const method = provider?.auth.find((candidate) => candidate.id === choice.methodId);
              if (!method?.appGuidedSetup) {
                return null;
              }
              try {
                const candidate = await method.appGuidedSetup.detect({ ...context, signal });
                signal.throwIfAborted();
                if (!candidate) {
                  // A running service with no eligible model is not "no AI access".
                  if (await method.appGuidedSetup.detectAvailability?.({ ...context, signal })) {
                    idleProviders.push({
                      id: choice.choiceId,
                      brandId: choice.providerId,
                      label: choice.choiceLabel,
                      detail: "server is running",
                      reason: `No eligible model is loaded. Load one and run setup again, or choose ${choice.choiceLabel} from the provider list.`,
                    });
                  }
                  return null;
                }
                const ref = parseProviderModelRef(candidate.modelRef);
                if (
                  !ref ||
                  normalizeProviderId(ref.provider) !== normalizeProviderId(choice.providerId)
                ) {
                  setupInferenceLog.warn(
                    `Ignoring invalid app-guided model ${candidate.modelRef} from ${choice.choiceId}.`,
                  );
                  return null;
                }
                return Object.assign(
                  {
                    kind: toProviderAutoSetupKind(choice.choiceId),
                    brandId: choice.providerId,
                    label: choice.choiceLabel,
                    detail: candidate.detail?.trim() || "available locally",
                    modelRef: candidate.modelRef,
                    ...(choice.modelTarget ? { modelTarget: choice.modelTarget } : {}),
                    recommended: false as const,
                    credentials: true,
                  },
                  choice.icon ? { icon: choice.icon } : {},
                  choice.website ? { website: choice.website } : {},
                );
              } catch (error) {
                setupInferenceLog.debug(
                  `App-guided discovery failed for ${choice.choiceId}: ${formatErrorMessage(error)}`,
                );
                return null;
              }
            },
          );
          return discovered.filter((candidate) => candidate !== null);
        })();
        const initialDetection: SetupInferenceDetection = {
          ...manual,
          candidates: [],
          unavailableCandidates: [],
          recommendedInstalls: listRecommendedToolInstalls(),
        };
        const local = Promise.all([
          listSavedSetupInferenceCandidates({
            cfg,
            targetAgentId,
            authChoices,
            workspace,
            signal,
          }).then((saved) => {
            signal.throwIfAborted();
            partial = {
              ...initialDetection,
              candidates: recommendSetupInferenceCandidate(
                saved.filter((candidate) => !requiresDetection(candidate)),
              ),
            };
            return saved;
          }),
          (async () => {
            const { detectInferenceBackends } = await import("../commands/onboard-inference.js");
            return await detectInferenceBackends({ config: cfg, agentId: targetAgentId });
          })(),
        ]);
        // Wait for local probes, but fail as soon as provider discovery fails.
        const [savedCandidates, detected] = await Promise.race([
          local,
          appGuided.then(() => local),
        ]);
        signal.throwIfAborted();
        const configuredModel = detected.find(
          (candidate) => candidate.kind === "existing-model",
        )?.modelRef;
        const configuredCandidateKind = resolveConfiguredCandidateKind(
          cfg,
          configuredModel,
          targetAgentId,
        );
        const raw = detected.filter(
          (candidate) =>
            candidate.kind !== "gemini-cli" &&
            !(
              candidate.kind === configuredCandidateKind &&
              configuredModel &&
              areRuntimeModelRefsEquivalent(candidate.modelRef, configuredModel, { config: cfg })
            ),
        );
        const candidates: SetupInferenceCandidate[] = raw.map((candidate) =>
          Object.assign(
            candidate,
            { recommended: false as const },
            resolveCandidatePresentation(candidate, authChoices),
          ),
        );
        candidates.push(...savedCandidates);
        if (!configuredModel && manual.setupModel) {
          candidates.push({
            kind: "existing-model",
            modelTarget: "utility",
            modelRef: manual.setupModel,
            label: "Configured setup utility",
            detail: `${manual.setupModel} — regular agent model still needed`,
            recommended: false,
            credentials: true,
          });
        }
        const pendingCandidates = candidates.filter(requiresDetection);
        const offeredCandidates = candidates.filter((candidate) => !requiresDetection(candidate));
        partial = {
          ...initialDetection,
          candidates: recommendSetupInferenceCandidate(offeredCandidates),
          ...(configuredModel ? { configuredModel } : {}),
          setupComplete: Boolean(configuredModel),
        };
        const available = await appGuided;
        offeredCandidates.push(
          ...pendingCandidates.filter((candidate) =>
            available.some((discoveredCandidate) =>
              areRuntimeModelRefsEquivalent(candidate.modelRef, discoveredCandidate.modelRef, {
                config: cfg,
              }),
            ),
          ),
          ...available,
        );
        return {
          ...initialDetection,
          candidates: recommendSetupInferenceCandidate(offeredCandidates),
          unavailableCandidates: idleProviders,
          recommendedInstalls: initialDetection.recommendedInstalls.filter(
            (install) =>
              !idleProviders.some(({ brandId }) => brandId === (install.brandId ?? install.id)),
          ),
          ...(configuredModel ? { configuredModel } : {}),
          setupComplete: Boolean(configuredModel),
        };
      })().catch((error: unknown) => {
        // Probes run concurrently; one failure ends the detection, so stop its siblings.
        controller.abort(error);
        throw toErrorObject(error, "Setup inference discovery failed");
      }),
    timeoutMs,
    () => {
      controller.abort(new Error("Setup inference discovery timed out"));
      setupInferenceLog.warn(
        `Setup inference detection timed out after ${timeoutMs}ms; returning partial detection.`,
      );
      return partial;
    },
  );
}
