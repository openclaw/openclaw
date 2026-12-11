import { safeStatSync } from "@openclaw/fs-safe/path";
import {
  findNormalizedProviderValue,
  normalizeProviderId,
} from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { note } from "../../packages/terminal-core/src/note.js";
import { resolveAgentConfig, tryResolveDefaultAgentId } from "../agents/agent-scope.js";
import {
  hasAnyAuthProfileStoreSource,
  hasAuthProfileStoreSourceForProvider,
  isConfiguredAwsSdkAuthProfileForProvider,
} from "../agents/auth-profiles.js";
import { resolveMemorySearchConfig } from "../agents/memory-search.js";
import {
  resolveApiKeyForProviderCore,
  resolveEnvApiKey,
  resolveUsableCustomProviderApiKey,
} from "../agents/model-auth.js";
import { formatCliCommand } from "../cli/command-format.js";
import { resolveCommandSecretRefsViaGateway } from "../cli/command-secret-gateway.js";
import { getMemoryEmbeddingCommandSecretTargetIds } from "../cli/command-secret-targets.js";
import { captureRuntimeConfig } from "../config/runtime-source-projection.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isSecretRef } from "../config/types.secrets.js";
import type { HealthCheckContext, HealthFinding } from "../flows/health-checks.js";
import { formatErrorMessage } from "../infra/errors.js";
import { resolveRememberAcrossConversations } from "../memory-host-sdk/host/config-utils.js";
import { hasConfiguredMemorySecretInput } from "../memory-host-sdk/secret.js";
import { getMissingLocalMemoryEmbeddingProviderMessage } from "../plugin-sdk/memory-core-bundled-runtime.js";
import { normalizePluginsConfig } from "../plugins/config-state.js";
import {
  OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID,
  OPENAI_COMPATIBLE_MODEL_APIS,
} from "../plugins/embedding-provider-config.js";
import { isInstalledPluginEnabled } from "../plugins/installed-plugin-index.js";
import { resolveManifestOwnerBasePolicyBlock } from "../plugins/manifest-owner-policy.js";
import {
  getActiveMemoryProviderCore,
  resolveActiveMemoryBackendConfig,
} from "../plugins/memory-runtime.js";
import { loadPluginRegistrySnapshot } from "../plugins/plugin-registry-snapshot.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../plugins/plugin-registry.js";
import {
  listProviderPolicyOwners,
  loadProviderPolicyArtifactsAsync,
} from "../plugins/provider-public-artifacts.js";
import { defaultSlotIdForKey } from "../plugins/slots.js";
import { getProviderEnvVarsCore } from "../secrets/provider-env-vars.js";
import { resolveUserPath } from "../utils.js";
import type { probeGatewayMemoryStatus } from "./doctor-gateway-health.js";
import {
  formatMemoryDoctorAgentMessage,
  resolveMemoryDoctorAgentScopes,
  type MemoryDoctorAgentScope,
} from "./doctor-memory-scope.js";
import {
  formatLocalRuntimeDoctorNote,
  resolveLocalProviderPolicyBlockGuidance,
} from "./doctor-memory-search-local.js";
import { noteWorkspaceMemoryHealth } from "./doctor-workspace.js";
import { isRecord } from "./doctor/shared/legacy-config-record-shared.js";

const MEMORY_EMBEDDING_PROVIDER_AUTH_IDS = new Map([
  ["github-copilot", "github-copilot"],
  ["openai", "openai"],
  ["gemini", "google"],
  ["voyage", "voyage"],
  ["mistral", "mistral"],
  ["bedrock", "amazon-bedrock"],
]);

function hasConfiguredAwsSdkAuthForProvider(provider: string, cfg: OpenClawConfig): boolean {
  const providerConfig = findNormalizedProviderValue(cfg.models?.providers, provider);
  if (providerConfig?.auth === "aws-sdk") {
    return true;
  }
  const orderedProfileIds = findNormalizedProviderValue(cfg.auth?.order, provider);
  const profileIds =
    orderedProfileIds ?? (cfg.auth?.profiles ? Object.keys(cfg.auth.profiles) : []);
  return profileIds.some((profileId) =>
    isConfiguredAwsSdkAuthProfileForProvider({ cfg, provider, profileId }),
  );
}

