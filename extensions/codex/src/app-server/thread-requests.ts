import crypto from "node:crypto";
import { isHostScopedAgentToolActive } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { AgentHarnessSessionRuntimeParamsV1 } from "openclaw/plugin-sdk/codex-mcp-projection";
import { expectDefined } from "openclaw/plugin-sdk/expect-runtime";
import { isIncognitoSessionKey } from "openclaw/plugin-sdk/session-key-runtime";
import {
  buildCodexSafeDenyThreadConfigPatch,
  deniesCodexNativeWebSearch,
} from "../../native-tool-policy.js";
import type { CodexAppServerClient } from "./client.js";
import {
  buildCodexDefaultCollaborationPolicy,
  usesManagedCollaboration,
} from "./collaboration-policy.js";
import {
  CODEX_SESSION_OVERRIDABLE_LAYER_TYPES,
  describeCodexDeniedFeatureRecovery,
  joinCodexRecoverySteps,
  readCodexAuthoredConfigValue,
  readCodexConfigValue,
  readCodexEffectiveConfig,
} from "./config-layer-policy.js";
import type { CodexAppServerRuntimeOptions } from "./config.js";
import { joinPresentSections } from "./developer-instruction-sections.js";
import {
  isMessageOnlyCodexSourceReply,
  isSystemAgentOnlyCodexDynamicToolAllowlist,
} from "./dynamic-tool-profile.js";
import { mergeCodexThreadConfigs } from "./plugin-thread-config.js";
import { buildCodexProjectDocThreadConfig } from "./project-doc-thread-config.js";
import {
  CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
  isJsonObject,
  type CodexConfigReadResponse,
  type CodexConfigRequirementsReadResponse,
  type CodexDynamicToolSpec,
  type CodexThreadResumeParams,
  type CodexThreadStartParams,
  type JsonObject,
  type JsonValue,
} from "./protocol.js";
import { isCodexResponsesOAuthRun } from "./responses-oauth.js";
import type { CodexThreadConfigurationOptions } from "./thread-configuration-options.js";
import { fingerprintJsonObject } from "./thread-fingerprints.js";
import {
  CODEX_NATIVE_PERSONALITY_NONE,
  resolveCodexAppServerModelProvider,
  resolveCodexAppServerRequestModelSelection,
} from "./thread-model-selection.js";
import {
  buildDeveloperInstructions,
  placeCodexBaseInstructions,
  type CodexThreadPromptContext,
} from "./thread-prompt.js";
import { applyCodexManagedShellEnvironment } from "./thread-shell-environment.js";
import { resolveCodexWebSearchPlan, type CodexNativeWebSearchSupport } from "./web-search.js";

export const CODEX_RING_ZERO_BASE_INSTRUCTIONS = "";

// Stream structured patch snapshots so large generated edits keep the turn active.
// OpenClaw opts into these under-development features deliberately, so silence
// Codex's chat warning that tells operators to edit the managed codex-home config.
const CODEX_CODE_MODE_THREAD_CONFIG: JsonObject = {
  "features.code_mode": true,
  "features.code_mode_only": false,
  // Native code mode replaces OpenClaw's own exec/read/write/edit tools with the
  // Codex shell, and cron creator caps project read/exec on the same premise, so
  // request the shell explicitly instead of relying on the codex-home default.
  "features.shell_tool": true,
  "features.apply_patch_streaming_events": true,
  suppress_unstable_features_warning: true,
};

/** Preserve native shell and hook settings while requesting direct tool schemas. */
export const CODEX_DIRECT_TOOL_ENDPOINT_THREAD_CONFIG: JsonObject = {
  "features.code_mode": { enabled: false },
};

const CODEX_NO_PROJECT_DOCS_CONFIG: JsonObject = {
  project_doc_max_bytes: 0,
};

const CODEX_DELEGATION_DISABLED_THREAD_CONFIG: JsonObject = {
  "agents.enabled": false,
  "features.multi_agent": false,
  "features.multi_agent_v2": false,
};

