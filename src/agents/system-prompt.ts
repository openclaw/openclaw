import {
  normalizePromptCapabilityIds,
  SYSTEM_PROMPT_CACHE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
  SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END,
} from "@openclaw/ai/internal/shared";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import {
  normalizeStringEntries,
  normalizeStringEntriesLower,
  normalizeUniqueStringEntries,
} from "@openclaw/normalization-core/string-normalization";
import type { SourceReplyDeliveryMode } from "../auto-reply/get-reply-options.types.js";
import type { ReasoningLevel } from "../auto-reply/thinking.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import { normalizeChatType } from "../channels/chat-type.js";
import { CHANNEL_IDS } from "../channels/ids.js";
import type { SubagentDelegationMode } from "../config/types.agent-defaults.js";
import type { MemoryCitationsMode } from "../config/types.memory.js";
import { LruCache } from "../infra/lru-cache.js";
import { resolveIdentityPathViaExistingAncestorSync as canonicalPath } from "../infra/path-existence.js";
import { isPathInside } from "../infra/path-guards.js";
import { isOpenClawMainPromptSurface } from "../plugins/agent-prompt-surface-kind.js";
import {
  buildMemoryPromptSection,
  buildWorkspaceMemoryPromptSection,
  type PreparedMemoryPromptSection,
} from "../plugins/memory-state.js";
import type { AgentPromptSurfaceKind } from "../plugins/types.js";
import { listDeliverableMessageChannels } from "../utils/message-channel.js";
import type { BootstrapMode } from "./bootstrap-mode.js";
import { buildBootstrapSystemPromptSection } from "./bootstrap-prompt.js";
import { buildSubagentPromptGuidance } from "./delegation-guidance.js";
import type { EmbeddedContextFile } from "./embedded-agent-helpers/context-file.js";
import type {
  EmbeddedFullAccessBlockedReason,
  EmbeddedSandboxInfo,
} from "./embedded-agent-runner/types.js";
import { filterProjectScopedCuratedContextFiles } from "./project-memory-bootstrap.js";
import { buildPromisedWorkPromptSection } from "./promised-work-prompt.js";
import { sanitizeForPromptLiteral } from "./sanitize-for-prompt.js";
import {
  buildProjectContextSection,
  isBootstrapContextFile,
  prepareContextFilesForPrompt,
} from "./system-prompt-context-files.js";
import type {
  ProviderSystemPromptContribution,
  ProviderSystemPromptSectionId,
} from "./system-prompt-contribution.js";
import {
  buildExecApprovalPendingGuidance,
  buildExecApprovalPromptGuidance,
  buildOpenClawControlSection,
  EXEC_APPROVAL_POLICY_GUIDANCE,
} from "./system-prompt-control.js";
import { buildDocumentationSection } from "./system-prompt-documentation.js";
import {
  SYSTEM_PROMPT_SECTIONS,
  type SystemPromptSectionId,
  type SystemPromptSectionRegion,
} from "./system-prompt-manifest.js";
import {
  buildAssistantOutputDirectivesSection,
  buildMessagingSection,
  resolveSilentReplyPromptMode,
} from "./system-prompt-messaging.js";
import { buildModelIdentityPromptLine } from "./system-prompt-model-identity.js";
import { buildOwnerIdentityLine, type OwnerIdDisplay } from "./system-prompt-owner.js";
import {
  buildCareSection,
  buildExecutionBiasSection,
  buildMediaGenerationToolLines,
  buildProcessInputLine,
  buildRuntimeContextSection,
  buildToolCallStyleSection,
  COMMUNICATION_GUIDANCE,
  normalizeProviderPromptBlock,
} from "./system-prompt-policy-sections.js";
import {
  blindRuntime,
  blindWorkspace,
  buildRuntimeLine,
  buildSessionRuntimeLine,
  buildTurnRuntimeLine,
  TURN_ENVIRONMENT_HEADING,
} from "./system-prompt-runtime.js";
import { buildSkillsSection } from "./system-prompt-skills.js";
import {
  buildSystemPromptToolLines,
  buildSystemPromptToolingSection,
  type McpServerInstruction,
} from "./system-prompt-tool-list.js";
import type {
  PromptMode,
  SilentReplyPromptMode,
  SystemPromptRuntimeInfo,
} from "./system-prompt.types.js";
import { TOOL_CALL_RAW_TOOL_NAME } from "./tool-catalog.js";
import { listToolPromptGuidance } from "./tool-prompt-guidance.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";
import { buildUiPresentationPrompt } from "./ui-presentation-prompt.js";
import { buildProactiveSubagentOrchestrationSection } from "./ultra-orchestration.js";
import {
  buildWatchedSessionsPromptLines,
  type PreparedWatchedSessionsPrompt,
} from "./watched-sessions-prompt.js";
import { resolveHostWorkspaceRoot } from "./workspace-write-scope.js";

type PromptLine = string | false | undefined | PromptLine[];