function isOpenAICompatibleMemoryProvider(providerId: string, cfg: OpenClawConfig): boolean {
  const normalizedProviderId = normalizeProviderId(providerId);
  if (normalizedProviderId === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID) {
    return true;
  }
  if (MEMORY_EMBEDDING_PROVIDER_AUTH_IDS.has(normalizedProviderId)) {
    return false;
  }
  const providerConfig = findNormalizedProviderValue(cfg.models?.providers, providerId);
  if (!providerConfig) {
    return false;
  }
  const api = normalizeProviderId(providerConfig.api ?? "");
  if (api === OPENAI_COMPATIBLE_EMBEDDING_PROVIDER_ID || OPENAI_COMPATIBLE_MODEL_APIS.has(api)) {
    return true;
  }
  return !api && Boolean(normalizeOptionalString(providerConfig.baseUrl));
}

function hasActiveAlternateMemoryPluginSlot(cfg: OpenClawConfig): boolean {
  const plugins = normalizePluginsConfig(cfg.plugins);
  const memorySlot = plugins.slots.memory;
  if (
    !plugins.enabled ||
    !memorySlot ||
    memorySlot === defaultSlotIdForKey("memory") ||
    plugins.deny.includes(memorySlot) ||
    !Object.hasOwn(plugins.entries, memorySlot)
  ) {
    return false;
  }
  const entry = plugins.entries[memorySlot];
  if (!entry || entry.enabled === false) {
    return false;
  }
  return entry.enabled === true || entry.config !== undefined;
}

function resolveActiveMemoryConversationRecallSupport(
  cfg: OpenClawConfig,
  activeMemoryEnabled: boolean,
) {
  const plugins = normalizePluginsConfig(cfg.plugins);
  const entry = plugins.entries["active-memory"];
  const pluginConfig = isRecord(entry?.config) ? entry.config : undefined;
  const rawConfig = cfg.plugins?.entries?.["active-memory"]?.config;
  const config = isRecord(rawConfig) ? rawConfig : undefined;
  return {
    available: activeMemoryEnabled && pluginConfig?.enabled !== false,
    providerSupported: plugins.slots.memory === defaultSlotIdForKey("memory"),
    memorySearchAllowed:
      !Array.isArray(config?.toolsAllow) ||
      config.toolsAllow.some(
        (toolName) =>
          typeof toolName === "string" && toolName.trim().toLowerCase() === "memory_search",
      ),
  };
}