// Registry features can expose tools directly or re-enable their owning feature.
// One list owns both the thread deny patch and requirement pin rejection.
export const CODEX_RING_ZERO_RESTRICTED_FEATURES: ReadonlySet<string> = new Set([
  "apps",
  "artifact",
  "browser_use",
  "browser_use_external",
  "browser_use_full_cdp_access",
  "chronicle",
  "code_mode",
  "code_mode_only",
  "computer_use",
  "context_management",
  "current_time_reminder",
  "default_mode_request_user_input",
  "deferred_executor",
  "goals",
  "hooks",
  "image_generation",
  "memories",
  "multi_agent",
  "multi_agent_v2",
  "plugins",
  "request_permissions_tool",
  "skill_search",
  "shell_tool",
  "standalone_web_search",
  "token_budget",
  "unified_exec",
  "view_image",
  "web_search_cached",
  "web_search_request",
  "workspace_dependencies",
]);

const CODEX_RING_ZERO_THREAD_CONFIG: JsonObject = {
  ...CODEX_DELEGATION_DISABLED_THREAD_CONFIG,
  ...Object.fromEntries(
    [...CODEX_RING_ZERO_RESTRICTED_FEATURES].map((feature) => [`features.${feature}`, false]),
  ),
  "orchestrator.mcp.enabled": false,
  "orchestrator.skills.enabled": false,
  "skills.bundled.enabled": false,
  "skills.include_instructions": false,
  "tools.experimental_request_user_input.enabled": false,
  hooks: {
    PreToolUse: [],
    PermissionRequest: [],
    PostToolUse: [],
    PreCompact: [],
    PostCompact: [],
    SessionStart: [],
    UserPromptSubmit: [],
    SubagentStart: [],
    SubagentStop: [],
    Stop: [],
  },
  notify: [],
  web_search: "disabled",
};

const CODEX_RING_ZERO_RESTRICTED_FEATURE_ALIASES = new Map<string, string>([
  ["connectors", "apps"],
  ["imagegenext", "image_generation"],
  ["collab", "multi_agent"],
  ["memory_tool", "memories"],
  ["telepathy", "chronicle"],
  ["codex_hooks", "hooks"],
]);

export type CodexThreadConfigurationContext = CodexThreadPromptContext &
  Pick<
    AgentHarnessSessionRuntimeParamsV1,
    | "pluginHarnessToolPolicyRestricted"
    | "pluginHarnessToolPolicySafeDeniedTools"
    | "authoredContextTokenCap"
    | "bootstrapContextMode"
    | "scheduledRuntimeAuthority"
    | "requireWorkspaceOnly"
    | "trigger"
  >;

/** Common deterministic start/resume/fork fields; no run resources or unsupported setters. */
export function buildCodexThreadConfiguration(
  params: CodexThreadConfigurationContext,
  options: CodexThreadConfigurationOptions,
) {
  const verbosity =
    options.preparedRuntimePrompt?.modelProfile?.resolved.common?.behavior?.chat?.defaults
      ?.generation?.verbosity;
  // config/read materializes an unset verbosity as null. Authored native settings
  // and own request values still win; Codex owns model support and its fallback.
  const defaultVerbosity =
    verbosity !== undefined &&
    !Object.hasOwn(options.config ?? {}, "model_verbosity") &&
    !Object.hasOwn(options.nativeConfig?.origins ?? {}, "model_verbosity") &&
    options.nativeConfig?.config.model_verbosity == null;
  const requestConfig = defaultVerbosity
    ? { ...options.config, model_verbosity: verbosity }
    : options.config;
  const runtimeConfig = buildCodexRuntimeThreadConfigForRun(params, requestConfig, {
    ...options,
    directOnlyToolNamespaces: resolveDirectOnlyToolNamespaces(options.dynamicTools),
  });
  // Supervision owns native mode transitions. Cron has its own per-turn policy.
  // Ordinary managed turns are fixed Default; suppress the catalogue-owned block
  // and put capability-aware guidance on the existing compaction-safe carrier.
  const config = usesManagedCollaboration(params, options)
    ? { ...runtimeConfig, include_collaboration_mode_instructions: false }
    : runtimeConfig;
  const developerInstructions = joinPresentSections(
    buildCodexThreadGenericInstructions(params, { ...options, config }),
    options.refreshableInstructions,
  );
  options.onDeveloperInstructions?.(developerInstructions);
  return {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    ...(options.appServer.sessionRoot
      ? { runtimeWorkspaceRoots: [options.appServer.sessionRoot] }
      : {}),
    approvalPolicy: options.appServer.approvalPolicy,
    approvalsReviewer: resolveCodexThreadApprovalsReviewer(options.appServer, options.config),
    ...codexThreadSandboxOrPermissions(options.appServer),
    ...(options.appServer.serviceTier !== undefined
      ? { serviceTier: options.appServer.serviceTier }
      : {}),
    config,
    developerInstructions,
  };
}