function joinPromptLines(lines: readonly PromptLine[]): string {
  return lines
    .map((line) => (Array.isArray(line) ? joinPromptLines(line) : line))
    .filter(Boolean)
    .join("\n");
}

const MAX_STABLE_PROMPT_PREFIX_BYTES = 4 * 1024 * 1024;
const stablePromptPrefixCache = new LruCache<string>(64, {
  maxBytes: MAX_STABLE_PROMPT_PREFIX_BYTES,
  sizeOf: (prefix) => 2 * prefix.length,
});

function cacheStablePromptPrefix(key: string, build: () => string): string {
  const cached = stablePromptPrefixCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  const value = build();
  if (2 * value.length <= MAX_STABLE_PROMPT_PREFIX_BYTES) {
    stablePromptPrefixCache.set(key, value);
  }
  return value;
}

function buildMessageChannelOptions(runtimeChannel?: string): string | undefined {
  const externalChannels = normalizePromptCapabilityIds(listDeliverableMessageChannels()).filter(
    (channelId) => !CHANNEL_IDS.includes(channelId),
  );
  const deliverableChannels: readonly string[] = [...CHANNEL_IDS, ...externalChannels];
  if (deliverableChannels.length <= 1) {
    return undefined;
  }
  if (runtimeChannel && deliverableChannels.includes(runtimeChannel)) {
    return undefined;
  }
  return deliverableChannels.join("|");
}

function formatFullAccessBlockedReason(reason?: EmbeddedFullAccessBlockedReason): string {
  if (reason === "host-policy") {
    return "host policy";
  }
  if (reason === "channel") {
    return "channel constraints";
  }
  if (reason === "sandbox") {
    return "sandbox constraints";
  }
  return "runtime constraints";
}

export type AgentSystemPromptParams = {
  workspaceDir: string;
  runtimeCwd?: string;
  reasoningLevel?: ReasoningLevel;
  restartCommandsEnabled?: boolean;
  openClawSetupIssue?: string;
  reasoningCommandsEnabled?: boolean;
  extraSystemPrompt?: string;
  ownerNumbers?: string[];
  ownerDisplay?: OwnerIdDisplay;
  ownerDisplaySecret?: string;
  reasoningTagHint?: boolean;
  toolNames?: string[];
  capabilityToolNames?: string[];
  webSearchUnconfigured?: boolean;
  controlUiLinkBase?: string | null;
  modelAliasLines?: string[];
  contextFiles?: EmbeddedContextFile[];
  bootstrapMode?: BootstrapMode;
  bootstrapCompleted?: boolean;
  bootstrapTruncationNotice?: string;
  skillsPrompt?: string;
  onRenderedSkillsPrompt?: (skillsPrompt: string) => void;
  codeModeActive?: boolean;
  docsPath?: string;
  sourcePath?: string;
  workspaceNotes?: string[];
  ttsHint?: string;
  promptMode?: PromptMode;
  silentReplyPromptMode?: SilentReplyPromptMode;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  requireExplicitMessageTarget?: boolean;
  subagentDelegationMode?: SubagentDelegationMode;
  proactiveSubagentOrchestration?: boolean;
  acpEnabled?: boolean;
  promptSurface?: AgentPromptSurfaceKind;
  nativeCommandNames?: string[];
  nativeCommandGuidanceLines?: string[];
  runtimeInfo?: SystemPromptRuntimeInfo;
  messageToolHints?: string[];
  toolSchemaDirectoryPrompt?: string;
  workerPlacement?: boolean;
  deferredToolsDirectlyCallable?: boolean;
  mcpServerInstructions?: readonly McpServerInstruction[];
  messageTool?: Parameters<typeof buildUiPresentationPrompt>[0]["messageTool"];
  sandboxInfo?: EmbeddedSandboxInfo;
  fsWorkspaceOnly?: boolean;
  fsReadRoot?: string;
  fsSessionRoot?: string;
  fsStrictWorkspaceRoot?: boolean;
  sessionProjectGuidance?: string;
  reactionGuidance?: {
    level: "minimal" | "extensive";
    channel: string;
  };
  includeMemorySection?: boolean;
  memoryCitationsMode?: MemoryCitationsMode;
  preparedMemoryPrompt?: PreparedMemoryPromptSection;
  preparedWatchedSessions?: PreparedWatchedSessionsPrompt;
  automationsPrompt?: string;
  projectMemoryBootstrap?: string[];
  activeProjectKeys?: readonly string[];
  projectKey?: string;
  promptContribution?: ProviderSystemPromptContribution;
};

const TURN_ENVIRONMENT_SECTIONS: ReadonlySet<SystemPromptSectionId> = new Set([
  "output_directives",
  "silent_replies",
  "control_ui",
  "messaging",
  "collapsible_details",
  "voice",
  "reactions",
]);