function describeActiveMemoryEnablementSteps(cfg: OpenClawConfig): string {
  const plugins = normalizePluginsConfig(cfg.plugins);
  const entry = plugins.entries["active-memory"];
  const pluginConfig = isRecord(entry?.config) ? entry.config : undefined;
  const steps: string[] = [];
  if (!plugins.enabled) {
    steps.push("set plugins.enabled=true");
  }
  if (plugins.deny.includes("active-memory")) {
    steps.push("remove active-memory from plugins.deny");
  }
  if (plugins.allow.length > 0 && !plugins.allow.includes("active-memory")) {
    steps.push("add active-memory to plugins.allow");
  }
  if (entry?.enabled !== true) {
    steps.push("set plugins.entries.active-memory.enabled=true");
  }
  if (pluginConfig?.enabled === false) {
    steps.push("set plugins.entries.active-memory.config.enabled=true");
  }
  if (steps.length === 0) {
    return "Enable the Active Memory plugin";
  }
  const sentence = steps.join(", ");
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

type MemorySearchHealthPath =
  | "memory.search.provider"
  | "memory.search.sources"
  | "plugins.slots.memory"
  | "memory.search.remote.baseUrl"
  | "memory.search.model";

type MemorySearchHealthReporter = (
  message: string,
  path?: MemorySearchHealthPath,
  disabled?: boolean,
  informational?: boolean,
) => void;

function inspectRememberAcrossConversationsHealth(params: {
  cfg: OpenClawConfig;
  agentId: string;
  activeMemoryEnabled: boolean;
  report: MemorySearchHealthReporter;
}): boolean {
  if (!resolveRememberAcrossConversations(params.cfg, params.agentId)) {
    return false;
  }
  const conversationRecallSupport = resolveActiveMemoryConversationRecallSupport(
    params.cfg,
    params.activeMemoryEnabled,
  );
  if (!conversationRecallSupport.available) {
    params.report(
      `Remember across conversations is effectively enabled for agent "${params.agentId}", but the Active Memory plugin is disabled. ${describeActiveMemoryEnablementSteps(params.cfg)}, or set memory.search.rememberAcrossConversations to false.`,
    );
  } else if (!conversationRecallSupport.providerSupported) {
    params.report(
      `Remember across conversations is effectively enabled for agent "${params.agentId}", but the current memory provider does not support protected private transcript recall. Set memory.search.rememberAcrossConversations to false or use that provider's own recall path; advanced Active Memory can still use its recall tools.`,
    );
  } else if (!conversationRecallSupport.memorySearchAllowed) {
    params.report(
      `Remember across conversations is effectively enabled for agent "${params.agentId}", but Active Memory does not allow memory_search. Add memory_search to the plugin toolsAllow list or set memory.search.rememberAcrossConversations to false.`,
    );
  }
  return true;
}

type GatewayMemoryProbe = Awaited<ReturnType<typeof probeGatewayMemoryStatus>>;

type MemorySearchHealthOptions = {
  gatewayMemoryProbe?: Pick<GatewayMemoryProbe, "checked" | "ready"> & Partial<GatewayMemoryProbe>;
  includeWorkspaceMemoryHealth?: boolean;
  skipAuthProfileResolution?: boolean;
  allowExecSecretRefs?: boolean;
  env?: NodeJS.ProcessEnv;
};

export async function noteMemorySearchHealth(
  cfg: OpenClawConfig,
  opts?: MemorySearchHealthOptions,
): Promise<void> {
  await inspectMemorySearchHealth(cfg, opts ?? {}, ({ text }) => note(text, "Memory search"));
}

export async function collectMemorySearchHealthFindings(
  ctx: HealthCheckContext,
): Promise<readonly HealthFinding[]> {
  const findings: HealthFinding[] = [];
  await inspectMemorySearchHealth(
    ctx.cfg,
    {
      env: ctx.env,
      includeWorkspaceMemoryHealth: false,
      skipAuthProfileResolution: true,
      allowExecSecretRefs: ctx.allowExecSecretRefs === true,
      gatewayMemoryProbe: { checked: false, ready: false, skipped: true },
    },
    ({ finding }) => {
      if (finding) {
        findings.push(finding);
      }
    },
  );
  return findings;
}

async function inspectMemorySearchHealth(
  sourceConfig: OpenClawConfig,
  opts: MemorySearchHealthOptions,
  emit: (diagnostic: { text: string; finding: HealthFinding | null }) => void,
): Promise<void> {
  const cfg = captureRuntimeConfig(sourceConfig);
  const scopes = resolveMemoryDoctorAgentScopes(cfg);
  const defaultAgentId = tryResolveDefaultAgentId(cfg);
  const activeMemoryEnabled =
    scopes.some(({ agentId }) => resolveRememberAcrossConversations(cfg, agentId)) &&
    isInstalledPluginEnabled(
      loadPluginRegistrySnapshot({ config: cfg, env: opts.env }),
      "active-memory",
      cfg,
      opts.env,
    );
  const labelAgents = scopes.length > 1;
  for (const scope of scopes) {
    if (opts.includeWorkspaceMemoryHealth !== false) {
      await noteWorkspaceMemoryHealth({
        agentId: scope.agentId,
        workspaceDir: scope.workspaceDir,
        labelAgent: labelAgents,
      });
    }
    const report: MemorySearchHealthReporter = (
      message,
      path = "memory.search.provider",
      disabled = false,
      informational = false,
    ) => {
      const text = formatMemoryDoctorAgentMessage(scope.agentId, labelAgents, message);
      const [firstLine, ...details] = text.split("\n");
      const fixHint = details
        .map((line) => line.trimEnd())
        .join("\n")
        .trim();
      emit({
        text,
        // Labeled disabled-agent notes have historically remained lint warnings.
        finding:
          informational || (disabled && !labelAgents)
            ? null
            : {
                checkId: "core/doctor/memory-search",
                severity: "warning",
                message: (firstLine ?? text).trim(),
                path,
                ...(fixHint ? { fixHint } : {}),
              },
      });
    };
    await inspectMemorySearchHealthForAgent(
      cfg,
      scope,
      activeMemoryEnabled,
      {
        ...opts,
        gatewayMemoryProbe:
          scope.agentId === defaultAgentId || opts.gatewayMemoryProbe?.skipped
            ? opts.gatewayMemoryProbe
            : undefined,
      },
      report,
    );
  }
}

async function inspectMemorySearchHealthForAgent(
  cfg: OpenClawConfig,
  scope: MemoryDoctorAgentScope,
  activeMemoryEnabled: boolean,
  opts: MemorySearchHealthOptions,
  report: MemorySearchHealthReporter,
): Promise<void> {
  const { agentId, agentDir } = scope;
  const resolved = resolveMemorySearchConfig(cfg, agentId);

  if (!resolved) {
    const recallEnabled = inspectRememberAcrossConversationsHealth({
      cfg,
      agentId,
      activeMemoryEnabled,
      report,
    });
    report(
      recallEnabled
        ? `Remember across conversations is effectively enabled for agent "${agentId}", but memory search is disabled. Enable memory search or set memory.search.rememberAcrossConversations to false.`
        : "Memory search is explicitly disabled (enabled: false).",
      "memory.search.provider",
      !recallEnabled,
    );
    return;
  }
  const provider = resolved.provider;
  const normalizedPlugins = normalizePluginsConfig(cfg.plugins);

  if (provider === "local" && !normalizedPlugins.enabled) {
    const policyBlock = resolveLocalProviderPolicyBlockGuidance("plugins-disabled", provider);
    report(
      [
        policyBlock.message,
        "",
        policyBlock.fix,
        "",
        `Verify: ${formatCliCommand("openclaw memory status --deep")}`,
      ].join("\n"),
    );
    return;
  }
  // Resolve the owner only where Memory Core's checks need it, so these early
  // returns never load the slot plugin.
  const backendConfig = resolveActiveMemoryBackendConfig({ cfg, agentId });
  if (backendConfig?.backend === "provider-runtime") {
    let memoryProvider: Awaited<ReturnType<typeof getActiveMemoryProviderCore>>["provider"] = null;
    let status = "unavailable";
    let detail = "provider unavailable";
    try {
      const { resolvedConfig, diagnostics, hadUnresolvedTargets } =
        await resolveCommandSecretRefsViaGateway({
          config: cfg,
          commandName: "doctor",
          targetIds: getMemoryEmbeddingCommandSecretTargetIds(cfg),
          mode: "read_only_status",
          allowLocalExecSecretRefs: opts.allowExecSecretRefs === true,
        });
      if (hadUnresolvedTargets) {
        throw new Error(diagnostics.join("\n"));
      }
      const acquired = await getActiveMemoryProviderCore({
        cfg: resolvedConfig,
        agentId,
        purpose: "status",
        context: {
          authority: { kind: "host", operation: "status" },
          assertCurrent() {},
        },
      });
      memoryProvider = acquired.provider;
      if (memoryProvider) {
        const health = await memoryProvider.health();
        status = health.status;
        detail = health.message ?? "no provider message";
      } else {
        detail = acquired.error ?? detail;
      }
    } catch (error) {
      detail = formatErrorMessage(error);
    } finally {
      await memoryProvider?.close().catch(() => {});
    }
    report(
      status === "ready"
        ? `Not applicable: ${backendConfig.providerId} uses the provider runtime; see its health.\nProvider health: ${status}${detail ? ` (${detail})` : ""}.`
        : `Memory provider "${backendConfig.providerId}" is ${status}${detail ? `: ${detail}` : ""}.\nCheck the provider's configuration and service availability.`,
      "plugins.slots.memory",
      false,
      status === "ready",
    );
    return;
  }
  inspectRememberAcrossConversationsHealth({
    cfg,
    agentId,
    activeMemoryEnabled,
    report,
  });
  const hasRemoteApiKey = hasConfiguredMemorySecretInput(resolved.remote?.apiKey);

  if (!backendConfig) {
    if (opts?.gatewayMemoryProbe?.checked && opts.gatewayMemoryProbe.ready) {
      return;
    }
    if (hasActiveAlternateMemoryPluginSlot(cfg)) {
      return;
    }
    report("No active memory plugin is registered for the current config.", "plugins.slots.memory");
    return;
  }
  if (resolved.sessionSourceExcluded) {
    report(
      `Memory search for agent "${agentId}" requests the "sessions" source, but session indexing is disabled. Set memory.search.experimental.sessionMemory to true for this agent, or enable memory.search.rememberAcrossConversations for private cross-conversation recall.`,
      "memory.search.sources",
      false,
      true,
    );
  }
  if (provider === "none") {
    return;
  }

  if (provider === "local") {
    const runtimeFacts = opts?.gatewayMemoryProbe?.runtimeFacts;
    if (opts?.gatewayMemoryProbe?.checked && opts.gatewayMemoryProbe.ready) {
      if (runtimeFacts) {
        report(formatLocalRuntimeDoctorNote(runtimeFacts));
      }
      return;
    }
    const hasExplicitLocalModel = hasLocalEmbeddings(resolved.local);
    const hasUnavailableConfiguredLocalModel =
      Boolean(normalizeOptionalString(resolved.local.modelPath)) && !hasExplicitLocalModel;
    const detail = opts?.gatewayMemoryProbe?.error?.trim();
    const gatewayDetail = detail && detail !== runtimeFacts?.loadError ? detail : null;
    const env = opts.env ?? process.env;
    const manifestRegistry = loadPluginManifestRegistryForPluginRegistry({
      config: cfg,
      env,
      includeDisabled: true,
    });
    const installedOwners = listProviderPolicyOwners(provider, manifestRegistry);
    if (installedOwners.length === 0) {
      report(getMissingLocalMemoryEmbeddingProviderMessage());
      return;
    }
    const ownerPolicies = installedOwners.map((owner) => ({
      owner,
      policyBlock: resolveManifestOwnerBasePolicyBlock({
        plugin: owner,
        normalizedConfig: normalizedPlugins,
      }),
    }));
    const eligibleOwners = ownerPolicies
      .filter(({ policyBlock }) => !policyBlock)
      .map(({ owner }) => owner);
    const policyArtifacts =
      eligibleOwners.length > 0 ? await loadProviderPolicyArtifactsAsync(eligibleOwners) : null;
    const selectedPolicy = policyArtifacts
      ? { owner: policyArtifacts.owner, policyBlock: null }
      : ownerPolicies.find(({ policyBlock }) => policyBlock);
    if (!selectedPolicy) {
      throw new Error(`Unable to resolve the installed provider owner for "${provider}".`);
    }
    const { owner: installedOwner, policyBlock: ownerPolicyBlock } = selectedPolicy;
    const providerPolicy = policyArtifacts?.surface;
    const inspectSetup = ownerPolicyBlock
      ? undefined
      : providerPolicy?.inspectEmbeddingProviderSetup;
    const setup = inspectSetup ? await inspectSetup({ config: cfg, env, agentId, provider }) : null;
    const setupReason = setup?.reason.trim();
    const setupFix = setup?.fixHint?.trim();
    const updateFix =
      !ownerPolicyBlock && !inspectSetup
        ? `Fix: Update the installed plugin: ${formatCliCommand(`openclaw plugins update ${installedOwner.id}`)}`
        : null;
    const policyBlock = ownerPolicyBlock
      ? resolveLocalProviderPolicyBlockGuidance(ownerPolicyBlock, installedOwner.id)
      : null;
    if (
      opts?.gatewayMemoryProbe?.skipped &&
      !hasUnavailableConfiguredLocalModel &&
      !setup &&
      !policyBlock &&
      !updateFix
    ) {
      return;
    }
    const hasRuntimeFailureDetail = Boolean(gatewayDetail || runtimeFacts?.loadError);
    report(
      [
        runtimeFacts ? formatLocalRuntimeDoctorNote(runtimeFacts) : null,
        runtimeFacts ? "" : null,
        hasExplicitLocalModel
          ? 'Memory search provider is set to "local" and a local model path is configured, but local embeddings are not confirmed ready.'
          : 'Memory search provider is set to "local", but local embeddings are not confirmed ready.',
        setupReason ? `Setup: ${setupReason}` : null,
        policyBlock?.message,
        updateFix
          ? `Installed plugin "${installedOwner.id}" does not provide current local-memory setup diagnostics.`
          : null,
        gatewayDetail && gatewayDetail !== setupReason ? `Gateway check: ${gatewayDetail}` : null,
        "",
        policyBlock?.fix ??
          updateFix ??
          (setupFix
            ? `Fix: ${setupFix}`
            : hasUnavailableConfiguredLocalModel
              ? "Fix: Set memory.search.local.modelPath to an existing GGUF file, or remove it to use the managed default."
              : hasRuntimeFailureDetail
                ? "Fix: Repair the llama.cpp server problem reported by the Gateway."
                : null),
        "",
        `Verify: ${formatCliCommand("openclaw memory status --deep")}`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    return;
  }

  const openAICompatible = isOpenAICompatibleMemoryProvider(provider, cfg);
  const missingBaseUrl =
    openAICompatible &&
    !(
      normalizeOptionalString(resolved.remote?.baseUrl) ??
      normalizeOptionalString(findNormalizedProviderValue(cfg.models?.providers, provider)?.baseUrl)
    );
  if (openAICompatible && (missingBaseUrl || !normalizeOptionalString(resolved.model))) {
    const configPath = missingBaseUrl ? "memory.search.remote.baseUrl" : "memory.search.model";
    const description = missingBaseUrl ? "embeddings endpoint" : "embedding model";
    const guidance = missingBaseUrl
      ? "the /v1 endpoint for your embeddings server"
      : "the embedding model id your server expects";
    const example = missingBaseUrl ? "http://127.0.0.1:1234/v1" : "text-embedding-bge-m3";
    report(
      [
        `Memory search provider is set to "${provider}" but no OpenAI-compatible ${description} was configured.`,
        `Set ${configPath} to ${guidance}.`,
        "",
        "Fix:",
        `- ${formatCliCommand(`openclaw config set ${configPath} ${example}`)}`,
        "",
        `Verify: ${formatCliCommand("openclaw memory status --deep")}`,
      ].join("\n"),
      configPath,
    );
    return;
  }

  if (provider === "ollama" || provider === "lmstudio" || openAICompatible) {
    if (opts?.gatewayMemoryProbe?.checked && opts.gatewayMemoryProbe.ready) {
      return;
    }
    // Shallow probes are intentionally skipped; transport timeouts still warrant a warning.
    if (opts?.gatewayMemoryProbe?.skipped) {
      return;
    }
    const gatewayProbeWarning = buildGatewayProbeWarning(opts?.gatewayMemoryProbe);
    report(
      [
        gatewayProbeWarning
          ? `Memory search provider "${provider}" is configured, but the gateway reports embeddings are not ready.`
          : `Memory search provider "${provider}" is configured, but the gateway could not confirm embeddings are ready.`,
        gatewayProbeWarning,
        `Verify: ${formatCliCommand("openclaw memory status --deep")}`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
    return;
  }

  if (
    hasRemoteApiKey ||
    (await hasApiKeyForProvider(provider, cfg, agentDir, {
      skipProfileResolution: opts?.skipAuthProfileResolution === true,
    }))
  ) {
    return;
  }

  const configuredProvider = normalizeOptionalString(
    resolveAgentConfig(cfg, agentId)?.memory?.search?.provider ?? cfg.memory?.search?.provider,
  );
  const usesDefaultProvider = !configuredProvider || configuredProvider.toLowerCase() === "auto";
  if (opts?.gatewayMemoryProbe?.checked && opts.gatewayMemoryProbe.ready) {
    report(
      [
        usesDefaultProvider
          ? `Memory search uses the default provider "${provider}", but its API key was not found in the CLI environment.`
          : `Memory search provider is set to "${provider}" but the API key was not found in the CLI environment.`,
        "The running gateway reports memory embeddings are ready for the default agent.",
        `Verify: ${formatCliCommand("openclaw memory status --deep")}`,
      ].join("\n"),
    );
    return;
  }
  const gatewayProbeWarning = buildGatewayProbeWarning(opts?.gatewayMemoryProbe);
  const keywordOnlySteps = `set memory.search.provider to "none" for this agent (including any agent override), then run ${formatCliCommand(`openclaw memory index --force --agent ${agentId}`)}`;
  const envVar = resolvePrimaryMemoryProviderEnvVar(provider);

  report(
    [
      ...(usesDefaultProvider
        ? [
            `No memory search provider is set, and the default provider "${provider}" has no API key. ${
              resolved.fallback === "none"
                ? "Memory search uses keyword-only recall."
                : `Memory search uses keyword-only recall unless the fallback provider "${resolved.fallback}" works.`
            }`,
            "If this agent already has a vector index, new and changed memory files aren't indexed until primary or fallback embeddings work again.",
          ]
        : [
            `Memory search provider is set to "${provider}" but no API key was found.`,
            "Without working primary or fallback embeddings, memory sync stops for explicitly configured providers or existing vector indexes; new and changed memory files are not indexed.",
          ]),
      gatewayProbeWarning ? gatewayProbeWarning : null,
      "",
      usesDefaultProvider ? "For semantic recall (pick one):" : "Fix (pick one):",
      `- Set ${envVar} in your environment`,
      `- Configure credentials: ${formatCliCommand("openclaw configure --section model")}`,
      ...(usesDefaultProvider
        ? ["", `To keep keyword-only recall with an existing vector index, ${keywordOnlySteps}`]
        : [`- For keyword-only recall without a key, ${keywordOnlySteps}`]),
      "",
      `Then rerun: ${formatCliCommand("openclaw doctor")}`,
    ].join("\n"),
  );
}

function hasLocalEmbeddings(local: { modelPath?: string }): boolean {
  const modelPath = normalizeOptionalString(local.modelPath);
  if (!modelPath) {
    return false;
  }
  // Remote/downloadable models (hf: or http:) aren't pre-resolved on disk,
  // so we can't confirm availability without a network call. Treat as
  // potentially available — the user configured it intentionally.
  if (/^(hf:|https?:)/i.test(modelPath)) {
    return true;
  }
  const resolved = resolveUserPath(modelPath);
  return safeStatSync(resolved)?.isFile() ?? false;
}

async function hasApiKeyForProvider(
  provider: string,
  cfg: OpenClawConfig,
  agentDir: string,
  opts?: { skipProfileResolution?: boolean },
): Promise<boolean> {
  const authProviderId = MEMORY_EMBEDDING_PROVIDER_AUTH_IDS.get(provider) ?? provider;
  if (
    isSecretRef(findNormalizedProviderValue(cfg.models?.providers, authProviderId)?.apiKey) ||
    resolveEnvApiKey(authProviderId) ||
    resolveUsableCustomProviderApiKey({ cfg, provider: authProviderId })
  ) {
    return true;
  }
  if (opts?.skipProfileResolution === true) {
    if (authProviderId === "amazon-bedrock") {
      return hasConfiguredAwsSdkAuthForProvider(authProviderId, cfg);
    }
    const orderedProfileIds = findNormalizedProviderValue(cfg.auth?.order, authProviderId);
    return orderedProfileIds === undefined
      ? hasAuthProfileStoreSourceForProvider(authProviderId, agentDir)
      : hasAuthProfileStoreSourceForProvider(authProviderId, agentDir, {
          profileIds: orderedProfileIds,
        });
  }
  if (authProviderId !== "amazon-bedrock" && !hasAnyAuthProfileStoreSource(agentDir)) {
    return false;
  }
  try {
    await resolveApiKeyForProviderCore({
      provider: authProviderId,
      cfg,
      agentDir,
    });
    return true;
  } catch {
    return false;
  }
}

function resolvePrimaryMemoryProviderEnvVar(provider: string): string {
  if (provider === "openai") {
    return "OPENAI_API_KEY";
  }
  const authProviderId = MEMORY_EMBEDDING_PROVIDER_AUTH_IDS.get(provider);
  const envVar = authProviderId ? getProviderEnvVarsCore(authProviderId)[0] : undefined;
  return envVar ?? `${provider.toUpperCase()}_API_KEY`;
}

function buildGatewayProbeWarning(
  probe: MemorySearchHealthOptions["gatewayMemoryProbe"],
): string | null {
  if (!probe?.checked || probe.ready) {
    return null;
  }
  const detail = probe.error?.trim();
  return detail
    ? `Gateway memory check for default agent is not ready: ${detail}`
    : "Gateway memory check for default agent is not ready.";
}