/** The same immutable policy must reach native context and the incognito drift guard. */
export function buildCodexThreadGenericInstructions(
  params: CodexThreadConfigurationContext,
  options: CodexThreadConfigurationOptions,
): string {
  return joinPresentSections(
    options.developerInstructions ??
      buildDeveloperInstructions(params, {
        dynamicTools: options.dynamicTools,
        nativeCodeModeEnabled: options.nativeCodeModeEnabled !== false,
        nativeCodeModeOnlyEnabled: options.config?.["features.code_mode_only"] === true,
        hostSystemAgentActive: options.hostSystemAgentActive,
      }),
    usesManagedCollaboration(params, options)
      ? buildCodexDefaultCollaborationPolicy(options.config ?? {}, options.nativeConfig)
      : undefined,
  );
}

export async function buildThreadStartParams(
  params: AgentHarnessSessionRuntimeParamsV1,
  options: CodexThreadConfigurationOptions & {
    cwd: string;
    dynamicTools: CodexDynamicToolSpec[];
    ephemeral?: true;
  },
): Promise<CodexThreadStartParams & { developerInstructions: string }> {
  const resolvedModelProvider = await resolveCodexAppServerModelProvider({
    ...params,
    homeScope: options.appServer.start.homeScope,
  });
  const modelSelection = await resolveCodexAppServerRequestModelSelection({
    ...params,
    homeScope: options.appServer.start.homeScope,
    model: options.model ?? params.modelId,
    modelProvider: options.modelProvider ?? resolvedModelProvider,
  });
  const configuration = buildCodexThreadConfiguration(params, options);
  return {
    ...modelSelection,
    ...configuration,
    ...placeCodexBaseInstructions(params, options, configuration.developerInstructions, {
      baseInstructions: CODEX_RING_ZERO_BASE_INSTRUCTIONS,
    }),
    personality: CODEX_NATIVE_PERSONALITY_NONE,
    serviceName: "OpenClaw",
    threadSource: "openclaw",
    ...(params.requireWorkspaceOnly === true || options.nativeCodeModeEnabled === false
      ? { environments: [] }
      : options.environmentSelection
        ? { environments: options.environmentSelection }
        : {}),
    // Codex 0.146 accepts canonical typed function and namespace specs natively.
    dynamicTools: [...options.dynamicTools],
    experimentalRawEvents: true,
    // Codex `ephemeral` skips rollout/state DB writes while loaded threads remain reusable
    // (`codex-rs/app-server-protocol/src/protocol/v2/thread.rs:108`;
    // `codex-rs/core/src/session/session.rs:599-683`, `thread_manager.rs:1157-1163`).
    ...(options.ephemeral || isIncognitoSessionKey(params.sessionKey) ? { ephemeral: true } : {}),
  };
}

export async function buildThreadResumeParams(
  params: AgentHarnessSessionRuntimeParamsV1,
  options: CodexThreadConfigurationOptions & {
    threadId: string;
    authProfileId?: string;
    preserveNativeModel?: boolean;
  },
): Promise<CodexThreadResumeParams & { developerInstructions: string }> {
  const modelSelection = options.preserveNativeModel
    ? undefined
    : await resolveCodexAppServerRequestModelSelection({
        ...params,
        homeScope: options.appServer.start.homeScope,
        model: options.model ?? params.modelId,
        modelProvider:
          options.modelProvider ??
          (await resolveCodexAppServerModelProvider({
            ...params,
            homeScope: options.appServer.start.homeScope,
            authProfileId: options.authProfileId ?? params.authProfileId,
          })),
        authProfileId: options.authProfileId ?? params.authProfileId,
      });
  const configuration = buildCodexThreadConfiguration(params, options);
  return {
    threadId: options.threadId,
    // Only the latest turn id/status is needed to preserve active-turn conflict
    // handling; avoid rebuilding and validating the full persisted history.
    excludeTurns: true,
    initialTurnsPage: {
      limit: 1,
      sortDirection: "desc",
      itemsView: "notLoaded",
    },
    ...modelSelection,
    ...configuration,
    // Ring-zero resumes omit the empty base pinned at creation.
    ...placeCodexBaseInstructions(params, options, configuration.developerInstructions, {}),
    personality: CODEX_NATIVE_PERSONALITY_NONE,
  };
}

