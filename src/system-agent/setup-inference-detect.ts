import { parseProviderModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { raceWithTimeout } from "../../packages/retry/src/index.js";
import { normalizeOptionalAgentRuntimeId } from "../agents/agent-runtime-id.js";
import { resolveAmbientOwnerAgentId } from "../agents/agent-scope-config.js";
import { resolveAgentDir } from "../agents/agent-scope.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "../agents/auth-profiles/store-runtime.js";
import { hasRejectedSetupSignIn } from "../agents/auth-profiles/usage-state.js";
import { areRuntimeModelRefsEquivalent } from "../agents/model-runtime-aliases.js";
import { resolveModelRuntimePolicy } from "../agents/model-runtime-policy.js";
import { readUtilityModelSetting } from "../agents/utility-model-setting.js";
import {
  resolveConfiguredPrimaryModelForAgent,
  resolveConfiguredSetupModelForAgent,
} from "../agents/utility-model.js";
import type { InferenceBackendCandidate } from "../commands/onboard-inference-ambient.js";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { formatErrorMessage, toErrorObject } from "../infra/errors.js";
import { enablePluginInConfig } from "../plugins/enable.js";
import {
  isProviderAuthChoicePlatformSupported,
  resolveManifestProviderAuthChoices,
} from "../plugins/provider-auth-choices.js";
import { resolveProviderInstallCatalogEntries } from "../plugins/provider-install-catalog.js";
import { listRecommendedToolInstalls } from "../plugins/recommended-tool-installs.js";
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
    manualProviders: listSetupInferenceManualProviders(authChoices),
    authOptions,
    prepareOptions: listSetupInferencePrepareOptions(authChoices),
    nativeSessionCatalogs,
    nativeSessionCatalogPreferenceRequired: requiresSetupNativeSessionCatalogConsent({
      configExists: snapshot.exists,
      config: snapshot.sourceConfig ?? snapshot.config,
      catalogs: nativeSessionCatalogs,
    }),
    workspace,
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
    const rejected = hasRejectedSetupSignIn(store, profileId);
    candidates.push({
      kind: toSavedAuthSetupKind(profileId),
      ...(choice?.modelTarget ? { modelTarget: choice.modelTarget } : {}),
      modelRef,
      brandId: choice?.providerId ?? credential.provider,
      label: `Saved ${choice?.choiceLabel ?? credential.provider} sign-in`,
      detail: saved?.replacement
        ? "Saved but inactive. Test this sign-in again, then choose whether to activate it."
        : rejected
          ? "Verify this saved sign-in to use it."
          : "Verify this saved sign-in to use it. No new sign-in is needed.",
      recommended: false,
      credentials: !rejected,
      ...(choice?.onboardingFree ? { free: true as const } : {}),
      ...(choice?.icon ? { icon: choice.icon } : {}),
      ...(choice?.website ? { website: choice.website } : {}),
    });
  }
  return candidates;
}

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
  return (await scanSetupInference(agentId)).detection;
}

