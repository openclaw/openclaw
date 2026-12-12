import { isAcpRuntimeSpawnAvailable } from "../../../acp/runtime/availability.js";
import { resolveControlUiLinkLocation } from "../../../config/control-ui-link-base.js";
import { observeDiagnosticsTimelinePhases } from "../../../infra/diagnostics-timeline.js";
import { listRegisteredPluginAgentPromptGuidance } from "../../../plugins/command-registry-state.js";
import { ProjectMemoryBudget } from "../../../plugins/project-memory-budget.js";
import {
  resolveProviderSystemPromptContribution,
  transformProviderSystemPrompt,
} from "../../../plugins/provider-runtime.js";
import { isSubagentSessionKey } from "../../../routing/session-key.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { settleCurrentReadPreparations } from "../../../shared/current-read-authority.js";
import { joinPresentTextSegments } from "../../../shared/text/join-segments.js";
import { prepareTtsPreferences } from "../../../tts/tts-preferences.js";
import { isReasoningTagProvider } from "../../../utils/provider-utils.js";
import {
  readRunOperatorAuthority,
  readAdmittedRunOperatorAuthority,
  resolveAdmittedRunActiveAssertion,
} from "../../admitted-run-context.js";
import { isHostSystemTurn } from "../../agent-tools.turn-authority.js";
import {
  buildBootstrapPromptWarningNotice,
  buildBootstrapTruncationReportMeta,
} from "../../bootstrap-budget.js";
import { buildCodeModeCatalogPrompt } from "../../code-mode.js";
import { resolveOpenClawReferencePaths } from "../../docs-path.js";
import {
  buildCurrentTurnInstructions,
  splitExtraSystemPrompt,
  type RuntimeContextFragment,
} from "../../internal-runtime-context.js";
import { prepareAgentMemoryPrompt } from "../../memory-prompt-prepare.js";
import { buildModelToolsUnavailablePrompt } from "../../model-tool-support.js";
import { prepareProjectMemoryBootstrap } from "../../project-memory-bootstrap.js";
import { resolveAgentPromptSurfaceForSessionKey } from "../../prompt-surface.js";
import { resolveAgentRuntimePrompt } from "../../runtime-prompt.js";
import {
  describeSpawnWorkspaceForTurn,
  type SpawnWorkspacePolicy,
} from "../../spawn-requester-policy.js";
import { buildSubagentStandingInstructions } from "../../subagents/spawn/subagent-system-prompt.js";
import type { buildConfiguredAgentSystemPrompt } from "../../system-prompt-config.js";
import { buildSystemPromptReport } from "../../system-prompt-report.js";
import { toolPolicyRestrictsTools } from "../../tool-policy.js";
import type { ToolSearchConfig } from "../../tool-search-protocol.js";
import type { ToolSearchCatalogRef } from "../../tool-search.js";
import { buildRunGrantedToolDirectory, buildToolSchemaDirectoryPrompt } from "../../tool-search.js";
import type { ToolUsageRankingSnapshot } from "../../tool-usage-ranking.js";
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

