import { isAcpRuntimeSpawnAvailable } from "../../../acp/runtime/availability.js";
import { resolveControlUiLinkLocation } from "../../../config/control-ui-link-base.js";
import { observeDiagnosticsTimelinePhases } from "../../../infra/diagnostics-timeline.js";
import { isOpenClawMainPromptSurface } from "../../../plugins/agent-prompt-surface-kind.js";
import { listRegisteredPluginAgentPromptGuidance } from "../../../plugins/command-registry-state.js";
import { ProjectMemoryBudget } from "../../../plugins/project-memory-budget.js";
import {
  resolveProviderSystemPromptContribution,
  transformProviderSystemPrompt,
} from "../../../plugins/provider-runtime.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { settleCurrentReadPreparations } from "../../../shared/current-read-authority.js";
import { isIncognitoSessionKey } from "../../../shared/incognito-session-key.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import { readToolGrant, toolGrantPolicy } from "../../../shared/tool-grant.js";
import { prepareTtsPreferences } from "../../../tts/tts-preferences.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../../../utils/message-channel-constants.js";
import { isReasoningTagProvider } from "../../../utils/provider-utils.js";
import {
  readRunOperatorAuthority,
  readAdmittedRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { preparePromptExecPolicy } from "../../agent-tools.execution-policy.js";
import { isHostSystemTurn } from "../../agent-tools.turn-authority.js";
import { prepareAutomationsPrompt } from "../../automations-prompt.js";
import {
  buildBootstrapPromptWarningNotice,
  buildBootstrapTruncationReportMeta,
} from "../../bootstrap-budget.js";
import { buildCodeModeCatalogPrompt, hasCallableCodeModeShell } from "../../code-mode.js";
import { resolveOpenClawReferencePaths } from "../../docs-path.js";
import {
  buildCurrentTurnInstructions,
  splitExtraSystemPrompt,
  type RuntimeContextFragment,
} from "../../internal-runtime-context.js";
import { prepareAgentMemoryPrompt } from "../../memory-prompt-prepare.js";
import type { PreparedModelProfile } from "../../model-profile.types.js";
import { buildModelToolsUnavailablePrompt } from "../../model-tool-support.js";
import { formatParticipationAccessNote } from "../../participation-ceiling.js";
import { prepareProjectMemoryBootstrap } from "../../project-memory-bootstrap.js";
import { resolveAgentPromptSurfaceForSessionKey } from "../../prompt-surface.js";
import { REMINDER_OFFERS_OFF, REMINDER_OFFERS_ON } from "../../runtime-facts-prompt.js";
import { resolveAgentRuntimePrompt } from "../../runtime-prompt.js";
import { resolveSessionPermissionExecMode } from "../../session-permission-exec-mode.js";
import { withSubagentStandingInstructions } from "../../subagents/spawn/subagent-session-instructions.js";
import {
  callableAgentToolNames,
  type buildConfiguredAgentSystemPrompt,
} from "../../system-prompt-config.js";
import { buildSystemPromptReport, measureSystemPromptText } from "../../system-prompt-report.js";
import type { PreparedSessionPermissionPolicy } from "../../tool-fs-policy.types.js";
import { toolPolicyRestrictsTools } from "../../tool-policy.js";
import type { ToolSearchConfig } from "../../tool-search-protocol.js";
import type { ToolSearchCatalogRef } from "../../tool-search.js";
import { buildRunGrantedToolDirectory, buildToolSchemaDirectoryPrompt } from "../../tool-search.js";
import type { ToolUsageRankingSnapshot } from "../../tool-usage-ranking.js";
import { AUTOMATIONS_TOOL_NAME } from "../../tools/automations-tool-name.js";
import { readInheritedChildPlacement } from "../../tools/sessions-spawn-cloud.js";
import {
  buildWatchedSessionsPromptLines,
  prepareWatchedSessionsPromptAsync,
  WATCHED_SESSIONS_HEADING,
} from "../../watched-sessions-prompt.js";
import { buildEmbeddedSandboxInfo, resolveEmbeddedSandboxInfoExecPolicy } from "../sandbox-info.js";
import type { prepareEmbeddedAttemptBootstrap } from "./attempt-bootstrap-prepare.js";
import { resolvePromptModeForSession } from "./attempt-prompt-helpers.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import { buildAttemptSystemPrompt, type SystemPromptRefresh } from "./attempt-system-prompt.js";
import {
  buildTurnDeliveryContextFragments,
  resolveSessionPromptDelivery,
} from "./turn-delivery-context.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PreparedBootstrap = Awaited<ReturnType<typeof prepareEmbeddedAttemptBootstrap>>;
type PromptTools = NonNullable<Parameters<typeof buildConfiguredAgentSystemPrompt>[0]["tools"]>;

function buildPermissionNotice(mode: EmbeddedRunAttemptParams["permissionMode"]): string {
  return `## Workspace permissions\nThe current workspace permission mode is ${mode ?? "configured defaults"}. Continue the current task with these tools and permissions. Inspect interrupted actions before retrying; do not repeat completed actions.`;
}

export async function prepareEmbeddedAttemptSystemPrompt(params: {
  automationProfileIds?: ReadonlySet<string>;
  activeContextEngine: EmbeddedRunAttemptParams["contextEngine"];
  modelProfile?: PreparedModelProfile;
  attempt: Omit<
    EmbeddedRunAttemptParams,
    | "workspaceDir"
    | "prompt"
    | "timeoutMs"
    | "sessionFile"
    | "authStorage"
    | "authProfileStore"
    | "modelRegistry"
    | "thinkLevel"
    | "fastMode"
  >;
  setup: Pick<
    EmbeddedAttemptSetup,
    | "effectiveCwd"
    | "effectiveWorkspace"
    | "proactiveSubagentOrchestration"
    | "sandbox"
    | "sandboxReport"
    | "sandboxSessionKey"
    | "sessionAgentId"
  > & {
    sessionPermissionPolicy?: EmbeddedAttemptSetup["sessionPermissionPolicy"];
    prepStages?: Pick<EmbeddedAttemptSetup["prepStages"], "mark">;
    recordPrepWait?: EmbeddedAttemptSetup["recordPrepWait"];
    getProviderRuntimeHandle: () => import("../../../plugins/provider-hook-runtime.js").ProviderRuntimePluginHandle;
  };
  referencePaths?: Omit<
    Awaited<ReturnType<typeof resolveOpenClawReferencePaths>>,
    "docsCandidates"
  > & {
    docsCandidates?: string[];
  };
  remoteWorkspace?: boolean;
  workerPlacement?: boolean;
  toolSchemaDirectoryPrompt?: () => string | undefined;
  runGrantedToolDirectory?: () => string | undefined;
  bootstrap: PreparedBootstrap;
  capabilityToolNames: Set<string>;
  visibleAllowedToolNames?: ReadonlySet<string>;
  effectiveTools: PromptTools;
  isRawModelRun: boolean;
  supportsTurnInstructionReferences?: boolean;
  modelToolsEnabled: boolean;
  skillsPrompt: string;
  codeModeActive?: boolean;
  codeModeShellAvailable?: () => boolean;
  getUsageRanking?: () => ToolUsageRankingSnapshot | undefined;
  toolUsageRankingReady?: Promise<unknown>;
  webSearchUnconfigured?: () => boolean;
  toolSearchCatalogRef?: ToolSearchCatalogRef;
  toolSearchDirectoryEnabled: boolean;
  deferredToolsDirectlyCallable?: boolean;
  toolSearchConfig?: ToolSearchConfig;
  toolSearchRuntimeConfig: EmbeddedRunAttemptParams["config"];
}) {
  const { attempt } = params;
  if (
    attempt.operation === "settled-tool-finalization" ||
    (params.isRawModelRun &&
      attempt.sessionPersistence === "detached" &&
      attempt.disableTools === true)
  ) {
    params.setup.prepStages?.mark("system-prompt");
    return {
      runtimeChannel: undefined,
      promptCapabilityToolNames: params.capabilityToolNames,
      runtimeInfo: { model: `${attempt.provider}/${attempt.modelId}` },
      systemPromptReport: undefined,
      systemPromptText: "",
    };
  }
  const policyPreparation = {
    reader: getReplyOperationSessionReader(attempt.replyOperation),
    signal: attempt.abortSignal,
    assertCurrent: resolveAdmittedRunActiveAssertion(
      attempt.admittedRunContext,
      attempt.abortSignal,
    ),
  };
  const assertPreparationCurrent = () => {
    policyPreparation.signal?.throwIfAborted();
    policyPreparation.assertCurrent?.();
  };
  const resolveSandboxInfo = async () => {
    if (!params.setup.sandbox?.enabled) {
      return undefined;
    }
    assertPreparationCurrent();
    const sandboxInfoExecPolicy =
      attempt.bashElevated?.enabled === true
        ? await resolveEmbeddedSandboxInfoExecPolicy(
            {
              config: attempt.config,
              agentId: params.setup.sessionAgentId,
              sessionKey: attempt.sessionKey,
              permissionMode: attempt.permissionMode,
              sandboxAvailable: params.setup.sandbox.enabled,
              execOverrides: attempt.execOverrides,
            },
            policyPreparation,
          )
        : undefined;
    return buildEmbeddedSandboxInfo(
      params.setup.sandbox ?? undefined,
      attempt.bashElevated,
      sandboxInfoExecPolicy,
    );
  };
  using phases = observeDiagnosticsTimelinePhases("attempt.system-prompt.sandbox");
  const sandboxInfo = await resolveSandboxInfo();
  phases.mark("attempt.system-prompt.catalog");
  const reasoningTagHint = isReasoningTagProvider(attempt.provider, {
    config: attempt.config,
    workspaceDir: params.setup.effectiveWorkspace,
    env: process.env,
    modelId: attempt.modelId,
    modelApi: attempt.model.api,
    model: attempt.model,
    runtimeHandle: params.setup.getProviderRuntimeHandle(),
  });
  const hasToolSearchDirectory = () =>
    params.toolSearchDirectoryEnabled &&
    Boolean(params.toolSearchCatalogRef?.current?.entries.length);
  const usesToolDirectoryRanking = () => params.codeModeActive || hasToolSearchDirectory();
  const resolveToolSchemaDirectoryPrompt = () =>
    params.toolSchemaDirectoryPrompt?.() ??
    (params.codeModeActive
      ? buildCodeModeCatalogPrompt(
          {
            config: attempt.config,
            catalogRef: params.toolSearchCatalogRef,
            agentId: params.setup.sessionAgentId,
            sessionKey: params.setup.sandboxSessionKey,
          },
          params.toolSearchCatalogRef?.current?.entries ?? [],
          params.getUsageRanking?.(),
        )
      : hasToolSearchDirectory()
        ? buildToolSchemaDirectoryPrompt(
            {
              config: attempt.config,
              runtimeConfig: params.toolSearchRuntimeConfig,
              toolSearchConfig: params.toolSearchConfig,
              agentId: params.setup.sessionAgentId,
              sessionKey: params.setup.sandboxSessionKey,
              sessionId: attempt.sessionId,
              runId: attempt.runId,
              catalogRef: params.toolSearchCatalogRef,
            },
            {
              contextTokenBudget: attempt.contextTokenBudget,
              usageRanking: params.getUsageRanking?.(),
            },
          )
        : undefined);

  phases.mark("attempt.system-prompt.session-entry");
  const preparedSessionEntry = resolveControlUiLinkLocation(attempt.config)?.origin.startsWith(
    "https://",
  )
    ? (await policyPreparation.reader?.readEntry(assertPreparationCurrent, "list"))?.entry
    : undefined;
  phases.mark("attempt.system-prompt.runtime-and-references");
  const runtimeStartedAt = Date.now();
  const [{ runtimeChannel, runtimeCapabilities, ...runtimePrompt }, openClawReferences] =
    await settleCurrentReadPreparations([
      resolveAgentRuntimePrompt({
        remoteWorkspace: params.remoteWorkspace,
        sandboxed: params.setup.sandbox?.enabled,
        execOverrides: attempt.execOverrides,
        config: attempt.config,
        preparedGitCoauthorPrompt: attempt.gitCoauthorPrompt,
        preparedSessionEntry,
        sessionPromptDelivery: attempt.sessionPromptDelivery,
        agentId: params.setup.sessionAgentId,
        workspaceDir: params.setup.effectiveWorkspace,
        cwd: params.setup.effectiveCwd,
        ...(attempt.preparedModelRuntime && Object.hasOwn(attempt.preparedModelRuntime, "repoRoot")
          ? { preparedRepoRoot: attempt.preparedModelRuntime.repoRoot }
          : {}),
        sessionKey: attempt.sessionKey,
        sessionId: attempt.sessionId,
        model: `${attempt.provider}/${attempt.modelId}`,
        channel: attempt.messageChannel ?? attempt.messageProvider,
        accountId: attempt.agentAccountId,
        requester: {
          agentTo: attempt.messageTo,
          agentThreadId: attempt.messageThreadId,
          currentMessagingTarget: attempt.currentMessagingTarget ?? attempt.currentChannelId,
          currentChannelId: attempt.chatId ?? attempt.currentChannelId,
          currentThreadTs: attempt.currentThreadTs,
        },
        chatType: attempt.chatType,
        requesterProfileId: readAdmittedRunOperatorAuthority(attempt.admittedRunContext)?.profileId,
        blind: attempt.blindPrompt,
      }),
      params.referencePaths ??
        resolveOpenClawReferencePaths({
          sandbox: params.setup.sandbox,
          workspaceDir: params.setup.effectiveWorkspace,
          argv1: process.argv[1],
          cwd: params.setup.effectiveCwd,
          moduleUrl: import.meta.url,
        }),
    ] as const);
  params.setup.recordPrepWait?.("system-prompt.runtime-and-references", runtimeStartedAt);
  const promptDeliveryFacts = {
    config: attempt.config,
    sessionKey: attempt.sessionKey,
    chatType: runtimePrompt.runtimeInfo.chatType,
    channel: runtimePrompt.runtimeInfo.channel,
  };
  const promptMode =
    attempt.promptMode ??
    (params.isRawModelRun ? "none" : resolvePromptModeForSession(attempt.sessionKey));
  const promptSurface = resolveAgentPromptSurfaceForSessionKey(attempt.sessionKey);
  const offersReminders =
    attempt.typedInChatWindow === true &&
    runtimePrompt.runtimeInfo.channel === INTERNAL_MESSAGE_CHANNEL &&
    isOpenClawMainPromptSurface(promptSurface) &&
    params.capabilityToolNames.has("ask_user") &&
    params.capabilityToolNames.has(AUTOMATIONS_TOOL_NAME) &&
    !isIncognitoSessionKey(attempt.sessionKey);
  const toolPolicyRestricted =
    !isHostSystemTurn(attempt) && toolPolicyRestrictsTools(toolGrantPolicy(readToolGrant(attempt)));
  const effectivePromptMode = toolPolicyRestricted ? ("minimal" as const) : promptMode;
  phases.mark("attempt.system-prompt.provider");
  const providerPromptContext = {
    config: attempt.config,
    agentDir: attempt.agentDir,
    workspaceDir: params.setup.effectiveWorkspace,
    provider: attempt.provider,
    modelId: attempt.modelId,
    promptMode: effectivePromptMode,
    runtimeChannel: runtimePrompt.runtimeInfo.channel,
    runtimeCapabilities,
    agentId: params.setup.sessionAgentId,
  };
  const promptContributionContext = { ...providerPromptContext, trigger: attempt.trigger };
  const preparedProfile = params.modelProfile ? { modelProfile: params.modelProfile } : undefined;
  const promptContribution = attempt.runtimePlan
    ? attempt.runtimePlan.prompt.resolveSystemPromptContribution(
        promptContributionContext,
        preparedProfile,
      )
    : resolveProviderSystemPromptContribution({
        ...preparedProfile,
        provider: attempt.provider,
        config: attempt.config,
        workspaceDir: params.setup.effectiveWorkspace,
        runtimeHandle: params.setup.getProviderRuntimeHandle(),
        context: promptContributionContext,
      });
  const projectKey = attempt.preparedModelRuntime?.projectKey ?? undefined;
  const includeMemorySection =
    !params.activeContextEngine || params.activeContextEngine.info.id === "legacy";
  // Prompt hooks narrow execution without removing pinned definitions. Direct MCP tools
  // are outside the capability set, which can also include deferred tools.
  const directPromptTools = (tools: PromptTools) => {
    const visible = params.visibleAllowedToolNames;
    return visible ? tools.filter((tool) => visible.has(tool.name.trim())) : tools;
  };
  // Keep the JavaScript control in execution and replay. Only a callable
  // shell binding should grant shell guidance or host execution facts.
  const readPromptCapabilities = () => {
    const names = params.capabilityToolNames;
    if (
      !params.codeModeActive ||
      !names.has("exec") ||
      (params.codeModeShellAvailable?.() ??
        hasCallableCodeModeShell(params.toolSearchCatalogRef?.current?.entries))
    ) {
      return names;
    }
    const capabilities = new Set(names);
    capabilities.delete("exec");
    return capabilities;
  };
  const initialCapabilities = readPromptCapabilities();
  const initialPromptTools = directPromptTools(params.effectiveTools);
  const prepareToolContextSections = async (
    tools: PromptTools,
    capabilityToolNames: Iterable<string>,
    sandboxed: boolean,
  ) => {
    const toolContext = {
      toolNames: callableAgentToolNames(tools),
      capabilityToolNames,
      sandboxed,
    };
    using _ = observeDiagnosticsTimelinePhases("attempt.system-prompt.tool-context");
    const [preparedMemoryPrompt, preparedWatchedSessions] = await settleCurrentReadPreparations([
      prepareAgentMemoryPrompt({
        ...toolContext,
        enabled: effectivePromptMode === "full" && includeMemorySection,
        citationsMode: attempt.config?.memory?.citations,
        agentId: runtimePrompt.runtimeInfo.agentId,
        agentSessionKey: runtimePrompt.runtimeInfo.sessionKey,
        projectKey,
      }),
      prepareWatchedSessionsPromptAsync({
        ...toolContext,
        enabled: !params.isRawModelRun && effectivePromptMode === "full",
        includeEmptySnapshot: true,
        config: attempt.config,
        sessionKey: attempt.sessionKey,
        assertCurrent: assertPreparationCurrent,
      }),
    ] as const);
    return { preparedMemoryPrompt, preparedWatchedSessions };
  };
  phases.mark("attempt.system-prompt.context");
  const contextStartedAt = Date.now();
  const activeProjectKeys = attempt.preparedModelRuntime?.activeProjectKeys ?? [];
  const projectMemoryBudget = attempt.projectMemoryBudget ?? new ProjectMemoryBudget();
  const [
    { preparedMemoryPrompt, preparedWatchedSessions },
    projectMemoryBootstrap,
    preparedTtsPreferences,
    automationsPrompt,
  ] = await settleCurrentReadPreparations([
    prepareToolContextSections(
      initialPromptTools,
      initialCapabilities,
      sandboxInfo?.enabled === true,
    ),
    effectivePromptMode === "full" && activeProjectKeys.length > 0
      ? prepareProjectMemoryBootstrap({
          cfg: attempt.config ?? {},
          agentId: params.setup.sessionAgentId,
          activeProjectKeys,
          budget: projectMemoryBudget,
          contextFiles: params.bootstrap.contextFiles,
          context: policyPreparation.assertCurrent
            ? {
                authority: attempt.sessionKey
                  ? {
                      kind: "session",
                      sessionKey: attempt.sessionKey,
                      sessionId: attempt.sessionId,
                      sandboxed: sandboxInfo?.enabled === true,
                      audience: attempt.memoryAudience,
                    }
                  : { kind: "host", operation: "project-memory-bootstrap" },
                assertCurrent: policyPreparation.assertCurrent,
                signal: policyPreparation.signal,
              }
            : undefined,
        })
      : [],
    attempt.preparedTtsPreferences ??
      (effectivePromptMode === "full" ? prepareTtsPreferences() : undefined),
    effectivePromptMode === "full"
      ? prepareAutomationsPrompt(params.automationProfileIds)
      : undefined,
  ] as const);
  params.setup.recordPrepWait?.("system-prompt.context", contextStartedAt);
  let currentWatchedSessions = preparedWatchedSessions;
  if (params.toolUsageRankingReady && usesToolDirectoryRanking()) {
    phases.mark("attempt.system-prompt.usage-ranking");
    const rankingStartedAt = Date.now();
    await params.toolUsageRankingReady;
    params.setup.recordPrepWait?.("system-prompt.usage-ranking", rankingStartedAt);
  }
  const toolSchemaDirectoryPrompt = resolveToolSchemaDirectoryPrompt();
  let runGrantedToolsListed = !params.codeModeActive && toolSchemaDirectoryPrompt !== undefined;
  phases.mark("attempt.system-prompt.render");
  const renderStartedAt = Date.now();
  const extraPrompt = splitExtraSystemPrompt(attempt);
  const turnInstructions: RuntimeContextFragment[] =
    !params.isRawModelRun && extraPrompt.turn
      ? [buildCurrentTurnInstructions(extraPrompt.turn, params.supportsTurnInstructionReferences)]
      : [];
  const extraSystemPrompt = joinPresentTextSegments([
    await withSubagentStandingInstructions({
      sessionKey: attempt.sessionKey,
      agentId: params.setup.sessionAgentId,
      config: attempt.config,
      spawnDepth: preparedSessionEntry?.spawnDepth,
      persistent: extraPrompt.persistent,
    }),
    buildModelToolsUnavailablePrompt(params.modelToolsEnabled),
  ]);

  const readEffectiveExecPolicy = (
    sessionPermissionPolicy: PreparedSessionPermissionPolicy | undefined,
  ) =>
    preparePromptExecPolicy({
      config: attempt.config,
      agentId: params.setup.sessionAgentId,
      model: { provider: attempt.provider, id: attempt.modelId },
      execOverrides: {
        ...attempt.execOverrides,
        ...(sessionPermissionPolicy
          ? { mode: resolveSessionPermissionExecMode(sessionPermissionPolicy) }
          : {}),
      },
      sessionPermissionPolicy,
      participationCeiling: readRunOperatorAuthority(attempt)?.participationCeiling,
      scheduledExecTarget: attempt.scheduledToolPolicy?.execTarget,
      sessionId: attempt.sessionId,
    });
  const promptInputs: Parameters<typeof buildAttemptSystemPrompt>[0] = {
    isRawModelRun: params.isRawModelRun,
    transformSystemPrompt: (systemPrompt) =>
      transformProviderSystemPrompt({
        ...providerPromptContext,
        runtimeHandle: params.setup.getProviderRuntimeHandle(),
        context: { ...providerPromptContext, systemPrompt },
      }),
    embeddedSystemPrompt: {
      ...runtimePrompt,
      config: attempt.config,
      preparedModelRuntime: attempt.preparedModelRuntime,
      preparedTtsPreferences,
      prepareSessionProjectGuidance: attempt.prepareSessionProjectGuidance,
      agentId: params.setup.sessionAgentId,
      workspaceDir: params.setup.effectiveWorkspace,
      runtimeCwd: params.setup.effectiveCwd,
      sessionPermissionPolicy: params.setup.sessionPermissionPolicy,
      participationCeiling: readRunOperatorAuthority(attempt)?.participationCeiling,
      requireWorkspaceOnly: attempt.requireWorkspaceOnly || attempt.trigger === "memory",
      reasoningLevel: attempt.reasoningLevel ?? "off",
      extraSystemPrompt,
      ownerNumbers: attempt.ownerNumbers,
      reasoningTagHint,
      skillsPrompt: params.skillsPrompt,
      codeModeActive: params.codeModeActive,
      webSearchUnconfigured: params.webSearchUnconfigured?.(),
      docsPath: openClawReferences.docsPath ?? undefined,
      docsPathCandidates: openClawReferences.docsCandidates,
      ...readEffectiveExecPolicy(params.setup.sessionPermissionPolicy),
      sourcePath: openClawReferences.sourcePath ?? undefined,
      workspaceNotes: params.bootstrap.workspaceNotes.length
        ? params.bootstrap.workspaceNotes
        : undefined,
      promptMode: effectivePromptMode,
      ...resolveSessionPromptDelivery(promptDeliveryFacts),
      silentReplyPromptMode: attempt.silentReplyPromptMode,
      proactiveSubagentOrchestration: params.setup.proactiveSubagentOrchestration,
      acpEnabled: isAcpRuntimeSpawnAvailable({
        config: attempt.config,
        sandboxed: sandboxInfo?.enabled === true,
      }),
      promptSurface,
      nativeCommandGuidanceLines: listRegisteredPluginAgentPromptGuidance({
        surface: promptSurface,
      }),
      toolSchemaDirectoryPrompt,
      workerPlacement:
        params.workerPlacement ||
        readInheritedChildPlacement(attempt.sessionKey?.trim()) !== undefined,
      deferredToolsDirectlyCallable: params.deferredToolsDirectlyCallable,
      sandboxInfo,
      // oxlint-disable-next-line unicorn/no-array-sort -- The materialized set array is private.
      capabilityToolNames: [...initialCapabilities].sort(),
      tools: initialPromptTools,
      contextFiles: params.bootstrap.contextFiles,
      bootstrapMode: params.bootstrap.bootstrapMode,
      bootstrapCompleted: params.bootstrap.bootstrapCompleted,
      bootstrapTruncationNotice: buildBootstrapPromptWarningNotice(
        params.bootstrap.bootstrapPromptWarning.lines,
      ),
      includeMemorySection,
      preparedMemoryPrompt,
      automationsPrompt,
      projectMemoryBootstrap,
      activeProjectKeys,
      projectKey,
      promptContribution,
    },
  };
  const attemptSystemPrompt = await buildAttemptSystemPrompt(promptInputs);
  params.setup.recordPrepWait?.("system-prompt.render", renderStartedAt);
  let currentTurnEnvironment = attemptSystemPrompt.turnEnvironment;
  assertPreparationCurrent();
  phases.mark("attempt.system-prompt.report");
  const reportInputs: Parameters<typeof buildSystemPromptReport>[0] = {
    source: "run",
    generatedAt: Date.now(),
    modelProfile: params.modelProfile ?? attempt.runtimePlan?.modelProfile,
    sessionId: attempt.sessionId,
    sessionKey: attempt.sessionKey,
    provider: attempt.provider,
    model: attempt.modelId,
    workspaceDir: params.setup.effectiveWorkspace,
    bootstrapMaxChars: params.bootstrap.bootstrapMaxChars,
    bootstrapTotalMaxChars: params.bootstrap.bootstrapTotalMaxChars,
    bootstrapTruncation: buildBootstrapTruncationReportMeta({
      analysis: params.bootstrap.bootstrapAnalysis,
      warning: params.bootstrap.bootstrapPromptWarning,
    }),
    sandbox: params.setup.sandboxReport,
    systemPrompt: attemptSystemPrompt.systemPrompt.trim(),
    injectedWorkspaceFiles: params.bootstrap.bootstrapInjectionStats,
    skillsPrompt: attemptSystemPrompt.skillsPrompt,
    tools: params.effectiveTools,
    catalogEntries: params.toolSearchCatalogRef?.current?.entries,
  };
  const systemPromptReport = buildSystemPromptReport(reportInputs);
  params.setup.prepStages?.mark("system-prompt");

  let currentSessionPermissionPolicy = params.setup.sessionPermissionPolicy;
  const readToolPromptInputs = (offered: PromptTools, permissionChanged = false) => {
    const tools = [...offered];
    return {
      mode: attempt.permissionMode,
      sessionPermissionPolicy: currentSessionPermissionPolicy,
      tools,
      directTools: directPromptTools(tools),
      // oxlint-disable-next-line unicorn/no-array-sort -- The materialized set array is private.
      capabilities: [...readPromptCapabilities()].sort(),
      catalogEntries: params.toolSearchCatalogRef?.current?.entries,
      permissionChanged,
      usageRanking: usesToolDirectoryRanking() ? params.getUsageRanking?.() : undefined,
    };
  };
  const transforms: Array<(prompt: string) => string> = [];
  let toolPromptPreparation = {
    ...readToolPromptInputs(params.effectiveTools),
    codeModeDirectory: params.codeModeActive ? toolSchemaDirectoryPrompt : undefined,
    promise: Promise.resolve<SystemPromptRefresh>((currentSystemPrompt) => currentSystemPrompt),
  };

  return {
    runtimeChannel,
    offersReminders,
    runtimeInfo: runtimePrompt.runtimeInfo,
    systemPromptReport,
    projectMemoryBudget,
    systemPromptText: attemptSystemPrompt.systemPrompt,
    get promptCapabilityToolNames() {
      return readPromptCapabilities();
    },
    get permissionNotice(): string | undefined {
      return params.isRawModelRun ? undefined : buildPermissionNotice(attempt.permissionMode);
    },
    registerSystemPromptTransform: (
      transform: (prompt: string) => string,
      options?: { replacesBase: boolean },
    ) => {
      transforms.push(transform);
      if (options?.replacesBase) {
        // A full hook replacement drops the workspace on this attempt and every tool refresh.
        reportInputs.injectedWorkspaceFiles = [];
        systemPromptReport.injectedWorkspaceFiles = [];
        delete reportInputs.bootstrapTruncation;
        delete systemPromptReport.bootstrapTruncation;
      }
    },
    recordPublishedSystemPrompt: (prompt: string) => {
      // Hooks and session pins can replace the rendered text without changing any tool schemas.
      const published = prompt.trim();
      if (published !== reportInputs.systemPrompt) {
        reportInputs.systemPrompt = published;
        Object.assign(
          systemPromptReport,
          measureSystemPromptText(published, reportInputs.skillsPrompt),
        );
        const hasWorkspaceContext = systemPromptReport.systemPrompt.projectContextChars > 0;
        systemPromptReport.injectedWorkspaceFiles = hasWorkspaceContext
          ? reportInputs.injectedWorkspaceFiles
          : [];
        if (hasWorkspaceContext && reportInputs.bootstrapTruncation) {
          systemPromptReport.bootstrapTruncation = reportInputs.bootstrapTruncation;
        } else {
          delete systemPromptReport.bootstrapTruncation;
        }
      }
    },
    get runtimeContextFragments(): RuntimeContextFragment[] {
      const cacheReadFork =
        attempt.sessionForkRequest?.cachedReply === true ||
        attempt.sessionForkRequest?.cachePrewarm === true;
      const fragments: RuntimeContextFragment[] =
        currentTurnEnvironment && !cacheReadFork
          ? [{ kind: "runtime-instruction", text: currentTurnEnvironment }]
          : [];
      fragments.push(
        ...buildTurnDeliveryContextFragments({
          ...promptDeliveryFacts,
          messageToolAvailable: params.capabilityToolNames.has("message"),
          sourceReplyDeliveryMode: attempt.sourceReplyDeliveryMode,
          privateCompletion: attempt.privateCompletion,
          requireExplicitMessageTarget: attempt.requireExplicitMessageTarget,
          messageToolFinalByDefault: attempt.messageToolFinalByDefault,
        }),
        ...turnInstructions,
      );
      if (!params.isRawModelRun) {
        fragments.push({
          kind: "runtime-instruction",
          text: offersReminders ? REMINDER_OFFERS_ON : REMINDER_OFFERS_OFF,
        });
      }

      const participationCeiling = readRunOperatorAuthority(attempt)?.participationCeiling;
      if (participationCeiling) {
        fragments.push({
          kind: "runtime-instruction",
          text: formatParticipationAccessNote(participationCeiling),
        });
      }
      const runGrantedTools = runGrantedToolsListed
        ? (params.runGrantedToolDirectory?.() ??
          buildRunGrantedToolDirectory(params.toolSearchCatalogRef))
        : undefined;
      if (runGrantedTools) {
        fragments.push({ kind: "runtime-instruction", text: runGrantedTools });
      }
      if (currentWatchedSessions) {
        fragments.push({
          kind: "conversation-data",
          text: currentWatchedSessions.sessions.length
            ? buildWatchedSessionsPromptLines(currentWatchedSessions).join("\n").trim()
            : `${WATCHED_SESSIONS_HEADING}\nnone`,
        });
      }
      return fragments;
    },
    prepareToolPrompt: (
      effectiveTools: PromptTools = params.effectiveTools,
      options: {
        permissionChanged?: boolean;
        sessionPermissionPolicy?: PreparedSessionPermissionPolicy;
      } = {},
    ): Promise<SystemPromptRefresh> => {
      const { permissionChanged = false } = options;
      if ("sessionPermissionPolicy" in options) {
        currentSessionPermissionPolicy = options.sessionPermissionPolicy;
      }
      // Code Mode can retain the same control schemas and catalog while a
      // nested tool becomes inert. Compare the cached directory text too.
      const inputs = {
        ...readToolPromptInputs(effectiveTools, permissionChanged),
        codeModeDirectory: params.codeModeActive ? resolveToolSchemaDirectoryPrompt() : undefined,
      };
      const { mode, capabilities, catalogEntries, tools, directTools } = inputs;
      if (
        toolPromptPreparation.codeModeDirectory === inputs.codeModeDirectory &&
        toolPromptPreparation.usageRanking === inputs.usageRanking &&
        toolPromptPreparation.mode === mode &&
        toolPromptPreparation.sessionPermissionPolicy === inputs.sessionPermissionPolicy &&
        toolPromptPreparation.permissionChanged === permissionChanged &&
        toolPromptPreparation.catalogEntries === catalogEntries &&
        toolPromptPreparation.tools.length === tools.length &&
        toolPromptPreparation.tools.every((tool, index) => tool === tools[index]) &&
        toolPromptPreparation.directTools.length === directTools.length &&
        toolPromptPreparation.directTools.every((tool, index) => tool === directTools[index]) &&
        toolPromptPreparation.capabilities.length === capabilities.length &&
        toolPromptPreparation.capabilities.every((name, index) => name === capabilities[index])
      ) {
        return toolPromptPreparation.promise;
      }
      const refreshedToolSchemaDirectoryPrompt = params.codeModeActive
        ? inputs.codeModeDirectory
        : resolveToolSchemaDirectoryPrompt();
      const sandboxInfoPreparation = resolveSandboxInfo();
      const promise = (async () => {
        const refreshedSandboxInfo = await sandboxInfoPreparation;
        const { preparedWatchedSessions: refreshedWatchedSessions, ...refreshedToolContext } =
          await prepareToolContextSections(
            directTools,
            capabilities,
            refreshedSandboxInfo?.enabled === true,
          );
        const embeddedSystemPrompt = {
          ...promptInputs.embeddedSystemPrompt,
          sessionPermissionPolicy: inputs.sessionPermissionPolicy,
          ...readEffectiveExecPolicy(inputs.sessionPermissionPolicy),
          tools: directTools,
          webSearchUnconfigured: params.webSearchUnconfigured?.(),
          capabilityToolNames: capabilities,
          toolSchemaDirectoryPrompt: refreshedToolSchemaDirectoryPrompt,
          sandboxInfo: refreshedSandboxInfo,
          ...refreshedToolContext,
        };
        const nextSystemPrompt = await buildAttemptSystemPrompt({
          ...promptInputs,
          embeddedSystemPrompt,
        });
        const permissionNotice = permissionChanged ? buildPermissionNotice(mode) : undefined;
        const refresh: SystemPromptRefresh = (currentSystemPrompt) => {
          if (params.isRawModelRun) {
            return currentSystemPrompt;
          }
          assertPreparationCurrent();
          currentWatchedSessions = refreshedWatchedSessions;
          currentTurnEnvironment = nextSystemPrompt.turnEnvironment;
          runGrantedToolsListed =
            !params.codeModeActive && refreshedToolSchemaDirectoryPrompt !== undefined;
          const composed = transforms.reduce(
            (prompt, transform) => transform(prompt),
            nextSystemPrompt.systemPrompt,
          );
          const systemPrompt = permissionNotice ? `${composed}\n\n${permissionNotice}` : composed;
          reportInputs.systemPrompt = systemPrompt.trim();
          reportInputs.skillsPrompt = nextSystemPrompt.skillsPrompt;
          Object.assign(
            systemPromptReport,
            buildSystemPromptReport({
              ...reportInputs,
              generatedAt: Date.now(),
              tools,
              catalogEntries,
            }),
          );
          return systemPrompt;
        };
        refresh.freshlyRendered = !params.isRawModelRun;
        refresh.permissionNotice = params.isRawModelRun ? undefined : permissionNotice;
        return refresh;
      })();
      toolPromptPreparation = { ...inputs, promise };
      return promise;
    },
  };
}