export async function scanSetupInference(agentId?: string): Promise<{
  detection: SetupInferenceDetection;
  automaticLimit?: number;
}> {
  const {
    cfg,
    targetAgentId,
    authChoices,
    detectionRequiredProviders,
    manual,
    pluginMetadataSnapshot,
  } = await prepareSetupInferenceOptions(agentId);
  const { workspace } = manual;
  const discoveryChoices = authChoices.filter(
    (choice) =>
      choice.appGuidedDiscovery === true && supportsSetupTextInference(choice.onboardingScopes),
  );
  const controller = new AbortController();
  const { signal } = controller;
  const ready = new Map<(typeof discoveryChoices)[number], SetupInferenceCandidate>();
  const idleProviders: SetupInferenceUnavailableCandidate[] = [];
  const unresolved = new Set(discoveryChoices);
  let savedCandidates: SetupInferenceCandidate[] | undefined;
  let detected: InferenceBackendCandidate[] | undefined;

  async function probeApps() {
    if (discoveryChoices.length === 0) {
      return;
    }
    const { probeSetupProviderChoices } = await import("../plugins/provider-setup-availability.js");
    await probeSetupProviderChoices(
      {
        config: cfg,
        workspaceDir: workspace,
        choices: discoveryChoices,
        metadataSnapshot: pluginMetadataSnapshot,
        signal,
      },
      async (choice, provider, context) => {
        const method = provider?.auth.find((candidate) => candidate.id === choice.methodId);
        if (!method?.appGuidedSetup) {
          return;
        }
        try {
          const candidate = await method.appGuidedSetup.detect({ ...context, signal });
          signal.throwIfAborted();
          if (!candidate) {
            const idle = await method.appGuidedSetup.detectAvailability?.({
              ...context,
              signal,
            });
            signal.throwIfAborted();
            unresolved.delete(choice);
            if (idle) {
              idleProviders.push({
                id: choice.choiceId,
                brandId: choice.providerId,
                label: choice.choiceLabel,
                detail: "server is running",
                reason: `No eligible model is loaded. Load one and run setup again, or choose ${choice.choiceLabel} from the provider list.`,
              });
            }
            return;
          }
          const ref = parseProviderModelRef(candidate.modelRef);
          if (
            !ref ||
            normalizeProviderId(ref.provider) !== normalizeProviderId(choice.providerId)
          ) {
            setupInferenceLog.warn(
              `Ignoring invalid app-guided model ${candidate.modelRef} from ${choice.choiceId}.`,
            );
            return;
          }
          const found = Object.assign(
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
          ready.set(choice, found);
          unresolved.delete(choice);
        } catch (error) {
          setupInferenceLog.debug(
            `App-guided discovery failed for ${choice.choiceId}: ${formatErrorMessage(error)}`,
          );
        }
      },
    );
  }

  async function probeNative() {
    const { detectInferenceBackends } = await import("../commands/onboard-inference.js");
    const results = await detectInferenceBackends({ config: cfg, agentId: targetAgentId });
    signal.throwIfAborted();
    detected = results;
  }

  async function probeSaved() {
    const saved = await listSavedSetupInferenceCandidates({
      cfg,
      targetAgentId,
      authChoices,
      workspace,
      signal,
    });
    signal.throwIfAborted();
    savedCandidates = saved;
  }

  const timeoutMs = resolveTimeoutMs(
    "system-agent.setup-inference-detect.scan-setup-inference",
    30_000,
  );
  const timedOut = await raceWithTimeout(
    async () => {
      try {
        await Promise.all([probeApps(), probeSaved(), probeNative()]);
        return false;
      } catch (error) {
        controller.abort(error);
        throw toErrorObject(error, "Setup inference discovery failed");
      }
    },
    timeoutMs,
    () => {
      controller.abort(new Error("Setup inference discovery timed out"));
      setupInferenceLog.warn(
        `Setup inference detection timed out after ${timeoutMs}ms; returning partial detection.`,
      );
      return true;
    },
  );

  const requiresDetection = (candidate: Pick<SetupInferenceCandidate, "modelRef">) => {
    const ref = parseProviderModelRef(candidate.modelRef);
    return ref !== null && detectionRequiredProviders.has(normalizeProviderId(ref.provider));
  };
  const configuredModel = detected?.find(
    (candidate) => candidate.kind === "existing-model",
  )?.modelRef;
  const configuredCandidateKind = resolveConfiguredCandidateKind(
    cfg,
    configuredModel,
    targetAgentId,
  );
  const raw = (detected ?? []).filter(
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
      {},
      candidate,
      { recommended: false },
      resolveCandidatePresentation(candidate, authChoices),
    ),
  );
  candidates.push(...(savedCandidates ?? []));
  if (detected && !configuredModel && manual.setupModel) {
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

  const available = discoveryChoices.flatMap((choice) => ready.get(choice) ?? []);
  const offered = candidates.filter((candidate) => !requiresDetection(candidate));
  offered.push(
    ...candidates.filter(
      (candidate) =>
        requiresDetection(candidate) &&
        available.some((app) =>
          areRuntimeModelRefsEquivalent(candidate.modelRef, app.modelRef, { config: cfg }),
        ),
    ),
    ...available,
  );
  const pending = new Set(
    timedOut ? Array.from(unresolved, (choice) => normalizeProviderId(choice.providerId)) : [],
  );
  const waiting = candidates.filter((candidate) => {
    if (!timedOut || offered.includes(candidate)) {
      return false;
    }
    const ref = parseProviderModelRef(candidate.modelRef);
    return ref && pending.has(normalizeProviderId(ref.provider));
  });
  const ranked = rankSetupInferenceCandidates([...offered, ...waiting]);
  const firstUnsafe = timedOut
    ? ranked.findIndex(
        (candidate) =>
          waiting.includes(candidate) ||
          (candidate.kind !== "existing-model" && !savedCandidates) ||
          candidate.kind.startsWith("provider-auto:"),
      )
    : -1;
  if (firstUnsafe !== 0 && ranked[0] && ranked[0].credentials !== false) {
    ranked[0].recommended = true;
  }
  const excludeInstalls = new Set(idleProviders.map(({ brandId }) => brandId));
  if (timedOut) {
    for (const id of pending) {
      excludeInstalls.add(id);
    }
    for (const app of available) {
      excludeInstalls.add(app.brandId);
    }
    for (const [kind, id] of [
      ["codex-cli", "codex-cli"],
      ["claude-cli", "claude-code"],
    ] as const) {
      if (!detected || detected.some((candidate) => candidate.kind === kind)) {
        excludeInstalls.add(id);
      }
    }
  }
  return {
    ...(timedOut ? { automaticLimit: firstUnsafe < 0 ? ranked.length : firstUnsafe } : {}),
    detection: {
      ...manual,
      candidates: offered,
      unavailableCandidates: [...idleProviders],
      recommendedInstalls: listRecommendedToolInstalls().filter(
        (install) =>
          !excludeInstalls.has(install.brandId ?? install.id) && !excludeInstalls.has(install.id),
      ),
      prepareOptions: manual.prepareOptions.map((option) => {
        if (!pending.has(normalizeProviderId(option.brandId ?? option.id))) {
          return option;
        }
        const { website: _website, ...setup } = option;
        return setup;
      }),
      ...(configuredModel ? { configuredModel } : {}),
      setupComplete: detected ? Boolean(configuredModel) : manual.setupComplete,
    },
  };
}