export function buildCodexRuntimeThreadConfig(
  config: JsonObject | undefined,
  options: {
    nativeCodeModeEnabled?: boolean;
    nativeCodeModeOnlyEnabled?: boolean;
    directOnlyToolNamespaces?: readonly string[];
  } = {},
): JsonObject {
  const enabled = options.nativeCodeModeEnabled !== false;
  const codeModeOnly = options.nativeCodeModeOnlyEnabled === true;
  const merged = expectDefined(
    mergeCodexThreadConfigs(
      // Codex owns model eligibility, history replay, and the pinned request effort.
      // Cleanup review (2026-11-07): Remove once the minimum supported Codex release
      // defaults this on and native tests still prove opt-out and unsupported-model
      // compatibility. This is a review date, not a runtime expiry.
      { "features.reasoning_effort_override": true },
      enabled
        ? { ...CODEX_CODE_MODE_THREAD_CONFIG, "features.code_mode_only": codeModeOnly }
        : undefined,
      buildCodexProjectDocThreadConfig(config),
      {
        // OpenClaw owns plugin discovery and installation. Keep Codex's recommendation
        // catalog and install-suggestion tools out of managed prompts without disabling plugins.
        "features.tool_suggest": false,
        "features.recommended_plugins": false,
        // Native goals start autonomous turns; OpenClaw owns both continuation and progress cards.
        "features.goals": false,
        "tools.update_plan.enabled": false,
        ...(!enabled
          ? {
              "features.code_mode": false,
              "features.code_mode_only": false,
              "features.shell_tool": false,
              "features.unified_exec": false,
            }
          : codeModeOnly
            ? { "features.code_mode_only": true }
            : {}),
      },
    ),
    !enabled
      ? "Codex disabled code mode config"
      : codeModeOnly
        ? "Codex code mode only config"
        : "Codex code mode config",
  );
  if (!enabled) {
    // Native patch streaming belongs to the code-mode tool surface.
    delete merged["features.apply_patch_streaming_events"];
    return merged;
  }
  return ensureDirectOnlyToolNamespaces(merged, options.directOnlyToolNamespaces);
}

function hasNativeQuestionOptIn(
  config: JsonObject,
  nativeConfig: CodexConfigReadResponse | undefined,
): boolean {
  return [
    "tools.experimental_request_user_input.enabled",
    "features.default_mode_request_user_input",
  ].some((key) => {
    const authored = readCodexConfigValue(config, key);
    if (authored !== undefined) {
      return authored === true;
    }
    return nativeConfig !== undefined && readCodexAuthoredConfigValue(nativeConfig, key) === true;
  });
}

function ensureDirectOnlyToolNamespaces(
  config: JsonObject,
  requiredNamespaces: readonly string[] | undefined,
): JsonObject {
  if (!requiredNamespaces?.length) {
    return config;
  }
  const feature = expectDefined(config["features.code_mode"], "Codex code mode config");
  const configured: JsonObject = isJsonObject(feature) ? feature : { enabled: feature };
  const namespaces = Array.isArray(configured.direct_only_tool_namespaces)
    ? configured.direct_only_tool_namespaces.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
      )
    : [];
  return {
    ...config,
    // Codex reads this feature table, not a root code_mode table. One override
    // also avoids a boolean/child-path collision in its unordered request map.
    "features.code_mode": {
      ...configured,
      direct_only_tool_namespaces: [...new Set([...namespaces, ...requiredNamespaces])],
    },
  };
}

function resolveDirectOnlyToolNamespaces(
  dynamicTools: readonly CodexDynamicToolSpec[] | undefined,
): string[] {
  return (dynamicTools ?? [])
    .filter(
      (tool) =>
        tool.type === "namespace" && tool.name === CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
    )
    .map((tool) => tool.name);
}

