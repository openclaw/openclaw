import {
  buildAgentHarnessBasePrompt,
  buildAgentRuntimePlan,
  buildCredentialSafetyPrompt,
  buildDelegationGuidanceSection,
  buildUiPresentationPrompt,
  isHostScopedAgentToolActive,
  listToolPromptGuidance,
  resolveMainSessionDelegationMode,
  type EmbeddedRunAttemptParamsV2 as EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { listRegisteredPluginAgentPromptGuidance } from "openclaw/plugin-sdk/plugin-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { readCodexConfigValue } from "./config-layer-policy.js";
import { joinPresentSections, renderCodexThreadPolicy } from "./developer-instruction-sections.js";
import {
  isMessageOnlyCodexSourceReply,
  isSystemAgentOnlyCodexDynamicToolAllowlist,
} from "./dynamic-tool-profile.js";
import {
  CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
  isJsonObject,
  type JsonObject,
  type CodexDynamicToolSpec,
} from "./protocol.js";
import type {
  CodexThreadConfigurationOptions,
  PreparedCodexThreadPrompt,
} from "./thread-configuration-options.js";

/** Native selection owns the profile; an existing host prompt retains its provider policy. */
export function prepareCodexThreadPrompt(
  params: CodexThreadPromptContext,
  identity: { provider: string; modelId: string },
): PreparedCodexThreadPrompt {
  const runtimePlan = params.runtimePlan;
  const existing = runtimePlan?.modelProfile;
  if (
    runtimePlan &&
    existing?.resolved.context.providerId === identity.provider &&
    existing.resolved.context.canonicalModelId === identity.modelId &&
    existing.resolved.context.runtime === "codex"
  ) {
    return Object.freeze({ modelProfile: existing, prompt: runtimePlan.prompt });
  }
  const plan = buildAgentRuntimePlan({
    config: params.config,
    workspaceDir: params.workspaceDir,
    provider: identity.provider,
    modelId: identity.modelId,
    model: { id: identity.modelId },
    harnessId: "codex",
    harnessRuntime: "codex",
  });
  return Object.freeze({
    modelProfile: plan.modelProfile,
    prompt: params.runtimePlan?.prompt ?? plan.prompt,
  });
}

export type CodexThreadPromptContext = Pick<
  EmbeddedRunAttemptParams,
  | "config"
  | "agentId"
  | "sessionKey"
  | "modelId"
  | "disableTools"
  | "disableMessageTool"
  | "delegationCapability"
  | "pluginHarnessToolPolicyRestricted"
  | "pluginHarnessToolPolicySafeDeniedTools"
  | "requireWorkspaceOnly"
  | "toolsAllow"
  | "sourceReplyDeliveryMode"
  | "promptMode"
  | "extraSystemPrompt"
  | "extraSystemPromptTurnContext"
  | "gitCoauthorPrompt"
  | "runtimePlan"
> &
  Partial<Pick<EmbeddedRunAttemptParams, "workspaceDir">>;

// Obligations of Codex's model prompt that outlive it: its channels, steering, compaction,
// and native tools still exist when OpenClaw's base prompt replaces that text.
const CODEX_RUNTIME_GUIDANCE = [
  "## Codex Runtime",
  "Commentary is the progress channel. The final message ends your turn and must stand alone, including every answer the user is still waiting for.",
  "A user message that arrives during work steers the active task: apply corrections, answer briefly, and continue unless they cancel or replace it.",
  "Automatic compaction does not end a task: continue from the summary without restarting finished work or repeating delivered updates.",
];

const CODEX_CODE_MODE_READ_GUIDANCE =
  "Search with `rg` or `rg --files` when available. Batch independent reads in one `functions.exec` with `Promise.allSettled`; keep dependent, mutating, or approval-gated steps sequential.";

const CODEX_NATIVE_TOOL_GUIDANCE = [
  "Shell command text is code: `JSON.stringify()` is not shell escaping, and backticks or `$()` in `cmd` still execute. Never repurpose `$HOME` or `$CODEX_HOME`.",
  "If automatic approval review rejects an action you cannot complete more safely, name the action and the stated reason.",
  "Connected app tools are exposed directly or load through `tool_search`; app mentions look like `[$app-name](app://connector_id)`. Plugins are not invoked directly: use their skills, apps, and `mcp__server__tool` tools.",
];

/** Ring-zero threads pin empty base instructions, so their policy stays in the developer carrier. */
function isCodexRingZeroThread(
  params: Pick<CodexThreadPromptContext, "toolsAllow">,
  hostSystemAgentActive?: boolean,
): boolean {
  return (
    (hostSystemAgentActive ?? isHostScopedAgentToolActive("openclaw")) &&
    isSystemAgentOnlyCodexDynamicToolAllowlist(params.toolsAllow)
  );
}

function listDynamicToolNames(dynamicTools: readonly CodexDynamicToolSpec[] | undefined) {
  return (dynamicTools ?? [])
    .flatMap((spec) => (spec.type === "namespace" ? spec.tools : [spec]))
    .map((tool) => tool.name.trim())
    .filter(Boolean);
}

/**
 * Replaces Codex's model prompt with the regular OpenClaw policy. Codex pins this text in
 * the rollout, so it renders from thread-stable facts only: the thread fingerprint
 * covers it, and a changed render reaches an existing thread on its next cold resume.
 */
function buildCodexBaseInstructions(
  params: CodexThreadPromptContext,
  options: {
    dynamicTools?: readonly CodexDynamicToolSpec[];
    config?: JsonObject;
    nativeCodeModeEnabled?: boolean;
    nativeModelProvider?: string;
    preparedRuntimePrompt?: PreparedCodexThreadPrompt;
  } = {},
): string {
  const nativeToolsEnabled = options.nativeCodeModeEnabled !== false;
  const feature = options.config?.["features.code_mode"];
  const codeModeEnabled =
    nativeToolsEnabled &&
    feature !== false &&
    !(isJsonObject(feature) && feature.enabled === false);
  const promptMode = params.promptMode ?? "full";
  const toolNames = [
    ...listDynamicToolNames(options.dynamicTools),
    ...(codeModeEnabled ? ["exec"] : []),
  ];
  // Supervision strips the outer plan because auth and routing stay native. Only this prompt
  // resolver is used here, so the thread's provider owns its guidance as a regular run's does.
  const promptPlan =
    options.preparedRuntimePrompt && Object.hasOwn(options.preparedRuntimePrompt, "prompt")
      ? options.preparedRuntimePrompt
      : (params.runtimePlan ??
        (options.nativeModelProvider
          ? buildAgentRuntimePlan({
              config: params.config,
              workspaceDir: params.workspaceDir,
              provider: options.nativeModelProvider,
              modelId: params.modelId,
              // This provisional/standalone render cannot attest to native selection.
              modelProfile: undefined,
            })
          : undefined));
  return joinPresentSections(
    buildAgentHarnessBasePrompt({
      config: params.config,
      toolNames,
      promptMode,
      promptContribution: promptPlan?.prompt?.resolveSystemPromptContribution(
        {
          config: params.config,
          provider: promptPlan.prompt.provider,
          modelId: params.modelId,
          promptMode,
          agentId: params.agentId,
        },
        options.preparedRuntimePrompt
          ? { modelProfile: options.preparedRuntimePrompt.modelProfile }
          : undefined,
      ),
      nativeCommandGuidanceLines: listRegisteredPluginAgentPromptGuidance({
        surface: "codex_app_server",
        includeLegacyGlobalGuidance: false,
      }),
    }),
    promptMode === "none"
      ? undefined
      : [
          ...CODEX_RUNTIME_GUIDANCE,
          ...(codeModeEnabled ? [CODEX_CODE_MODE_READ_GUIDANCE] : []),
          ...(nativeToolsEnabled ? CODEX_NATIVE_TOOL_GUIDANCE : []),
        ].join("\n"),
  );
}

// Neither key has a Codex default, so a string in the effective config is authored.
export function hasAuthoredCodexBaseInstructions(
  options: Pick<CodexThreadConfigurationOptions, "config" | "nativeConfig">,
): boolean {
  return ["model_instructions_file", "instructions"].some((key) =>
    [options.config, options.nativeConfig?.config].some(
      (config) => config !== undefined && typeof readCodexConfigValue(config, key) === "string",
    ),
  );
}

/**
 * OpenClaw's rendered base, whichever carrier holds it. Ring-zero threads have none, and
 * neither do threads whose before_prompt_build `systemPrompt` replaced OpenClaw's policy.
 */
export function resolveCodexOpenClawBaseInstructions(
  params: CodexThreadPromptContext,
  options: Pick<
    CodexThreadConfigurationOptions,
    | "dynamicTools"
    | "config"
    | "nativeCodeModeEnabled"
    | "nativeModelProvider"
    | "preparedRuntimePrompt"
    | "hostSystemAgentActive"
    | "systemPromptReplaced"
  >,
): string | undefined {
  return options.systemPromptReplaced ||
    isCodexRingZeroThread(params, options.hostSystemAgentActive)
    ? undefined
    : buildCodexBaseInstructions(params, options);
}

/**
 * A request base outranks `model_instructions_file` and `instructions`
 * (codex-rs/core/src/config/mod.rs), so with either authored OpenClaw omits the base and
 * carries its policy ahead of the developer instructions. Start and resume place it alike,
 * keeping warm reuse and fork snapshots consistent with the creation request.
 *
 * A replaced system prompt replaces the base too: an explicit empty base outranks the
 * rollout's saved one on a cold resume (codex-rs/core/src/session/mod.rs, base priority
 * order), so an existing thread drops OpenClaw's base in place. A loaded thread ignores
 * the override; the base is part of the configuration fingerprint, so the change takes the
 * cold-resume path. An authored base stays the operator's.
 */
export function placeCodexBaseInstructions(
  params: CodexThreadPromptContext,
  options: CodexThreadConfigurationOptions,
  developerInstructions: string,
  ringZero: { baseInstructions?: string },
): { baseInstructions?: string; developerInstructions: string } {
  if (isCodexRingZeroThread(params, options.hostSystemAgentActive)) {
    return { ...ringZero, developerInstructions: renderCodexThreadPolicy(developerInstructions) };
  }
  const baseInstructions = resolveCodexOpenClawBaseInstructions(params, options);
  if (hasAuthoredCodexBaseInstructions(options)) {
    return {
      developerInstructions: renderCodexThreadPolicy(baseInstructions, developerInstructions),
    };
  }
  return {
    baseInstructions: baseInstructions ?? "",
    developerInstructions: renderCodexThreadPolicy(developerInstructions),
  };
}

/** Move only the exact section annotated by its producer; later policy additions survive. */
export function splitCodexExtraSystemPrompt(
  params: Pick<CodexThreadPromptContext, "extraSystemPrompt" | "extraSystemPromptTurnContext">,
) {
  const prompt = params.extraSystemPrompt;
  const context = params.extraSystemPromptTurnContext;
  if (!prompt || !context?.text || !Number.isInteger(context.start) || context.start < 0) {
    return { persistent: prompt, turn: undefined };
  }
  const end = context.start + context.text.length;
  if (
    prompt.slice(context.start, end) !== context.text ||
    (context.start > 0 && prompt.slice(context.start - 2, context.start) !== "\n\n") ||
    (end < prompt.length && prompt.slice(end, end + 2) !== "\n\n")
  ) {
    return { persistent: prompt, turn: undefined };
  }
  return {
    persistent:
      context.start === 0
        ? prompt.slice(end === prompt.length ? end : end + 2)
        : prompt.slice(0, context.start - 2) + prompt.slice(end),
    turn: context.text,
  };
}

/** Complete current snapshot for the existing parent-local inference relay. */
export function buildCodexConversationTurnInstructions(
  params: Pick<CodexThreadPromptContext, "extraSystemPrompt" | "extraSystemPromptTurnContext">,
  availableDynamicTools: readonly CodexDynamicToolSpec[],
): string {
  const availableNames = availableDynamicTools.flatMap((spec) =>
    spec.type === "namespace" ? spec.tools.map((tool) => `${spec.name}.${tool.name}`) : [spec.name],
  );
  return [
    "## OpenClaw conversation instructions",
    "Instructions in the following conversation_instructions block supersede earlier versions of this block delivered as developer instructions.",
    "<conversation_instructions>",
    splitCodexExtraSystemPrompt(params).turn ??
      "No additional conversation instructions for this turn.",
    "### Tool Bindings",
    `Current OpenClaw tool bindings for this turn (accepted declarations alone do not grant execution): ${availableNames.length ? availableNames.toSorted().join(", ") : "none"}.`,
    "</conversation_instructions>",
  ].join("\n\n");
}

const MAX_DEFERRED_TOOL_DIRECTORY_BYTES = 4_096;
const DEFERRED_TOOL_DIRECTORY_PREFIX = "Deferred searchable OpenClaw dynamic tools available: ";
const DEFERRED_TOOL_CORE_GROUP = "openclaw";
const DEFERRED_TOOL_CORE_GROUP_KEY = "\x00core";
const MCP_TOOL_NAME_SEPARATOR = "__";

function deferredToolGroup(name: string): string {
  const separator = name.indexOf(MCP_TOOL_NAME_SEPARATOR);
  return separator > 0 ? name.slice(0, separator) : DEFERRED_TOOL_CORE_GROUP_KEY;
}

function renderDeferredToolDirectory(groups: ReadonlyMap<string, ReadonlySet<string>>): string {
  const compare = (left: string, right: string) => left.localeCompare(right);
  const renderLine = (parts: string[], tail?: string) =>
    `${DEFERRED_TOOL_DIRECTORY_PREFIX}${[...parts.toSorted(compare), ...(tail ? [tail] : [])].join(", ")}.`;
  const coreFirst = (left: string, right: string) =>
    Number(right === DEFERRED_TOOL_CORE_GROUP_KEY) - Number(left === DEFERRED_TOOL_CORE_GROUP_KEY);
  const fits = (line: string) =>
    Buffer.byteLength(line, "utf8") <= MAX_DEFERRED_TOOL_DIRECTORY_BYTES;
  const full = renderLine([...groups.values()].flatMap((names) => Array.from(names)));
  if (fits(full)) {
    return full;
  }
  const ordered = [...groups.entries()].toSorted(
    (left, right) => coreFirst(left[0], right[0]) || compare(left[0], right[0]),
  );
  const expanded = new Set<string>();
  const renderCollapsed = (hidden: number) => {
    const parts = ordered
      .slice(0, ordered.length - hidden)
      .flatMap(([group, names]) =>
        expanded.has(group)
          ? Array.from(names)
          : [
              `${group === DEFERRED_TOOL_CORE_GROUP_KEY ? DEFERRED_TOOL_CORE_GROUP : group} (${names.size} tools)`,
            ],
      );
    const hiddenTools = ordered
      .slice(ordered.length - hidden)
      .reduce((total, [, names]) => total + names.size, 0);
    return renderLine(
      parts,
      hidden > 0 ? `${hidden} more groups (${hiddenTools} tools)` : undefined,
    );
  };
  const bySize = ordered.toSorted(
    (left, right) =>
      coreFirst(left[0], right[0]) || left[1].size - right[1].size || compare(left[0], right[0]),
  );
  for (const [group] of bySize) {
    expanded.add(group);
    if (!fits(renderCollapsed(0))) {
      expanded.delete(group);
      break;
    }
  }
  if (groups.has(DEFERRED_TOOL_CORE_GROUP_KEY) && !expanded.has(DEFERRED_TOOL_CORE_GROUP_KEY)) {
    expanded.add(DEFERRED_TOOL_CORE_GROUP_KEY);
    for (let hidden = 1; hidden < ordered.length; hidden += 1) {
      const line = renderCollapsed(hidden);
      if (fits(line)) {
        return line;
      }
    }
    expanded.delete(DEFERRED_TOOL_CORE_GROUP_KEY);
  }
  for (let hidden = 0; hidden < ordered.length; hidden += 1) {
    const line = renderCollapsed(hidden);
    if (fits(line)) {
      return line;
    }
  }
  return renderCollapsed(ordered.length);
}

export function buildDeveloperInstructions(
  params: CodexThreadPromptContext,
  options: {
    dynamicTools?: readonly CodexDynamicToolSpec[];
    nativeCodeModeEnabled?: boolean;
    nativeCodeModeOnlyEnabled?: boolean;
    hostSystemAgentActive?: boolean;
    /** The lifecycle must select a compaction-safe carrier before omitting this context. */
    omitConversationTurnContext?: boolean;
  } = {},
): string {
  const deferredToolNames = new Set<string>();
  const deferredToolGroups = new Map<string, Set<string>>();
  const toolNames = new Map<string, string>();
  let messageTool: Parameters<typeof buildUiPresentationPrompt>[0]["messageTool"];
  let sessionsSpawnTool: { name: string; parameters: unknown } | undefined;
  let hasSessionsYield = false;
  let hasSeenDirectNamespace = false;
  for (const spec of options.dynamicTools ?? []) {
    const isDirectNamespace =
      spec.type === "namespace" &&
      !hasSeenDirectNamespace &&
      spec.name.trim() === CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE;
    if (isDirectNamespace) {
      hasSeenDirectNamespace = true;
    }
    for (const tool of spec.type === "namespace" ? spec.tools : [spec]) {
      const name = tool.name.trim();
      const qualifiedName = spec.type === "namespace" ? `${spec.name}.${name}` : name;
      if (tool.deferLoading === true && name && !deferredToolNames.has(qualifiedName)) {
        deferredToolNames.add(qualifiedName);
        const groupKey = deferredToolGroup(name);
        let group = deferredToolGroups.get(groupKey);
        if (!group) {
          group = new Set<string>();
          deferredToolGroups.set(groupKey, group);
        }
        group.add(qualifiedName);
      }
      if (!toolNames.has(name)) {
        toolNames.set(name, qualifiedName);
      }
      if (name === "message") {
        messageTool ??= { name: qualifiedName, parameters: tool.inputSchema };
      }
      if (name === "sessions_spawn") {
        sessionsSpawnTool ??= { name: qualifiedName, parameters: tool.inputSchema };
      }
      hasSessionsYield ||= isDirectNamespace && name === "sessions_yield";
    }
  }
  const hasSessionsSpawn = toolNames.has("sessions_spawn");
  const spawnProperties = asOptionalRecord(
    asOptionalRecord(sessionsSpawnTool?.parameters)?.properties,
  );
  const spawnRuntime = asOptionalRecord(spawnProperties?.runtime);
  // Placed workers omit the runtime selector; ordinary sessions advertise its
  // allowed values. Do not instruct the model to pass an unsupported selector.
  const managedDelegationTool = sessionsSpawnTool
    ? !spawnProperties || !Object.hasOwn(spawnProperties, "runtime")
      ? `\`${sessionsSpawnTool.name}\``
      : Array.isArray(spawnRuntime?.enum) && spawnRuntime.enum.includes("subagent")
        ? `\`${sessionsSpawnTool.name}\` with \`runtime="subagent"\``
        : undefined
    : undefined;
  // The base prompt owns this policy unless it is empty (ring zero) or identity-only (none).
  const policyInDeveloperCarrier =
    params.promptMode === "none" || isCodexRingZeroThread(params, options.hostSystemAgentActive);
  const delegationGuidanceAvailable =
    params.disableTools !== true &&
    params.toolsAllow?.length !== 0 &&
    params.delegationCapability !== "report_only" &&
    !isMessageOnlyCodexSourceReply(params);
  const deferredToolDiscoveryGuidance = (
    options.nativeCodeModeEnabled === true ? deferredToolNames.size > 0 : toolNames.size > 0
  )
    ? options.nativeCodeModeEnabled === true
      ? options.nativeCodeModeOnlyEnabled === true
        ? "Deferred tools may be absent from the direct tool list. Use Codex's native JavaScript `exec` to filter `ALL_TOOLS` by name and description, then invoke the matching entry through `tools`. `ALL_TOOLS` and `tools` are JavaScript globals, not shell environment variables. OpenClaw shell command tools are separate from this JavaScript runner. Call directly listed tools by their exact qualified names."
        : "Call directly listed tools by their exact qualified names. Use `tool_search` for deferred tools when it is directly callable. Otherwise use Codex's native JavaScript `exec` to filter `ALL_TOOLS` and invoke the matching entry through `tools`. `ALL_TOOLS` and `tools` are JavaScript globals, not shell environment variables. OpenClaw shell command tools are separate from this JavaScript runner. Do not repeat a completed call to retrieve a result you already have."
      : "Call the supplied OpenClaw tools by their exact qualified names. Shell command tools execute operating-system commands, not JavaScript tool discovery."
    : undefined;
  const sections = [
    policyInDeveloperCarrier
      ? "You are a personal agent running inside OpenClaw. OpenClaw has dynamic tools for OpenClaw-owned messaging, cron, sessions, media, gateway, and nodes."
      : "OpenClaw has dynamic tools for OpenClaw-owned messaging, cron, sessions, media, gateway, and nodes.",
    deferredToolNames.size > 0 ? renderDeferredToolDirectory(deferredToolGroups) : undefined,
    deferredToolDiscoveryGuidance,
    policyInDeveloperCarrier ? listToolPromptGuidance(toolNames.keys()).join("\n\n") : undefined,
    delegationGuidanceAvailable
      ? buildDelegationGuidanceSection({
          mode: resolveMainSessionDelegationMode({
            config: params.config,
            agentId: params.agentId,
            sessionKey: params.sessionKey,
          }),
          // Subagent/none prompt modes stay lean and must not be told to delegate further.
          isMinimal: params.promptMode === "minimal" || params.promptMode === "none",
          hiddenDelegationTool: sessionsSpawnTool
            ? (managedDelegationTool ?? `\`${sessionsSpawnTool.name}\``)
            : "",
          hasVisibleSessionSpawn: hasSessionsSpawn,
          hasSessionsYield,
          hasSubagentsList: toolNames.has("subagents"),
          hasSessionsSend: toolNames.has("sessions_send"),
          sessionsCreateToolName: toolNames.get("sessions_create"),
          suggestTaskToolName: toolNames.get("suggest_task"),
        }).join("\n")
      : undefined,
    params.disableTools !== true && params.promptMode !== "minimal" && params.promptMode !== "none"
      ? buildUiPresentationPrompt({
          screenToolName: toolNames.get("screen"),
          showWidgetToolName: toolNames.get("show_widget"),
          dashboardToolName: toolNames.get("dashboard"),
          portalToolName: toolNames.get("portal"),
          messageTool,
        })
      : undefined,
    policyInDeveloperCarrier
      ? buildCredentialSafetyPrompt({
          controlToolsAvailable:
            params.disableTools !== true && (toolNames.has("openclaw") || toolNames.has("gateway")),
        })
      : undefined,
    policyInDeveloperCarrier
      ? listRegisteredPluginAgentPromptGuidance({
          surface: "codex_app_server",
          includeLegacyGlobalGuidance: false,
        }).join("\n")
      : undefined,
    params.gitCoauthorPrompt,
    options.omitConversationTurnContext
      ? splitCodexExtraSystemPrompt(params).persistent
      : params.extraSystemPrompt,
  ];
  return sections.filter((section) => section?.trim()).join("\n\n");
}