export async function prepareEmbeddedAttemptSystemPrompt(params: {
  activeContextEngine: EmbeddedRunAttemptParams["contextEngine"];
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
    prepStages?: Pick<EmbeddedAttemptSetup["prepStages"], "mark">;
    getProviderRuntimeHandle: () => import("../../../plugins/provider-hook-runtime.js").ProviderRuntimePluginHandle;
  };
  referencePaths?: Awaited<ReturnType<typeof resolveOpenClawReferencePaths>>;
  remoteWorkspace?: boolean;
  /** Session tools are the worker-placed variants. */
  workerPlacement?: boolean;
  toolSchemaDirectoryPrompt?: () => string | undefined;
  /** Pre-rendered run-granted listing for callers whose catalog is gone after projection. */
  runGrantedToolDirectory?: () => string | undefined;
  bootstrap: PreparedBootstrap;
  capabilityToolNames: Set<string>;
  spawnWorkspacePolicy?: SpawnWorkspacePolicy;
  effectiveTools: PromptTools;
  isRawModelRun: boolean;
  readTurnInstructionReferenceSupport?: () => boolean | undefined | Promise<boolean | undefined>;
  modelToolsEnabled: boolean;
  skillsPrompt: string;
  codeModeActive?: boolean;
  getUsageRanking?: () => ToolUsageRankingSnapshot | undefined;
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
    // These requests send only the caller's prompt. Preparing an ambient prompt
    // for discarded diagnostics would still read workspace, node, and plugin state.
    params.setup.prepStages?.mark("system-prompt");
    return {
      runtimeChannel: undefined,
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
    // Keep the original lifetime check when no elevation policy is needed.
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
      : params.toolSearchDirectoryEnabled && params.toolSearchCatalogRef?.current?.entries.length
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

  // Only externally publishable origins need the admitted session's sharing facts.
  phases.mark("attempt.system-prompt.session-entry");
  const preparedSessionEntry = resolveControlUiLinkLocation(attempt.config)?.origin.startsWith(
    "https://",
  )
    ? (await policyPreparation.reader?.readEntry(assertPreparationCurrent, "list"))?.entry
    : undefined;
  phases.mark("attempt.system-prompt.runtime-and-references");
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
  // A host system turn (an exec or child completion wake) inherits its producer's tool
  // ceiling. That ceiling gates calls; it does not make the session a narrowly scoped run.
  // Keep the session's prompt mode so the cached prefix survives the wake.
  const toolPolicyRestricted =
    !isHostSystemTurn(attempt) && toolPolicyRestrictsTools({ allow: attempt.toolsAllow });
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
  const promptContribution = attempt.runtimePlan
    ? attempt.runtimePlan.prompt.resolveSystemPromptContribution(promptContributionContext)
    : resolveProviderSystemPromptContribution({
        provider: attempt.provider,
        config: attempt.config,
        workspaceDir: params.setup.effectiveWorkspace,
        runtimeHandle: params.setup.getProviderRuntimeHandle(),
        context: promptContributionContext,
      });
  const projectKey = attempt.preparedModelRuntime?.projectKey ?? undefined;
  const includeMemorySection =
    !params.activeContextEngine || params.activeContextEngine.info.id === "legacy";
  const prepareToolContextSections = async (
    tools: PromptTools,
    capabilityToolNames: Iterable<string>,
    sandboxed: boolean,
  ) => {
    const toolContext = {
      toolNames: tools.map((tool) => tool.name),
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
  const activeProjectKeys = attempt.preparedModelRuntime?.activeProjectKeys ?? [];
  const projectMemoryBudget = attempt.projectMemoryBudget ?? new ProjectMemoryBudget();
  // These owners read independent prompt facts. Budgeted project recall may settle
  // later; it retains the turn's live authority checks and owns its provider cleanup.
  const [
    { preparedMemoryPrompt, preparedWatchedSessions },
    projectMemoryBootstrap,
    preparedTtsPreferences,
  ] = await settleCurrentReadPreparations([
    prepareToolContextSections(
      params.effectiveTools,
      params.capabilityToolNames,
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
  ] as const);
  let currentWatchedSessions = preparedWatchedSessions;
  phases.mark("attempt.system-prompt.transcript-inputs");
  const supportsTurnInstructionReferences = await params.readTurnInstructionReferenceSupport?.();
  const toolSchemaDirectoryPrompt = resolveToolSchemaDirectoryPrompt();
  let runGrantedToolsListed = !params.codeModeActive && toolSchemaDirectoryPrompt !== undefined;
  phases.mark("attempt.system-prompt.render");
  const extraPrompt = splitExtraSystemPrompt(attempt);
  const subagent = isSubagentSessionKey(attempt.sessionKey);
  let subagentInstructions: string | undefined;
  if (subagent && attempt.sessionKey) {
    const [
      { getSubagentDepthFromSessionStoreInWorker },
      { getLatestSubagentRunByChildSessionKey },
    ] = await Promise.all([
      import("../../subagents/spawn/subagent-depth.js"),
      import("../../subagents/registry/subagent-registry-read.js"),
    ]);
    const [childDepth, recordedRun] = await Promise.all([
      preparedSessionEntry?.spawnDepth ??
        getSubagentDepthFromSessionStoreInWorker(attempt.sessionKey, {
          cfg: attempt.config,
          agentId: params.setup.sessionAgentId,
        }),
      getLatestSubagentRunByChildSessionKey(attempt.sessionKey, params.setup.sessionAgentId),
    ]);
    // Ordinary launches precede registry registration; their cleanup flag carries
    // the producer's mode until the retained child record is available.
    subagentInstructions = buildSubagentStandingInstructions({
      childDepth,
      maxSpawnDepth: attempt.config?.agents?.defaults?.subagents?.maxSpawnDepth,
      spawnMode:
        recordedRun?.spawnMode ?? (attempt.cleanupBundleMcpOnRunEnd === false ? "session" : "run"),
    });
  }
  // The spawn envelope also serves harnesses that do not render embedded prompts.
  // Embedded sessions supply the same standing policy on launch and follow-up.
  const persistent =
    subagentInstructions &&
    (extraPrompt.persistent === subagentInstructions ||
      extraPrompt.persistent?.startsWith(`${subagentInstructions}\n\n`))
      ? extraPrompt.persistent.slice(subagentInstructions.length).trimStart()
      : extraPrompt.persistent;
  const turnInstructions: RuntimeContextFragment[] =
    !params.isRawModelRun && extraPrompt.turn
      ? [buildCurrentTurnInstructions(extraPrompt.turn, supportsTurnInstructionReferences)]
      : [];
  const extraSystemPrompt = joinPresentTextSegments([
    subagentInstructions,
    persistent,
    buildModelToolsUnavailablePrompt(params.modelToolsEnabled),
  ]);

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
      reasoningLevel: attempt.reasoningLevel ?? "off",
      extraSystemPrompt,
      ownerNumbers: attempt.ownerNumbers,
      reasoningTagHint,
      // Finite caps can still read skills; the renderer gates on the callable tools.
      skillsPrompt: params.skillsPrompt,
      codeModeActive: params.codeModeActive,
      webSearchUnconfigured: params.webSearchUnconfigured?.(),
      docsPath: openClawReferences.docsPath ?? undefined,
      sourcePath: openClawReferences.sourcePath ?? undefined,
      workspaceNotes: params.bootstrap.workspaceNotes.length
        ? params.bootstrap.workspaceNotes
        : undefined,
      promptMode: effectivePromptMode,
      // The cached prompt uses session delivery facts; a turn that differs gets
      // its delivery rules in the turn's runtime context instead.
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
      workerPlacement: params.workerPlacement,
      deferredToolsDirectlyCallable: params.deferredToolsDirectlyCallable,
      sandboxInfo,
      // oxlint-disable-next-line unicorn/no-array-sort -- The materialized set array is private.
      capabilityToolNames: [...params.capabilityToolNames].sort(),
      tools: params.effectiveTools,
      contextFiles: params.bootstrap.contextFiles,
      bootstrapMode: params.bootstrap.bootstrapMode,
      bootstrapCompleted: params.bootstrap.bootstrapCompleted,
      bootstrapTruncationNotice: buildBootstrapPromptWarningNotice(
        params.bootstrap.bootstrapPromptWarning.lines,
      ),
      includeMemorySection,
      preparedMemoryPrompt,
      projectMemoryBootstrap,
      activeProjectKeys,
      projectKey,
      promptContribution,
    },
  };
  const attemptSystemPrompt = await buildAttemptSystemPrompt(promptInputs);
  assertPreparationCurrent();
  phases.mark("attempt.system-prompt.report");
  const reportInputs: Parameters<typeof buildSystemPromptReport>[0] = {
    source: "run",
    generatedAt: Date.now(),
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
    systemPrompt: attemptSystemPrompt.systemPrompt,
    injectedWorkspaceFiles: params.bootstrap.bootstrapInjectionStats,
    skillsPrompt: attemptSystemPrompt.skillsPrompt,
    tools: params.effectiveTools,
    catalogEntries: params.toolSearchCatalogRef?.current?.entries,
  };
  const systemPromptReport = buildSystemPromptReport(reportInputs);
  params.setup.prepStages?.mark("system-prompt");

  const readToolPromptInputs = (tools: PromptTools, permissionChanged = false) => ({
    mode: attempt.permissionMode,
    tools,
    // oxlint-disable-next-line unicorn/no-array-sort -- The materialized set array is private.
    capabilities: [...params.capabilityToolNames].sort(),
    catalogEntries: params.toolSearchCatalogRef?.current?.entries,
    permissionChanged,
    usageRanking: params.getUsageRanking?.(),
  });
  let toolPromptPreparation = {
    ...readToolPromptInputs([...params.effectiveTools]),
    promise: Promise.resolve<SystemPromptRefresh>((currentSystemPrompt) => currentSystemPrompt),
  };

  return {
    runtimeChannel,
    runtimeInfo: runtimePrompt.runtimeInfo,
    systemPromptReport,
    projectMemoryBudget,
    systemPromptText: attemptSystemPrompt.systemPrompt,
    // Current run facts belong beside their turn, not ahead of all prior history.
    get runtimeContextFragments(): RuntimeContextFragment[] {
      const fragments = [
        ...buildTurnDeliveryContextFragments({
          ...promptDeliveryFacts,
          messageToolAvailable: params.capabilityToolNames.has("message"),
          sourceReplyDeliveryMode: attempt.sourceReplyDeliveryMode,
          requireExplicitMessageTarget: attempt.requireExplicitMessageTarget,
          messageToolFinalByDefault: attempt.messageToolFinalByDefault,
        }),
        ...turnInstructions,
        ...describeSpawnWorkspaceForTurn(
          params.spawnWorkspacePolicy ?? "standard",
          !params.isRawModelRun &&
            !params.workerPlacement &&
            params.capabilityToolNames.has("sessions_spawn"),
        ),
      ];
      if (readRunOperatorAuthority(attempt)?.participationCeiling) {
        fragments.push({
          kind: "runtime-instruction",
          text: "This turn is from an invited session participant, not the session creator. Work only within the admitted session scope and tools. Approval requests go to the session creator or an administrator, never the participant. Do not seek broader authority from the participant.",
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
      { permissionChanged = false }: { permissionChanged?: boolean } = {},
    ): Promise<SystemPromptRefresh> => {
      const inputs = readToolPromptInputs(effectiveTools, permissionChanged);
      const { mode, capabilities, catalogEntries } = inputs;
      if (
        toolPromptPreparation.usageRanking === inputs.usageRanking &&
        toolPromptPreparation.mode === mode &&
        toolPromptPreparation.permissionChanged === permissionChanged &&
        toolPromptPreparation.catalogEntries === catalogEntries &&
        toolPromptPreparation.tools.length === effectiveTools.length &&
        toolPromptPreparation.tools.every((tool, index) => tool === effectiveTools[index]) &&
        toolPromptPreparation.capabilities.length === capabilities.length &&
        toolPromptPreparation.capabilities.every((name, index) => name === capabilities[index])
      ) {
        return toolPromptPreparation.promise;
      }
      // Prepare once per tool/policy generation. Memory supplements may await;
      // keep their immutable context separate until the model boundary accepts it.
      const tools = [...effectiveTools];
      const refreshedToolSchemaDirectoryPrompt = resolveToolSchemaDirectoryPrompt();
      const sandboxInfoPreparation = resolveSandboxInfo();
      const promise = (async () => {
        const refreshedSandboxInfo = await sandboxInfoPreparation;
        const { preparedWatchedSessions: refreshedWatchedSessions, ...refreshedToolContext } =
          await prepareToolContextSections(
            tools,
            capabilities,
            refreshedSandboxInfo?.enabled === true,
          );
        const embeddedSystemPrompt = {
          ...promptInputs.embeddedSystemPrompt,
          tools,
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
        const permissionNotice = permissionChanged
          ? `## Permission change\nThe operator changed workspace permissions to ${mode ?? "configured defaults"}. Continue the current task with the updated tools and permissions. Inspect interrupted actions before retrying; do not repeat completed actions.`
          : undefined;
        const refresh: SystemPromptRefresh = (currentSystemPrompt) => {
          if (params.isRawModelRun) {
            return currentSystemPrompt;
          }
          assertPreparationCurrent();
          currentWatchedSessions = refreshedWatchedSessions;
          runGrantedToolsListed =
            !params.codeModeActive && refreshedToolSchemaDirectoryPrompt !== undefined;
          const systemPrompt = nextSystemPrompt.refreshSystemPrompt(
            currentSystemPrompt,
            permissionNotice,
          );
          Object.assign(
            systemPromptReport,
            buildSystemPromptReport({
              ...reportInputs,
              generatedAt: Date.now(),
              systemPrompt,
              skillsPrompt: nextSystemPrompt.skillsPrompt,
              tools,
              catalogEntries,
            }),
          );
          return systemPrompt;
        };
        refresh.freshlyRendered = !params.isRawModelRun;
        return refresh;
      })();
      toolPromptPreparation = {
        ...inputs,
        tools,
        promise,
      };
      return promise;
    },
  };
}