/** Native delegation stays at Codex's own default unless the run is restricted or bounded. */
export function isCodexNativeDelegationDisabledForRun(
  params: CodexThreadConfigurationContext,
  hostSystemAgentActive = isHostScopedAgentToolActive("openclaw"),
  nativeExecutionPolicy?: CodexThreadConfigurationOptions["nativeExecutionPolicy"],
): boolean {
  // Disabling only multi_agent still permits Codex's model-selected or explicit V2 tools.
  return (
    isCodexResponsesOAuthRun(params) ||
    params.delegationCapability === "report_only" ||
    params.delegationCapability === "host_only" ||
    params.requireWorkspaceOnly === true ||
    params.pluginHarnessToolPolicyRestricted === true ||
    nativeExecutionPolicy?.subagentControlScope === "none" ||
    isMessageOnlyCodexSourceReply(params) ||
    (hostSystemAgentActive && isSystemAgentOnlyCodexDynamicToolAllowlist(params.toolsAllow))
  );
}

export function buildCodexRuntimeThreadConfigForRun(
  params: CodexThreadConfigurationContext,
  config: JsonObject | undefined,
  options: {
    nativeCodeModeEnabled?: boolean;
    nativeExecutionPolicy?: CodexThreadConfigurationOptions["nativeExecutionPolicy"];
    nativeProviderWebSearchSupport?: CodexNativeWebSearchSupport;
    nativeCodeModeOnlyEnabled?: boolean;
    directOnlyToolNamespaces?: readonly string[];
    askUserAvailable?: boolean;
    nativeConfig?: CodexConfigReadResponse;
    webSearchAllowed?: boolean;
    appServer?: Pick<CodexAppServerRuntimeOptions, "networkProxy">;
    hostSystemAgentActive?: boolean;
    restrictedToolSurfaceInheritedMcpServerNames?: readonly string[];
    shellEnvironment?: Readonly<Record<string, string>>;
    shellPathPrepend?: readonly string[];
    shellGitConfigParameters?: string;
    disableLoginShell?: boolean;
  } = {},
): JsonObject {
  const ringZeroActive =
    (options.hostSystemAgentActive ?? isHostScopedAgentToolActive("openclaw")) &&
    isSystemAgentOnlyCodexDynamicToolAllowlist(params.toolsAllow);
  const messageOnlySourceReply = isMessageOnlyCodexSourceReply(params);
  const restrictedToolSurface =
    ringZeroActive ||
    messageOnlySourceReply ||
    params.pluginHarnessToolPolicyRestricted === true ||
    params.requireWorkspaceOnly === true;
  const restrictedTurnDisablesProjectDocs =
    ringZeroActive ||
    messageOnlySourceReply ||
    (params.pluginHarnessToolPolicyRestricted && params.disableTools);
  const configMcpServers = config?.mcp_servers;
  if (restrictedToolSurface && configMcpServers !== undefined && !isJsonObject(configMcpServers)) {
    throw new Error("Codex restricted tool surface received invalid thread mcp_servers config");
  }
  const restrictedToolSurfaceMcpServerNames = [
    ...(options.restrictedToolSurfaceInheritedMcpServerNames ?? []),
    ...(isJsonObject(configMcpServers) ? Object.keys(configMcpServers) : []),
  ];
  const webSearchDenied = deniesCodexNativeWebSearch(params.pluginHarnessToolPolicySafeDeniedTools);
  // Codex validates each transport before it applies `enabled`. Preserve the
  // transport here; the deny patch below disables it and attestation proves it stayed inactive.
  const webSearchConfig = resolveCodexWebSearchPlan({
    config: params.config,
    disableTools: params.disableTools,
    nativeToolSurfaceEnabled: isCodexResponsesOAuthRun(params) || options.nativeCodeModeEnabled,
    nativeProviderWebSearchSupport: options.nativeProviderWebSearchSupport,
    webSearchAllowed: webSearchDenied ? false : options.webSearchAllowed,
  }).threadConfig;
  const baseConfig = buildCodexRuntimeThreadConfig(
    mergeCodexThreadConfigs(config, webSearchConfig),
    options,
  );
  const runtimeConfig =
    mergeCodexThreadConfigs(
      baseConfig,
      options.appServer?.networkProxy?.configPatch,
      // Prefer the callable OpenClaw tool unless native questions were explicitly enabled.
      options.askUserAvailable && !hasNativeQuestionOptIn(baseConfig, options.nativeConfig)
        ? { "tools.experimental_request_user_input.enabled": false }
        : undefined,
      isCodexNativeDelegationDisabledForRun(
        params,
        options.hostSystemAgentActive,
        options.nativeExecutionPolicy,
      )
        ? CODEX_DELEGATION_DISABLED_THREAD_CONFIG
        : undefined,
      isCodexResponsesOAuthRun(params)
        ? {
            "features.apps": false,
            "features.plugins": false,
            "features.image_generation": false,
            "features.memories": false,
            "features.skill_search": false,
            "orchestrator.skills.enabled": false,
            "orchestrator.mcp.enabled": false,
            "skills.bundled.enabled": false,
          }
        : undefined,
      buildCodexSafeDenyThreadConfigPatch(params.pluginHarnessToolPolicySafeDeniedTools),
      messageOnlySourceReply ||
        params.pluginHarnessToolPolicyRestricted === true ||
        params.requireWorkspaceOnly === true
        ? buildRestrictedToolConfigPatch(
            restrictedToolSurfaceMcpServerNames,
            Boolean(params.scheduledRuntimeAuthority) &&
              !isCodexResponsesOAuthRun(params) &&
              params.requireWorkspaceOnly !== true,
          )
        : buildCodexRingZeroThreadConfigPatch(
            params,
            options.hostSystemAgentActive,
            restrictedToolSurfaceMcpServerNames,
          ),
      restrictedTurnDisablesProjectDocs ? CODEX_NO_PROJECT_DOCS_CONFIG : undefined,
      params.authoredContextTokenCap === undefined
        ? undefined
        : { model_context_window: params.authoredContextTokenCap },
    ) ?? baseConfig;
  const contextConfig = {
    ...runtimeConfig,
    ...(params.bootstrapContextMode === "lightweight" ? CODEX_NO_PROJECT_DOCS_CONFIG : {}),
  };
  return applyCodexManagedShellEnvironment(
    contextConfig,
    options.shellEnvironment,
    options.disableLoginShell,
    options.shellPathPrepend,
    options.shellGitConfigParameters,
  );
}

