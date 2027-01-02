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
import type { ToolGrantOptions } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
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
    agentId: params.agentId,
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
  Partial<Pick<EmbeddedRunAttemptParams, "workspaceDir">> &
  ToolGrantOptions;

const CODEX_RUNTIME_GUIDANCE = [
  "## Codex Runtime",
  "Commentary is the progress channel. The final message ends your turn and must stand alone, including every answer the user is still waiting for.",
  "Viewing an image doesn't share it. Attach requested files with `media` on a `message` send or with `MEDIA:<path>` on its own line in an automatically delivered reply.",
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

export function buildCodexToolResultGuidance(tools: readonly CodexDynamicToolSpec[]): string {
  const names = listDynamicToolNames(
    tools.filter(
      (spec) =>
        spec.type !== "namespace" || spec.name !== CODEX_OPENCLAW_DIRECT_DYNAMIC_TOOL_NAMESPACE,
    ),
  );
  return joinPresentSections(
    names.includes("read")
      ? "In Codex Code Mode, a text file read returns a plain string. Use it directly."
      : undefined,
    names.includes("memory_search")
      ? "In Codex Code Mode, a complete, successful memory_search reply is a JSON string. Use JSON.parse(result).results for matches. If the text is truncated, repeat the search with a narrower query or lower maxResults and parse the complete reply."
      : undefined,
  );
}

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
  // Native exec runs JavaScript. Only an actual dynamic shell tool should
  // enable OpenClaw's shell guidance; native instructions are added below.
  const toolNames = listDynamicToolNames(options.dynamicTools);
  const promptPlan =
    options.preparedRuntimePrompt && Object.hasOwn(options.preparedRuntimePrompt, "prompt")
      ? options.preparedRuntimePrompt
      : (params.runtimePlan ??
        (options.nativeModelProvider
          ? buildAgentRuntimePlan({
              config: params.config,
              agentId: params.agentId,
              workspaceDir: params.workspaceDir,
              provider: options.nativeModelProvider,
              modelId: params.modelId,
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
          ...(nativeToolsEnabled && !toolNames.includes("exec")
            ? [
                "Before remote work, verify the target is not this Gateway. Follow normal approvals. When available, the `openclaw` control tool targets only this Gateway. Local Gateway setup does not block remote work.",
              ]
            : []),
        ].join("\n"),
  );
}

export function hasAuthoredCodexBaseInstructions(
  options: Pick<CodexThreadConfigurationOptions, "config" | "nativeConfig">,
): boolean {
  return ["model_instructions_file", "instructions"].some((key) =>
    [options.config, options.nativeConfig?.config].some(
      (config) => config !== undefined && typeof readCodexConfigValue(config, key) === "string",
    ),
  );
}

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
  const cost = (parts: Iterable<string>) => {
    let total = 0;
    for (const part of parts) {
      total += Buffer.byteLength(part, "utf8") + 2;
    }
    return total;
  };
  const budget =
    MAX_DEFERRED_TOOL_DIRECTORY_BYTES +
    1 -
    Buffer.byteLength(DEFERRED_TOOL_DIRECTORY_PREFIX, "utf8");
  const allNames = [...groups.values()].flatMap((names) => Array.from(names));
  if (cost(allNames) <= budget) {
    return renderLine(allNames);
  }
  const core = groups.get(DEFERRED_TOOL_CORE_GROUP_KEY);
  const servers = [...groups]
    .filter(([group]) => group !== DEFERRED_TOOL_CORE_GROUP_KEY)
    .toSorted(([left], [right]) => compare(left, right))
    .map(([group, names]) => ({ group, names, label: `${group} (${names.size} tools)` }));
  let labelCost = 0;
  let labelTools = 0;
  const prefixes = [{ labelCost, labelTools }];
  for (const server of servers) {
    labelCost += cost([server.label]);
    labelTools += server.names.size;
    prefixes.push({ labelCost, labelTools });
  }
  const tail = (shown: number) =>
    shown < servers.length
      ? `${servers.length - shown} more groups (${labelTools - (prefixes[shown]?.labelTools ?? 0)} tools)`
      : undefined;
  const fit = (coreParts: string[]) => {
    const coreCost = cost(coreParts);
    const used = (shown: number) => {
      const tailText = tail(shown);
      return coreCost + (prefixes[shown]?.labelCost ?? 0) + (tailText ? cost([tailText]) : 0);
    };
    let shown = servers.length;
    while (shown > 0 && used(shown) > budget) {
      shown -= 1;
    }
    return { coreParts, shown, total: used(shown) };
  };
  let layout = fit(core ? [...core] : []);
  if (core && layout.total > budget) {
    layout = fit([`${DEFERRED_TOOL_CORE_GROUP} (${core.size} tools)`]);
  }
  const shownServers = servers.slice(0, layout.shown);
  const expanded = new Set<(typeof servers)[number]>();
  let total = layout.total;
  for (const server of shownServers.toSorted(
    (left, right) => left.names.size - right.names.size || compare(left.group, right.group),
  )) {
    const growth = cost(server.names) - cost([server.label]);
    if (total + growth <= budget) {
      total += growth;
      expanded.add(server);
    }
  }
  return renderLine(
    [
      ...layout.coreParts,
      ...shownServers.flatMap((server) =>
        expanded.has(server) ? Array.from(server.names) : [server.label],
      ),
    ],
    tail(layout.shown),
  );
}

export function buildDeveloperInstructions(
  params: CodexThreadPromptContext,
  options: {
    dynamicTools?: readonly CodexDynamicToolSpec[];
    nativeCodeModeEnabled?: boolean;
    nativeCodeModeOnlyEnabled?: boolean;
    hostSystemAgentActive?: boolean;
    omitConversationTurnContext?: boolean;
  } = {},
): string {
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
      if (tool.deferLoading === true && name) {
        const groupKey = deferredToolGroup(name);
        const group = deferredToolGroups.get(groupKey) ?? new Set<string>();
        deferredToolGroups.set(groupKey, group.add(qualifiedName));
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
  const spawnSchema = asOptionalRecord(sessionsSpawnTool?.parameters);
  const spawnProperties = asOptionalRecord(spawnSchema?.properties);
  const workerPlacement =
    spawnSchema?.additionalProperties === false &&
    spawnProperties !== undefined &&
    Object.hasOwn(spawnProperties, "task") &&
    !Object.hasOwn(spawnProperties, "visible") &&
    !Object.hasOwn(spawnProperties, "runtime");
  const spawnRuntime = asOptionalRecord(spawnProperties?.runtime);
  const managedDelegationTool = sessionsSpawnTool
    ? !spawnProperties || !Object.hasOwn(spawnProperties, "runtime")
      ? `\`${sessionsSpawnTool.name}\``
      : Array.isArray(spawnRuntime?.enum) && spawnRuntime.enum.includes("subagent")
        ? `\`${sessionsSpawnTool.name}\` with \`runtime="subagent"\``
        : undefined
    : undefined;
  const policyInDeveloperCarrier =
    params.promptMode === "none" || isCodexRingZeroThread(params, options.hostSystemAgentActive);
  const delegationGuidanceAvailable =
    params.disableTools !== true &&
    (params.exactToolGrant?.allow ?? params.toolsAllow)?.length !== 0 &&
    params.delegationCapability !== "report_only" &&
    !isMessageOnlyCodexSourceReply(params);
  const deferredToolDiscoveryGuidance = (
    options.nativeCodeModeEnabled === true ? deferredToolGroups.size > 0 : toolNames.size > 0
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
    deferredToolGroups.size > 0 ? renderDeferredToolDirectory(deferredToolGroups) : undefined,
    deferredToolDiscoveryGuidance,
    policyInDeveloperCarrier ? listToolPromptGuidance(toolNames.keys()).join("\n\n") : undefined,
    delegationGuidanceAvailable
      ? buildDelegationGuidanceSection({
          mode: resolveMainSessionDelegationMode({
            config: params.config,
            agentId: params.agentId,
            sessionKey: params.sessionKey,
          }),
          isMinimal: params.promptMode === "minimal" || params.promptMode === "none",
          workerPlacement,
          hiddenDelegationTool:
            sessionsSpawnTool && !workerPlacement
              ? (managedDelegationTool ?? `\`${sessionsSpawnTool.name}\``)
              : "",
          hasVisibleSessionSpawn: hasSessionsSpawn,
          sessionsSpawnToolName: sessionsSpawnTool?.name,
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