function prepareAgentSystemPrompt(params: AgentSystemPromptParams, separateTurn = false) {
  const promptMode = params.promptMode ?? "full";
  const runtimeInfo = params.runtimeInfo;
  const modelIdentityLine = buildModelIdentityPromptLine(blindRuntime(runtimeInfo)?.model);
  if (promptMode === "none") {
    params.onRenderedSkillsPrompt?.("");
    return ["You are a personal assistant running inside OpenClaw.", modelIdentityLine]
      .filter(Boolean)
      .join("\n");
  }

  const acpEnabled = params.acpEnabled === true;
  const promptSurface = params.promptSurface ?? "openclaw_main";
  const sandboxedRuntime = params.sandboxInfo?.enabled === true;
  const acpSpawnRuntimeEnabled = acpEnabled && !sandboxedRuntime && !params.workerPlacement;
  const visibleTools = new Map<string, string>();
  (params.toolNames ?? []).forEach((tool) => {
    const name = tool.trim();
    const normalized = name.toLowerCase();
    if (normalized && !visibleTools.has(normalized)) {
      visibleTools.set(normalized, name);
    }
  });
  const availableTools = new Set([
    ...visibleTools.keys(),
    ...normalizeStringEntriesLower(params.capabilityToolNames),
  ]);
  const presentationTools = new Set(
    normalizeStringEntriesLower(params.capabilityToolNames ?? [...visibleTools.keys()]),
  );
  const resolveToolName = (normalized: string) => visibleTools.get(normalized) ?? normalized;
  const hasSessionsSpawn = availableTools.has("sessions_spawn");
  const sessionLookupTools = ["sessions_list", "sessions_search"].filter((name) =>
    availableTools.has(name),
  );
  const acpHarnessSpawnAllowed = hasSessionsSpawn && acpSpawnRuntimeEnabled;
  const nativeCommandGuidanceLines = normalizeUniqueStringEntries(
    params.nativeCommandGuidanceLines,
  );
  const toolLines = buildSystemPromptToolLines({
    visibleTools,
    availableTools,
    codeModeActive: params.codeModeActive,
    promptSurface,
    acpSpawnRuntimeEnabled,
  });
  const toolSchemaDirectoryPrompt = params.toolSchemaDirectoryPrompt?.trim();
  const renderOpenClawToolWorkflowHints =
    isOpenClawMainPromptSurface(promptSurface) && params.codeModeActive !== true;

  // Code Mode's visible exec runs JavaScript. Shell guidance requires a
  // callable catalog binding as well as its visible JavaScript control.
  const hasExec = params.codeModeActive
    ? visibleTools.has("exec") && params.capabilityToolNames?.includes("exec") === true
    : availableTools.has("exec");
  const hasProcess = availableTools.has("process");
  const hasGateway = availableTools.has("gateway");
  const hasOpenClaw = availableTools.has("openclaw");
  const restartCommandsEnabled = params.restartCommandsEnabled !== false;
  const messageToolAvailable = availableTools.has("message");
  const hasAutomations = availableTools.has(AUTOMATIONS_TOOL_NAME);
  const readToolName = resolveToolName("read");
  const waitHints = [
    hasExec ? `${resolveToolName("exec")} awaitResults=true` : "",
    hasProcess ? `${resolveToolName("process")}(poll, timeout=<ms>)` : "",
  ].filter(Boolean);
  const extraSystemPrompt = params.extraSystemPrompt?.trim();
  const promptContribution = params.promptContribution;
  const providerStablePrefix = normalizeProviderPromptBlock(promptContribution?.stablePrefix);
  const providerDynamicSuffix = normalizeProviderPromptBlock(promptContribution?.dynamicSuffix);
  const providerSectionOverrides = Object.fromEntries(
    Object.entries(promptContribution?.sectionOverrides ?? {})
      .map(([key, value]) => [key, normalizeProviderPromptBlock(value)])
      .filter(([, value]) => Boolean(value)),
  ) as Partial<Record<ProviderSystemPromptSectionId, string>>;
  const isMinimal = promptMode === "minimal";
  const includeToolGuidance =
    !isMinimal || availableTools.size > 0 || promptSurface === "cli_backend";
  const ownerDisplay = params.ownerDisplay === "hash" ? "hash" : "raw";
  const ownerLine = isMinimal
    ? undefined
    : buildOwnerIdentityLine(params.ownerNumbers ?? [], ownerDisplay, params.ownerDisplaySecret);
  const reasoningHint = params.reasoningTagHint
    ? [
        "Internal reasoning ONLY inside <think>...</think>.",
        "Every reply exactly <think>...</think><final>...</final>; no other text.",
        "Visible reply only inside <final>; outside discarded.",
        "Example:",
        "<think>Short internal reasoning.</think>",
        "<final>Hey there! What would you like to do next?</final>",
      ].join(" ")
    : undefined;
  const reasoningLevel = params.reasoningLevel ?? "off";
  const skillsPrompt = params.skillsPrompt?.trim();
  const runtimeChannel = normalizeOptionalLowercaseString(runtimeInfo?.channel);
  const runtimeChatType = normalizeChatType(runtimeInfo?.chatType);
  const runtimeCapabilities = runtimeInfo?.capabilities ?? [];
  const runtimeCapabilitiesLower = new Set(normalizeStringEntriesLower(runtimeCapabilities));
  const inlineButtonsEnabled = runtimeCapabilitiesLower.has("inlinebuttons");
  const collapsibleDetailsSupported = runtimeCapabilitiesLower.has("markdowndetails");
  const threadBoundAcpSpawnEnabled = runtimeCapabilitiesLower.has("threadbound-acp-spawn");
  const proactiveSubagentOrchestration = params.proactiveSubagentOrchestration === true;
  const { inTurnCollectionGuidance, delegationSection, sessionsSpawnHint } =
    buildSubagentPromptGuidance({
      mode: proactiveSubagentOrchestration
        ? "suggest"
        : (params.subagentDelegationMode ?? "suggest"),
      isMinimal,
      availableTools,
      sessionKey: runtimeInfo?.sessionKey,
      resolveToolName,
      workerPlacement: params.workerPlacement,
    });
  const sourceMessageToolOnly = params.sourceReplyDeliveryMode === "message_tool_only";
  const messageChannelOptions = availableTools.has("message")
    ? buildMessageChannelOptions(runtimeChannel)
    : undefined;
  const silentReplyPromptMode = resolveSilentReplyPromptMode(params);
  const sandboxContainerWorkspace = params.sandboxInfo?.containerWorkspaceDir?.trim();
  const sanitizedWorkspaceDir = sanitizeForPromptLiteral(params.workspaceDir);
  const runtimeCwd = params.runtimeCwd ?? params.workspaceDir;
  const hasSeparateRuntimeCwd = !sandboxedRuntime && runtimeCwd !== params.workspaceDir;
  const sanitizedSandboxContainerWorkspace = sandboxContainerWorkspace
    ? sanitizeForPromptLiteral(sandboxContainerWorkspace)
    : "";
  const elevated = hasExec ? params.sandboxInfo?.elevated : undefined;
  const fullAccessBlockedReasonLabel =
    elevated?.fullAccessAvailable === false
      ? formatFullAccessBlockedReason(elevated.fullAccessBlockedReason)
      : undefined;
  const displayWorkspaceDir =
    params.sandboxInfo?.enabled && sanitizedSandboxContainerWorkspace
      ? sanitizedSandboxContainerWorkspace
      : sanitizedWorkspaceDir;
  const workspaceGuidance =
    params.sandboxInfo?.enabled && sanitizedSandboxContainerWorkspace
      ? `File tools use host workspace ${sanitizedWorkspaceDir}.${hasExec ? ` exec uses container ${sanitizedSandboxContainerWorkspace} or relative workdir paths, never host paths. Prefer relative paths for both.` : ""} In replies, relative file paths resolve from the working directory; write other paths as absolute.`
      : "File tools share one workspace unless told otherwise. In replies, relative file paths resolve from the working directory; write other paths as absolute.";
  const sessionRoot = params.fsSessionRoot?.trim();
  const narrowerSessionRoot =
    !sandboxedRuntime &&
    sessionRoot &&
    !isPathInside(canonicalPath(sessionRoot), canonicalPath(runtimeCwd))
      ? sanitizeForPromptLiteral(sessionRoot)
      : undefined;
  const workspaceOnlyGuidance =
    params.fsWorkspaceOnly === true
      ? `tools.fs.workspaceOnly ON: outputs that file tools need to read or write later stay in ${narrowerSessionRoot ?? (hasSeparateRuntimeCwd ? "working directory" : "workspace")}, preferably ${narrowerSessionRoot ? "its " : ""}\`.openclaw/tmp/\`. Keep the provided TMPDIR, TMP, and TEMP values so temporary files stay in owned scratch; avoid explicit /tmp paths.`
      : "";
  const directorySection = hasSeparateRuntimeCwd
    ? [
        "## Directory Roles",
        `Working directory: ${sanitizeForPromptLiteral(runtimeCwd)} (tools, deliverables, and relative reply file paths; write other files as absolute paths).`,
        `Agent workspace: ${sanitizedWorkspaceDir} (AGENTS.md/SOUL.md, other agent instructions, MEMORY.md/memory only; use absolute paths).`,
      ]
    : ["## Workspace", `Working directory: ${displayWorkspaceDir}`];
  const careSection = buildCareSection({
    controlToolsAvailable: availableTools.has("openclaw") || availableTools.has("gateway"),
    messagingAvailable:
      Boolean(runtimeChannel) || messageToolAvailable || availableTools.has("sessions_send"),
  });
  const { section: skillsSection, skillsPrompt: renderedSkillsPrompt } = buildSkillsSection({
    skillsPrompt,
    readToolName,
    codeModeActive: params.codeModeActive,
    promptSurface,
    visibleTools,
    availableTools,
    deferredToolsDirectlyCallable: params.deferredToolsDirectlyCallable,
  });
  params.onRenderedSkillsPrompt?.(renderedSkillsPrompt);
  const memoryParams = {
    availableTools,
    citationsMode: params.memoryCitationsMode,
    agentId: runtimeInfo?.agentId,
    agentSessionKey: runtimeInfo?.sessionKey,
    sandboxed: sandboxedRuntime,
    projectKey: params.projectKey,
  };
  const memorySection = [
    ...(!isMinimal && params.includeMemorySection !== false
      ? buildMemoryPromptSection(memoryParams, params.preparedMemoryPrompt)
      : []),
    ...buildWorkspaceMemoryPromptSection(memoryParams),
  ];
  const confinedRead = params.fsWorkspaceOnly || params.fsStrictWorkspaceRoot;
  const reachableReferencePath = (referencePath?: string) => {
    const trimmed = referencePath?.trim();
    if (!trimmed || isMinimal || sandboxedRuntime || !confinedRead || hasExec) {
      return referencePath;
    }
    const root = params.fsReadRoot?.trim() || runtimeCwd;
    try {
      const selected = resolveHostWorkspaceRoot(root, trimmed, params.fsStrictWorkspaceRoot);
      return isPathInside(canonicalPath(selected), canonicalPath(trimmed))
        ? referencePath
        : undefined;
    } catch {
      return undefined;
    }
  };
  const docsPath = reachableReferencePath(params.docsPath);
  const sourcePath = reachableReferencePath(params.sourcePath);
  const deferredRead = !params.codeModeActive && availableTools.has("read");
  const bundledDocsRead =
    visibleTools.has("read") || (deferredRead && params.deferredToolsDirectlyCallable)
      ? `use \`${readToolName}\` on openclaw-docs://index`
      : params.codeModeActive && visibleTools.has("exec") && availableTools.has("read")
        ? 'call `read({ path: "openclaw-docs://index" })` inside `exec`'
        : deferredRead && visibleTools.has(TOOL_CALL_RAW_TOOL_NAME)
          ? `call \`${TOOL_CALL_RAW_TOOL_NAME}\` with \`{"id":"read","args":{"path":"openclaw-docs://index"}}\``
          : undefined;
  const docsSection = isMinimal
    ? []
    : buildDocumentationSection({
        docsPath,
        sourcePath,
        readToolName:
          visibleTools.has("read") || promptSurface === "cli_backend" ? readToolName : undefined,
        availableTools,
        bundledDocsRead,
        localDocsUnavailable:
          sandboxedRuntime || (Boolean(confinedRead) && !hasExec && !docsPath?.trim()),
      });
  const workspaceNotes = normalizeStringEntries(params.workspaceNotes);

  const preparedContextFiles = prepareContextFilesForPrompt(
    filterProjectScopedCuratedContextFiles({
      contextFiles: params.contextFiles,
      activeProjectKeys: params.activeProjectKeys,
    }).filter((file) => file.path.trim().length > 0),
  );
  const contextFiles = preparedContextFiles.map(({ file }) => file);
  const bootstrapSystemPromptSections = buildBootstrapSystemPromptSection({
    bootstrapMode: params.bootstrapMode,
    bootstrapCompleted: params.bootstrapCompleted,
    bootstrapContextInjected: contextFiles.some((file) => isBootstrapContextFile(file.path)),
  });
  const bootstrapTruncationNotice = params.bootstrapTruncationNotice?.trim();
  if (bootstrapTruncationNotice) {
    bootstrapSystemPromptSections.push(
      "## Bootstrap Context Notice",
      bootstrapTruncationNotice,
      "",
    );
  }
  const stablePrefixCacheKey = sha256Hex(
    JSON.stringify({
      promptMode,
      interactionStyle: providerSectionOverrides.interaction_style,
      executionBias: providerSectionOverrides.execution_bias,
      providerStablePrefix,
      reasoningHint,
      directorySection,
      workspaceOnlyGuidance,
      workspaceNotes,
      bootstrapSystemPromptSections,
      stableContextFiles: contextFiles,
    }),
  );
  const execApprovalUi = {
    runtimeChannel: params.runtimeInfo?.channel,
    inlineButtonsEnabled,
    runtimeCapabilities,
  };
  const reasoningLine = `Reasoning=${reasoningLevel}; hidden unless on/stream.${params.reasoningCommandsEnabled === false ? "" : " Toggle /reasoning; /status shows when enabled."}`;
  const acpThreadLines = (): PromptLine =>
    acpHarnessSpawnAllowed &&
    threadBoundAcpSpawnEnabled && [
      runtimeChannel === "discord" &&
        'Discord ACP default: persistent thread (`thread:true`, `mode:"session"`) unless user says otherwise.',
      'ACP thread: only `sessions_spawn(runtime:"acp", thread:true)`; never create a messaging thread for it.',
    ];
  const sectionRenderers: Record<SystemPromptSectionId, () => PromptLine> = {
    identity: () => "You are a personal assistant running inside OpenClaw.",
    communication_guidance: () => !isMinimal && COMMUNICATION_GUIDANCE,
    interaction_style: () => providerSectionOverrides.interaction_style,
    execution_bias: () =>
      providerSectionOverrides.execution_bias || (!isMinimal && buildExecutionBiasSection()),
    promised_work: () => buildPromisedWorkPromptSection(),
    provider_stable_prefix: () => providerStablePrefix,
    runtime_context: () => buildRuntimeContextSection(),
    workspace: () => [directorySection, workspaceOnlyGuidance, workspaceNotes],
    bootstrap: () => bootstrapSystemPromptSections,
    reasoning_format: () => reasoningHint && ["## Reasoning Format", reasoningHint],
    project_context: () => buildProjectContextSection(preparedContextFiles),
    tooling: () =>
      buildSystemPromptToolingSection({
        includeToolGuidance,
        toolLines,
        toolSchemaDirectoryPrompt,
        promptSurface,
        availableTools,
        webSearchUnconfigured: params.webSearchUnconfigured,
        controlUiLinkBase: params.controlUiLinkBase,
        mcpServerInstructions: params.mcpServerInstructions,
      }),
    workspace_guidance: () => !hasSeparateRuntimeCwd && workspaceGuidance,
    tool_workflow: () => [
      renderOpenClawToolWorkflowHints && [
        !visibleTools.has("exec") &&
          waitHints.length > 0 &&
          `Waiting on a command: end the turn if its exit wakes you, else use ${waitHints.join(" or ")}.`,
        sessionsSpawnHint,
        presentationTools.has("screen") &&
          `Use \`${resolveToolName("screen")}\` to drive the Control UI only on web or app turns, never on messaging turns.`,
        hasAutomations && [
          `If \`${resolveToolName(AUTOMATIONS_TOOL_NAME)}\` exposes list/add/run/remove: on the 3rd request for the same job, do it, then list automations. If none covers it, offer a routine, confirm schedule and task, add it, and force one \`run\`; remove it if that fails.`,
        ],
      ],
      nativeCommandGuidanceLines,
      acpHarnessSpawnAllowed && [
        'Work "in Claude Code/Cursor/Gemini/OpenCode" means ACP: `sessions_spawn(runtime:"acp")`, with `agentId` unless `acp.defaultAgent` is set. Without a thread-capable channel, use one-shot `mode:"run"` and claim no binding. Never use a local subagent or PTY for it.',
      ],
      renderOpenClawToolWorkflowHints &&
        sessionLookupTools.length > 0 &&
        `Before saying you cannot access another chat, group, or session, check ${sessionLookupTools.map((name) => `\`${name}\``).join("/")}.`,
      hasProcess && buildProcessInputLine(resolveToolName("process")),
      hasSessionsSpawn && inTurnCollectionGuidance,
      buildMediaGenerationToolLines(availableTools),
    ],
    tool_call_style: () =>
      includeToolGuidance && buildToolCallStyleSection(providerSectionOverrides.tool_call_style),
    care: () => careSection,
    openclaw_control: () =>
      buildOpenClawControlSection({
        hasOpenClaw,
        hasGateway,
        hasExec,
        hasInteractiveChannel: Boolean(runtimeChannel),
        restartCommandsEnabled,
        setupIssue: params.openClawSetupIssue,
      }),
    skills: () => skillsSection,
    tool_guidance: () => listToolPromptGuidance(availableTools),
    session_project: () => params.sessionProjectGuidance,
    memory: () => memorySection,
    model_aliases: () =>
      params.modelAliasLines &&
      params.modelAliasLines.length > 0 &&
      !isMinimal && [
        "## Model Aliases",
        "Model override: aliases are shortcuts for unqualified model requests. Use explicit provider/model references verbatim; do not substitute an alias or another provider.",
        params.modelAliasLines.join("\n"),
      ],
    documentation: () => docsSection,
    sandbox: () =>
      params.sandboxInfo?.enabled && [
        "## Sandbox",
        "This runtime is sandboxed: tools run in Docker, and policy may hide some.",
        "Subagents stay sandboxed, without elevated or host access. Host read/write depends on this session's tools and permissions.",
        hasSessionsSpawn && acpEnabled
          ? 'The sandbox blocks ACP spawn. Use `sessions_spawn(runtime:"subagent")`.'
          : "",
        params.sandboxInfo.containerWorkspaceDir
          ? `Container workdir: ${sanitizeForPromptLiteral(params.sandboxInfo.containerWorkspaceDir)}`
          : "",
        params.sandboxInfo.workspaceDir
          ? `Host mount source (file tools only, not valid inside sandbox exec): ${sanitizeForPromptLiteral(params.sandboxInfo.workspaceDir)}`
          : "",
        params.sandboxInfo.workspaceAccess
          ? `Agent workspace access: ${params.sandboxInfo.workspaceAccess}${
              params.sandboxInfo.agentWorkspaceMount
                ? ` (mounted at ${sanitizeForPromptLiteral(params.sandboxInfo.agentWorkspaceMount)})`
                : ""
            }`
          : "",
        params.sandboxInfo.browserBridgeUrl ? "Sandbox browser: enabled." : "",
        params.sandboxInfo.hostBrowserAllowed === true
          ? "Host browser control: allowed."
          : params.sandboxInfo.hostBrowserAllowed === false
            ? "Host browser control: blocked."
            : "",
        elevated?.allowed
          ? `Elevated exec is available: you or the user can send /elevated on|off|ask${elevated.fullAccessAvailable ? "|full" : ""}.`
          : elevated
            ? "Elevated exec is unavailable in this session, so do not suggest /elevated full."
            : "",
        elevated?.fullAccessAvailable === false
          ? `Auto-approved /elevated full is unavailable here (${fullAccessBlockedReasonLabel}).`
          : "",
      ],
    project_memory: () => normalizeStringEntries(params.projectMemoryBootstrap),
    delegation: () => [
      !separateTurn && acpThreadLines(),
      buildProactiveSubagentOrchestrationSection({
        enabled: proactiveSubagentOrchestration,
        hasSessionsSpawn,
      }),
      delegationSection,
    ],
    elevated_level: () =>
      params.sandboxInfo?.enabled && elevated
        ? elevated.allowed && elevated.fullAccessAvailable
          ? `Current elevated level: ${elevated.defaultLevel} (ask runs exec on host with approvals; full auto-approves).`
          : elevated.allowed
            ? `Current elevated level: ${elevated.defaultLevel} (full auto-approval unavailable here; use ask/on instead).`
            : "Current elevated level: off (elevated exec unavailable)."
        : "",
    output_directives: () =>
      !isMinimal &&
      (sourceMessageToolOnly ? messageToolAvailable : Boolean(runtimeChannel)) &&
      buildAssistantOutputDirectivesSection({
        sourceMessageToolOnly,
        messageToolAvailable,
        runtimeChannel,
      }),
    silent_replies: () =>
      !isMinimal &&
      silentReplyPromptMode !== "none" && [
        "## Silent Replies",
        `With nothing to say, reply with exactly ${SILENT_REPLY_TOKEN}: uppercase, no Markdown, punctuation, quotes, or other text.`,
        `Only a reply that is entirely ${SILENT_REPLY_TOKEN} is silent: text after a leading ${SILENT_REPLY_TOKEN} line is still sent. ${SILENT_REPLY_TOKEN} discards anything written this turn that was not sent, so send confirmations first.`,
      ],
    exec_approval: () =>
      hasExec && [
        "## Exec Approvals",
        separateTurn
          ? EXEC_APPROVAL_POLICY_GUIDANCE
          : buildExecApprovalPromptGuidance(execApprovalUi),
      ],
    authorized_senders: () => ownerLine && ["## Authorized Senders", ownerLine],
    ui_presentation: () =>
      !isMinimal &&
      buildUiPresentationPrompt({
        screenToolName: presentationTools.has("screen") ? resolveToolName("screen") : undefined,
        messageTool: presentationTools.has("message") ? params.messageTool : undefined,
        showWidgetToolName: presentationTools.has("show_widget")
          ? resolveToolName("show_widget")
          : undefined,
        dashboardToolName: presentationTools.has("dashboard")
          ? resolveToolName("dashboard")
          : undefined,
        portalToolName: presentationTools.has("portal") ? resolveToolName("portal") : undefined,
      }),
    control_ui: () =>
      !isMinimal &&
      runtimeChannel === "webchat" && [
        (!sourceMessageToolOnly || messageToolAvailable) && [
          "## Control UI Embed",
          "`[embed ...]` renders an inline bubble in the Control UI and webchat only; use regular links elsewhere. Quote attributes. It takes hosted Canvas refs/URLs or YouTube URLs only, never local, file://, or arbitrary URLs.",
          '- Hosted doc (stage in profile-scoped root, prefer `ref`): `[embed ref="cv_123" title="Status" height="320" /]` or `url="/__openclaw__/canvas/documents/cv_123/index.html"`.',
          '- YouTube: `[embed url="https://www.youtube.com/watch?v=VIDEO_ID" title="Video" /]` (no widget needed).',
        ],
        "## Control UI Side Chat",
        "Side chat opens a separate fork with normal session permissions. It does not interrupt the original conversation or automatically send replies back.",
      ],
    messaging: () =>
      buildMessagingSection({
        isMinimal,
        availableTools,
        inlineButtonsEnabled,
        customInlineButtonHint: params.runtimeInfo?.customInlineButtonHint,
        runtimeChannel,
        runtimeChatType,
        messageChannelOptions,
        messageToolHints: params.messageToolHints,
        sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
        requireExplicitMessageTarget: params.requireExplicitMessageTarget,
        silentReplyPromptMode,
      }),
    collapsible_details: () =>
      !isMinimal &&
      collapsibleDetailsSupported && [
        "## Collapsible Details",
        "`<details><summary>Label</summary> ... </details>` renders here, tags on their own lines. Use it for optional depth (derivations, logs, examples). Keep the primary answer and required actions outside.",
      ],
    voice: () => !isMinimal && params.ttsHint?.trim() && ["## Voice (TTS)", params.ttsHint.trim()],
    conversation_context: () =>
      extraSystemPrompt && [
        promptMode === "minimal" ? "## Subagent Context" : "## Conversation Context",
        extraSystemPrompt,
      ],
    reactions: () => {
      if (!params.reactionGuidance) {
        return undefined;
      }
      const { level, channel } = params.reactionGuidance;
      const guidanceText =
        level === "minimal"
          ? `${channel} reactions are minimal: react only to acknowledge an important request or confirmation, or for rare genuine sentiment. Skip routine messages and your own replies. Aim for about 1 reaction per 5-10 exchanges.`
          : `${channel} reactions are extensive: react naturally to acknowledge, to show sentiment or agreement, and to mark interesting, funny, or notable messages.`;
      return ["## Reactions", guidanceText];
    },
    provider_dynamic_suffix: () => providerDynamicSuffix,
    watched_sessions: () => buildWatchedSessionsPromptLines(params.preparedWatchedSessions),
    automations: () => !isMinimal && hasAutomations && params.automationsPrompt,
    runtime: () => [
      "## Runtime",
      runtimeInfo?.gitCoauthorPrompt,
      modelIdentityLine,
      !separateTurn && reasoningLine,
      SYSTEM_PROMPT_RELOCATABLE_BOUNDARY,
      `${
        separateTurn
          ? buildSessionRuntimeLine(blindRuntime(runtimeInfo))
          : buildRuntimeLine(blindRuntime(runtimeInfo), runtimeChannel, runtimeCapabilities)
      }${SYSTEM_PROMPT_RELOCATABLE_BOUNDARY_END}`,
    ],
  };
  const turnEnvironment = (): PromptLine => [
    SYSTEM_PROMPT_SECTIONS.filter((section) => TURN_ENVIRONMENT_SECTIONS.has(section.id)).map(
      (section) => sectionRenderers[section.id](),
    ),
    hasExec && `Exec approvals: ${buildExecApprovalPendingGuidance(execApprovalUi)}`,
    acpThreadLines(),
    reasoningLine,
    buildTurnRuntimeLine(blindRuntime(runtimeInfo), runtimeChannel, runtimeCapabilities),
  ];
  return { sectionRenderers, stablePrefixCacheKey, turnEnvironment };
}

function renderAgentSystemPrompt(params: AgentSystemPromptParams, separateTurn: boolean) {
  const prepared = prepareAgentSystemPrompt(params, separateTurn);
  if (typeof prepared === "string") {
    return { systemPrompt: prepared, turnEnvironment: undefined };
  }
  const renderRegion = (region: SystemPromptSectionRegion) =>
    SYSTEM_PROMPT_SECTIONS.filter(
      (section) =>
        section.region === region && !(separateTurn && TURN_ENVIRONMENT_SECTIONS.has(section.id)),
    ).map((section) => prepared.sectionRenderers[section.id]());
  const stablePrefix = cacheStablePromptPrefix(prepared.stablePrefixCacheKey, () =>
    joinPromptLines([...renderRegion("stable"), SYSTEM_PROMPT_CACHE_BOUNDARY]),
  );
  const turnEnvironment = separateTurn ? joinPromptLines([prepared.turnEnvironment()]) : "";
  return {
    systemPrompt: blindWorkspace(
      joinPromptLines([stablePrefix, ...renderRegion("dynamic"), ...renderRegion("runtime")]),
      params,
    ),
    turnEnvironment: turnEnvironment
      ? blindWorkspace(`${TURN_ENVIRONMENT_HEADING}\n${turnEnvironment}`, params)
      : undefined,
  };
}

export function buildAgentSystemPrompt(params: AgentSystemPromptParams): string {
  return renderAgentSystemPrompt(params, false).systemPrompt;
}

export function buildAgentSystemPromptParts(params: AgentSystemPromptParams): {
  systemPrompt: string;
  turnEnvironment?: string;
} {
  return renderAgentSystemPrompt(params, true);
}

/** @internal UTF-8 bytes each manifest section renders; the budget gate test measures with it. */
export function measureAgentSystemPromptSections(
  params: AgentSystemPromptParams,
): Map<SystemPromptSectionId, number> {
  const prepared = prepareAgentSystemPrompt(params);
  return new Map(
    typeof prepared === "string"
      ? []
      : SYSTEM_PROMPT_SECTIONS.map((section) => [
          section.id,
          Buffer.byteLength(joinPromptLines([prepared.sectionRenderers[section.id]()]), "utf8"),
        ]),
  );
}