export function buildCodexRingZeroThreadConfigPatch(
  params: Pick<AgentHarnessSessionRuntimeParamsV1, "toolsAllow">,
  hostSystemAgentActive = isHostScopedAgentToolActive("openclaw"),
  inheritedMcpServerNames: readonly string[] = [],
): JsonObject | undefined {
  if (!hostSystemAgentActive || !isSystemAgentOnlyCodexDynamicToolAllowlist(params.toolsAllow)) {
    return undefined;
  }
  return {
    ...buildRestrictedToolConfigPatch(inheritedMcpServerNames),
    ...CODEX_NO_PROJECT_DOCS_CONFIG,
  };
}

function buildRestrictedToolConfigPatch(
  inheritedMcpServerNames: readonly string[],
  scheduledAppAuthorityActive = false,
): JsonObject {
  // Restricted turns already send environments: [] and disable native code mode.
  // Remove Codex-owned tool sources here; project-document suppression belongs to
  // ring-zero, message-only, and tool-disabled context policy at the caller.
  const mcpServers = Object.fromEntries(
    [...new Set(inheritedMcpServerNames)].toSorted().map((name) => [name, { enabled: false }]),
  );
  return {
    ...CODEX_RING_ZERO_THREAD_CONFIG,
    ...(scheduledAppAuthorityActive
      ? {
          "features.apps": true,
          "orchestrator.mcp.enabled": true,
        }
      : {}),
    ...(Object.keys(mcpServers).length > 0 ? { mcp_servers: mcpServers } : {}),
  };
}

export async function readCodexInheritedMcpServerNames(
  client: Pick<CodexAppServerClient, "request">,
  cwd: string,
  signal?: AbortSignal,
  effectiveConfig?: CodexConfigReadResponse,
): Promise<string[]> {
  const response = effectiveConfig ?? (await readCodexEffectiveConfig(client, cwd, { signal }));
  if (!Array.isArray(response.layers)) {
    throw new Error("Codex config/read omitted effective config layers");
  }
  for (const layer of response.layers) {
    if (!isJsonObject(layer) || !isJsonObject(layer.name) || typeof layer.name.type !== "string") {
      throw new Error("Codex config/read returned invalid effective config layers");
    }
    if (
      layer.name.type === "legacyManagedConfigTomlFromFile" ||
      layer.name.type === "legacyManagedConfigTomlFromMdm"
    ) {
      const migrationGuidance =
        layer.name.type === "legacyManagedConfigTomlFromFile"
          ? 'migrate /etc/codex/managed_config.toml to /etc/codex/requirements.toml before running restricted or isolated turns. For ChatGPT-only authentication, use allowed_login_methods = ["chatgpt"] in /etc/codex/requirements.toml'
          : 'replace the legacy MDM payload with base64-encoded TOML requirements in the com.openai.codex managed preference requirements_toml_base64 before running restricted or isolated turns. For ChatGPT-only authentication, include allowed_login_methods = ["chatgpt"] in that TOML payload';
      throw new Error(
        `Codex restricted tool surface cannot override config layer ${layer.name.type}; ${migrationGuidance}.`,
      );
    }
    if (!CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(layer.name.type)) {
      throw new Error(
        `Codex restricted tool surface does not recognize config layer ${layer.name.type}`,
      );
    }
  }
  const configuredServers = response.config.mcp_servers;
  if (configuredServers === undefined) {
    return [];
  }
  if (!isJsonObject(configuredServers)) {
    throw new Error("Codex config/read returned invalid mcp_servers");
  }
  return Object.keys(configuredServers).toSorted();
}

export async function assertCodexManagedRequirementsDoNotOverrideToolPolicy(
  client: Pick<CodexAppServerClient, "request">,
  options: {
    restrictedToolSurface: boolean;
    requiredNativeShell?: boolean;
    additionalDeniedFeatures?: readonly string[];
    /** The additional denied features that come from the hidden-subagent depth cap. */
    depthLimitedFeatures?: readonly string[];
    denyWebSearch?: boolean;
    allowedManagedRequirementsFingerprint?: string;
    allowConfiguredManagedHooks?: boolean;
    privateManagedHooksPresent?: boolean;
  },
  signal?: AbortSignal,
): Promise<{ enableManagedHooks: boolean }> {
  const requirements = await readCodexManagedRequirements(client, signal);
  const managedRequirementsFingerprint = buildCodexManagedRequirementsFingerprint(requirements);
  const managedRequirementsMatch =
    options.allowedManagedRequirementsFingerprint !== undefined &&
    managedRequirementsFingerprint === options.allowedManagedRequirementsFingerprint;
  const managedHooksAllowed =
    managedRequirementsMatch || options.allowConfiguredManagedHooks === true;
  if (options.allowedManagedRequirementsFingerprint !== undefined && !managedRequirementsMatch) {
    throw new Error(
      "Codex managed requirements changed since this automation was authorized; reauthorize the automation from a fresh owner turn",
    );
  }
  if (requirements === null) {
    return {
      enableManagedHooks: managedHooksAllowed && options.privateManagedHooksPresent === true,
    };
  }
  let hasManagedHooks = false;
  let requiredHooksEnabled: boolean | undefined;
  if (options.restrictedToolSurface) {
    for (const key of ["hooks", "managedHooks", "managed_hooks"] as const) {
      const hooks = requirements[key];
      if (hooks === undefined || hooks === null) {
        continue;
      }
      if (!isJsonObject(hooks)) {
        throw new Error("Codex configRequirements/read returned invalid managed hooks");
      }
      hasManagedHooks ||= hasNonEmptyJsonValue(hooks);
      if (hasManagedHooks && !managedHooksAllowed) {
        throw new Error("Codex restricted tool surface cannot override managed hooks");
      }
    }
  }
  if (options.restrictedToolSurface || options.denyWebSearch) {
    for (const key of ["allowedWebSearchModes", "allowed_web_search_modes"] as const) {
      const allowedModes = requirements[key];
      if (allowedModes === undefined || allowedModes === null) {
        continue;
      }
      if (!Array.isArray(allowedModes) || allowedModes.some((mode) => typeof mode !== "string")) {
        throw new Error("Codex configRequirements/read returned invalid web search requirements");
      }
      if (allowedModes.length > 0 && !allowedModes.includes("disabled")) {
        const recovery = joinCodexRecoverySteps(
          options.restrictedToolSurface && "select an agent tool policy that allows web_search",
          options.denyWebSearch === true && "remove web_search from this agent's tools.deny",
        );
        throw new Error(
          `Codex tool policy cannot override required web_search modes: managed requirements set allowedWebSearchModes without "disabled". Ask your administrator to allow "disabled", or ${recovery}; no turn was started.`,
        );
      }
    }
  }
  const additionalDeniedFeatures = new Set(options.additionalDeniedFeatures);
  const depthLimitedFeatures = new Set(options.depthLimitedFeatures);
  for (const key of ["featureRequirements", "feature_requirements"] as const) {
    const featureRequirements = requirements[key];
    if (featureRequirements === undefined || featureRequirements === null) {
      continue;
    }
    if (!isJsonObject(featureRequirements)) {
      throw new Error("Codex configRequirements/read returned invalid feature requirements");
    }
    for (const [feature, enabled] of Object.entries(featureRequirements)) {
      if (typeof enabled !== "boolean") {
        throw new Error("Codex configRequirements/read returned invalid feature requirements");
      }
      const canonicalFeature = CODEX_RING_ZERO_RESTRICTED_FEATURE_ALIASES.get(feature) ?? feature;
      if (options.requiredNativeShell && canonicalFeature === "shell_tool" && !enabled) {
        throw new Error(
          "Codex native code mode requires shell_tool, but managed requirements disable it. Ask your administrator to allow the shell, or select a tool policy that disables native code mode; no automation authority was captured.",
        );
      }
      const deniedBySurface =
        options.restrictedToolSurface && CODEX_RING_ZERO_RESTRICTED_FEATURES.has(canonicalFeature);
      const deniedByAgent = additionalDeniedFeatures.has(canonicalFeature);
      if (canonicalFeature === "hooks" && managedHooksAllowed) {
        requiredHooksEnabled = enabled;
        continue;
      }
      if (enabled && (deniedBySurface || deniedByAgent)) {
        const recovery = joinCodexRecoverySteps(
          deniedBySurface && "select an agent tool policy that allows this feature",
          deniedByAgent &&
            describeCodexDeniedFeatureRecovery(canonicalFeature, depthLimitedFeatures),
        );
        throw new Error(
          `Codex tool policy cannot override required feature ${feature}: managed requirements pin features.${feature} on. Ask your administrator to allow disabling features.${feature}, or ${recovery}; no turn was started.`,
        );
      }
    }
  }
  return {
    enableManagedHooks:
      managedHooksAllowed &&
      requiredHooksEnabled !== false &&
      (hasManagedHooks ||
        options.privateManagedHooksPresent === true ||
        requiredHooksEnabled === true),
  };
}

/** Hashes the exact managed requirements without retaining their hook commands or policy details. */
function buildCodexManagedRequirementsFingerprint(requirements: JsonObject | null): string {
  const fingerprint = fingerprintJsonObject({ version: 1, requirements });
  return crypto.createHash("sha256").update(fingerprint).digest("hex");
}

/** Reads and fingerprints the exact managed requirements active on this app-server. */
export async function readCodexManagedRequirementsFingerprint(
  client: Pick<CodexAppServerClient, "request">,
  signal?: AbortSignal,
): Promise<string> {
  return buildCodexManagedRequirementsFingerprint(
    await readCodexManagedRequirements(client, signal),
  );
}

async function readCodexManagedRequirements(
  client: Pick<CodexAppServerClient, "request">,
  signal?: AbortSignal,
): Promise<JsonObject | null> {
  const response: CodexConfigRequirementsReadResponse = await client.request(
    "configRequirements/read",
    undefined,
    { signal },
  );
  if (!isJsonObject(response) || !Object.hasOwn(response, "requirements")) {
    throw new Error("Codex configRequirements/read returned an invalid response");
  }
  if (response.requirements !== null && !isJsonObject(response.requirements)) {
    throw new Error("Codex configRequirements/read returned invalid requirements");
  }
  return response.requirements;
}

export { attestCodexRestrictedToolSurfaceMcpServersDisabled } from "./thread-mcp-attestation.js";

function hasNonEmptyJsonValue(value: JsonValue): boolean {
  if (value === null || value === false || value === "") {
    return false;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.values(value).some(hasNonEmptyJsonValue);
  }
  return true;
}

export function resolveCodexThreadApprovalsReviewer(
  appServer: CodexAppServerRuntimeOptions,
  config?: JsonObject,
): CodexAppServerRuntimeOptions["approvalsReviewer"] {
  return config?.approvals_reviewer === "user" ? "user" : appServer.approvalsReviewer;
}

export function codexThreadSandboxOrPermissions(
  appServer: Pick<CodexAppServerRuntimeOptions, "networkProxy" | "sandbox">,
): Pick<CodexThreadStartParams, "sandbox"> {
  if (appServer.networkProxy) {
    return {};
  }
  return { sandbox: appServer.sandbox };
}
