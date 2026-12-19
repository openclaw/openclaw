import fs from "node:fs/promises";
import os from "node:os";
import { isAcpRuntimeSpawnAvailable } from "../../acp/runtime/availability.js";
import { getMachineDisplayName } from "../../infra/machine-name.js";
import { resolveRuntimeOsLabel } from "../../infra/os-summary.js";
import { listRegisteredPluginAgentPromptGuidance } from "../../plugins/command-registry-state.js";
import { attachModelProviderRuntimePluginHandle } from "../../plugins/provider-hook-runtime.js";
import { extractModelCompat } from "../../plugins/provider-model-compat.js";
import { transformProviderSystemPrompt } from "../../plugins/provider-runtime.js";
import { getPluginToolMeta } from "../../plugins/tool-metadata.js";
import { toolGrantNames, toolGrantPolicy } from "../../shared/tool-grant.js";
import { isReasoningTagProvider } from "../../utils/provider-utils.js";
import { createBundleLspToolRuntime } from "../agent-bundle-lsp-runtime.js";
import { createBundleMcpToolRuntime } from "../agent-bundle-mcp-tools.js";
import { isAgentToolExecutionAvailable } from "../agent-tool-availability.js";
import { createOpenClawCodingToolsInternalAsync } from "../agent-tools.async.js";
import { ensureAuthProfileStoreWithoutExternalProfilesAsync } from "../auth-profiles/store-runtime.js";
import { listActiveProcessSessionReferences } from "../bash-process-references.js";
import { resolveProcessToolScopeKey } from "../bash-process-scope.js";
import {
  buildBootstrapBudgetState,
  buildBootstrapInjectionStats,
  buildBootstrapPromptWarningNotice,
} from "../bootstrap-budget.js";
import {
  makeBootstrapWarn,
  resolveBootstrapContextForRun,
  resolveContextInjectionMode,
} from "../bootstrap-files.js";
import { prepareConversationCapabilityProfile } from "../conversation-capability-profile.js";
import { resolveOpenClawReferencePaths } from "../docs-path.js";
import { prepareBootstrapProfileBudget } from "../embedded-agent-helpers/bootstrap.js";
import { resolveExecConfigState } from "../exec-defaults.js";
import { prepareAgentMemoryPrompt } from "../memory-prompt-prepare.js";
import { applyAuthHeaderOverride, applyLocalNoAuthHeaderOverride } from "../model-auth.js";
import { supportsModelTools } from "../model-tool-support.js";
import { resolvePermittedOperatorCyberAccessPrograms } from "../operator-access-program.js";
import { getPreparedModelRuntimeAuthStore } from "../prepared-model-runtime-auth.js";
import { resolveAgentPromptSurfaceForSessionKey } from "../prompt-surface.js";
import { resolveRuntimeChannelPromptContext } from "../runtime-capabilities.js";
import {
  buildAgentRuntimePlan,
  resolvePreparedProviderRuntimeHandle,
} from "../runtime-plan/build.js";
import {
  resolveSessionPermissionExecMode,
  SESSION_PERMISSION_BY_EXEC_MODE,
} from "../session-permission-exec-mode.js";
import { prepareRunSessionPermissionPolicy } from "../session-permission-policy.js";
import { isSessionProjectMoveEligible } from "../session-project-guidance.js";
import { resolveRuntimeShell } from "../shell-utils.js";
import {
  buildConfiguredAgentSystemPrompt,
  callableAgentToolNames,
} from "../system-prompt-config.js";
import { resolveRuntimeAgentName } from "../system-prompt-params.js";
import { toolPolicyRestrictsTools } from "../tool-policy.js";
import {
  filterProviderNormalizableTools,
  filterRuntimeCompatibleTools,
} from "../tool-schema-projection.js";
import { logRuntimeToolSchemaQuarantine } from "../tool-schema-quarantine.js";
import { prepareWatchedSessionsPromptAsync } from "../watched-sessions-prompt.js";
import { resolveCompactionContextTokenBudget } from "./compaction-runtime-context.js";
import type { DirectCompactionPreparation } from "./direct-compaction-preparation.js";
import { applyFinalEffectiveToolPolicy } from "./effective-tool-policy.js";
import { log } from "./logger.js";
import { prepareAttemptAccessPrograms } from "./run/access-program.js";
import { resolvePromptModeForSession } from "./run/attempt-prompt-helpers.js";
import { resolveAttemptSpawnWorkspaceDir } from "./run/attempt-thread-helpers.js";
import { applyEmbeddedToolGrant } from "./run/attempt-tool-grant.js";
import { resolveEmbeddedBootstrapWorkspace } from "./run/bootstrap-workspace.js";
import { buildEmbeddedSandboxInfo, resolveEmbeddedSandboxInfoExecPolicy } from "./sandbox-info.js";
import { prepareEmbeddedSkills } from "./skill-runtime.js";
import { collectAllowedToolNames } from "./tool-name-allowlist.js";
import { mapThinkingLevelForProvider } from "./utils.js";

export type PreparedCompactionCleanup = {
  disposeToolRuntimes: () => Promise<void>;
  restoreSkillEnvironment: () => void;
};

export async function buildPreparedCompactionRuntime(
  prepared: DirectCompactionPreparation,
  onCleanupReady: (cleanup: PreparedCompactionCleanup) => void,
) {
  const {
    params,
    runId,
    agentDir,
    provider,
    contextConfigProvider,
    modelId,
    preparedHarnessRuntime,
    thinkLevel,
    runtimeModel,
    apiKeyInfo,
    runtimeApiKey,
    runtimeAuthProfileStore,
    resolvedRuntimeAuthPlan,
    hasRuntimeAuthExchange,
    resolvedWorkspace,
    sandboxSessionKey,
    sandboxAgentId,
    sandbox,
    effectiveWorkspace,
    effectiveCwd,
    sessionAgentId,
  } = prepared;
  const participationCeiling = params.pluginExecutionAuthority?.participationCeiling;
  const mode = params.execOverrides?.mode
    ? SESSION_PERMISSION_BY_EXEC_MODE[params.execOverrides.mode]
    : (params.permissionMode ?? params.sessionEntry?.permissionMode);
  const root =
    participationCeiling?.source?.root ?? params.sessionRoot ?? params.sessionEntry?.sessionRoot;
  const sessionPermissionPolicy =
    mode || participationCeiling
      ? await prepareRunSessionPermissionPolicy({
          mode,
          fullAccessConsentSessionId: params.sessionEntry?.fullAccessConsentSessionId,
          root: root ?? (await fs.realpath(resolvedWorkspace)),
          pluginExecutionAuthority: params.pluginExecutionAuthority,
          config: params.config,
          agentId: sessionAgentId,
          sandboxAvailable: sandbox?.enabled === true,
          execOverrides: params.execOverrides,
        })
      : undefined;
  const execOverrides = sessionPermissionPolicy
    ? { ...params.execOverrides, mode: resolveSessionPermissionExecMode(sessionPermissionPolicy) }
    : params.execOverrides;
  let restoreSkillEnv: (() => void) | undefined;
  let bundleMcpRuntime: Awaited<ReturnType<typeof createBundleMcpToolRuntime>> | undefined;
  let bundleLspRuntime: Awaited<ReturnType<typeof createBundleLspToolRuntime>> | undefined;
  const disposeToolRuntimes = async () => {
    const runtimes = [bundleMcpRuntime, bundleLspRuntime];
    bundleMcpRuntime = undefined;
    bundleLspRuntime = undefined;
    for (const runtime of runtimes) {
      try {
        await runtime?.dispose();
      } catch {}
    }
  };
  const restoreSkillEnvironment = () => {
    const restore = restoreSkillEnv;
    restoreSkillEnv = undefined;
    restore?.();
  };
  onCleanupReady({ disposeToolRuntimes, restoreSkillEnvironment });

  try {
    const preparedSkills = await prepareEmbeddedSkills({
      assertCurrent: () => params.abortSignal?.throwIfAborted(),
      attempt: {
        config: params.config,
        bootstrapWorkspaceDir: params.bootstrapWorkspaceDir,
        skillsSnapshot: params.skillsSnapshot,
      },
      effectiveWorkspace,
      sandbox,
      sessionAgentId,
      includeCodeModeSkills: false,
    });
    restoreSkillEnv = preparedSkills.restoreSkillEnv;
    const { skillsSnapshotForRun, skillReadResources, skillUsagePaths, skillsPrompt } =
      preparedSkills;

    const sessionLabel = params.sessionKey ?? params.sessionId;
    const resolvedMessageProvider = params.messageChannel ?? params.messageProvider;
    const contextInjectionMode = resolveContextInjectionMode(params.config, sessionAgentId);
    const contextTokenBudget = resolveCompactionContextTokenBudget({
      config: params.config,
      provider: contextConfigProvider,
      modelId,
      model: runtimeModel,
      requestedTokenBudget: params.contextTokenBudget,
      fallbackTokenBudget: params.tokenBudget,
    });
    const modelWithAuth = applyAuthHeaderOverride(
      applyLocalNoAuthHeaderOverride(runtimeModel, { apiKey: runtimeApiKey }),
      hasRuntimeAuthExchange ? null : apiKeyInfo,
      params.config,
    );
    const providerRuntimeHandle = resolvePreparedProviderRuntimeHandle({
      provider,
      modelId,
      config: params.config,
      workspaceDir: effectiveWorkspace,
      providerRuntimeHandle: params.runtimePlan?.providerRuntimeHandle,
      metadataSnapshot: params.preparedModelRuntime.metadataSnapshot,
    });
    const effectiveModel = attachModelProviderRuntimePluginHandle(
      modelWithAuth,
      providerRuntimeHandle,
    );
    const reuseFullRuntimePlan = params.runtimePlan?.auth === resolvedRuntimeAuthPlan;
    const accessPrograms = reuseFullRuntimePlan
      ? undefined
      : await prepareAttemptAccessPrograms({
          preparedModelRuntime: params.preparedModelRuntime,
          authProfileId: apiKeyInfo.profileId,
          authProfileStore: runtimeAuthProfileStore,
          provider,
          modelId,
          auth: resolvedRuntimeAuthPlan,
          runtimeId: preparedHarnessRuntime,
        });
    const preparedRuntimePlan =
      (reuseFullRuntimePlan ? params.runtimePlan : undefined) ??
      buildAgentRuntimePlan({
        provider,
        modelId,
        model: effectiveModel,
        modelApi: effectiveModel.api,
        providerRuntimeHandle,
        harnessId: preparedHarnessRuntime,
        harnessRuntime: preparedHarnessRuntime,
        authProfileMode: resolvedRuntimeAuthPlan.selectedAuthMode,
        sessionAuthProfileId: resolvedRuntimeAuthPlan.forwardedAuthProfileId,
        sessionAuthProfileSource: resolvedRuntimeAuthPlan.forwardedAuthProfileSource,
        sessionAuthProfileCandidateIds: resolvedRuntimeAuthPlan.forwardedAuthProfileCandidateIds,
        modelRoute: resolvedRuntimeAuthPlan.modelRoute,
        config: params.config,
        workspaceDir: effectiveWorkspace,
        agentDir,
        agentId: sessionAgentId,
        thinkingLevel: mapThinkingLevelForProvider(thinkLevel, effectiveModel),
        cyberAccessPrograms: accessPrograms?.(),
        permittedCyberAccessPrograms: resolvePermittedOperatorCyberAccessPrograms(
          params.pluginExecutionAuthority,
        ),
      });
    const runtimePlan = reuseFullRuntimePlan
      ? preparedRuntimePlan
      : { ...preparedRuntimePlan, auth: resolvedRuntimeAuthPlan };
    const profileBudget = prepareBootstrapProfileBudget(
      runtimePlan.modelProfile?.workspaceContext?.defaults,
    );
    const workspace =
      contextInjectionMode === "never"
        ? undefined
        : await resolveEmbeddedBootstrapWorkspace({ ...params, sessionRoot: root }, prepared);
    const { bootstrapFiles, contextFiles } = !workspace
      ? { bootstrapFiles: [], contextFiles: [] }
      : await resolveBootstrapContextForRun({
          profileBudget,
          workspaceDir: workspace.workspaceDir,
          executionWorkspaceDir: workspace.executionWorkspaceDir,
          config: params.config,
          sessionKey: params.sessionKey,
          sessionId: params.sessionId,
          chatType: params.chatType,
          agentId: sessionAgentId,
          warn: makeBootstrapWarn({
            sessionLabel,
            workspaceDir: workspace.workspaceDir,
            warn: (message) => log.warn(message),
          }),
        });
    const bootstrapInjectionStats = buildBootstrapInjectionStats({
      bootstrapFiles,
      injectedFiles: contextFiles,
      profileBudget,
    });
    const bootstrapBudget = buildBootstrapBudgetState({
      config: params.config,
      agentId: sessionAgentId,
      files: bootstrapInjectionStats,
    });
    const bootstrapTruncationNotice = buildBootstrapPromptWarningNotice(
      bootstrapBudget.bootstrapPromptWarning.lines,
    );
    const promptContextFiles = workspace?.remapContextFiles(contextFiles) ?? contextFiles;
    const spawnWorkspaceDir =
      effectiveCwd !== effectiveWorkspace
        ? resolvedWorkspace
        : resolveAttemptSpawnWorkspaceDir({
            sandbox,
            resolvedWorkspace,
          });
    const conversationContext = {
      config: params.config,
      sessionKey: sandboxSessionKey,
      runSessionKey: params.sessionKey?.trim() || params.sessionId,
      sessionId: params.sessionId,
      runId: params.runId,
      agentDir,
      agentAccountId: params.agentAccountId,
      scheduledToolPolicy: params.scheduledToolPolicy,
      messageProvider: resolvedMessageProvider,
      chatType: params.chatType,
      requesterOrigin: params.requesterOrigin,
      operatorProfileId: params.operatorProfileId,
      pluginExecutionAuthority: params.pluginExecutionAuthority,
      conversationId: params.conversationId,
      messageThreadId: params.messageThreadId,
      memberRoleIds: params.memberRoleIds,
      groupId: params.groupId,
      groupChannel: params.groupChannel,
      groupSpace: params.groupSpace,
      spawnedBy: params.spawnedBy,
      senderId: params.senderId,
      senderName: params.senderName,
      senderUsername: params.senderUsername,
      senderE164: params.senderE164,
      modelProvider: effectiveModel.provider,
      modelId,
      modelApi: effectiveModel.api,
      modelContextWindowTokens: contextTokenBudget,
      workspaceDir: effectiveWorkspace,
      cwd: effectiveCwd,
      spawnWorkspaceDir,
      skillsSnapshot: skillsSnapshotForRun,
      // Lean filters tools during construction. Applying the grant only to the
      // finished prompt cannot recover a tool already removed from that list.
      runtimeToolAllowlist: toolGrantNames(params.toolsAllow),
    };
    const runtimeCapabilityProfile = await prepareConversationCapabilityProfile({
      ...conversationContext,
      agentId: sandboxAgentId,
      conversationToolPolicy: params.conversationToolPolicy,
      runtimePluginToolGrant: params.runtimePluginToolGrant,
      senderIsOwner: params.senderIsOwner,
      sandboxToolPolicy: sandbox?.tools,
      inputProvenance: params.inputProvenance,
      trustedInternalHandoff: params.trustedInternalHandoff,
      pluginMetadataSnapshot: params.preparedModelRuntime.metadataSnapshot,
    });
    // Saved schemas can still form the cache prefix. Only currently callable
    // tools may contribute recovery guidance to the next turn.
    const toolsEnabled = !params.disableTools && supportsModelTools(effectiveModel);
    const authProfileStore = toolsEnabled
      ? (getPreparedModelRuntimeAuthStore(params.preparedModelRuntime) ??
        (await ensureAuthProfileStoreWithoutExternalProfilesAsync(agentDir)))
      : undefined;
    params.abortSignal?.throwIfAborted();
    const skillInstructionDeliveryCache = new Map<string, Promise<boolean>>();
    const toolsRaw = toolsEnabled
      ? await createOpenClawCodingToolsInternalAsync(
          {
            ...conversationContext,
            authProfileStore,
            agentId: sessionAgentId,
            exec: {
              ...execOverrides,
              config: params.config,
              elevated: params.bashElevated,
            },
            sandbox,
            sessionPermissionPolicy,
            requireWorkspaceOnly: params.requireWorkspaceOnly,
            clientCaps: params.clientCaps,
            pinnedWidgetAuthoring: params.pinnedWidgetAuthoring,
            oneShotCliRun: params.oneShotCliRun,
            senderIsOwner: params.senderIsOwner,
            allowGatewaySubagentBinding: params.allowGatewaySubagentBinding,
            sessionProjectMoveEligible: isSessionProjectMoveEligible(
              params.config,
              sessionAgentId,
              params.sessionEntry,
              params.cwd?.trim() || resolvedWorkspace,
            ),
            webSearchEnabled: params.toolOverrides?.webSearch !== false,
            sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
            modelHasVision: effectiveModel.input?.includes("image") ?? false,
            modelCompat: extractModelCompat(effectiveModel),
            // Compaction is nested maintenance, not an active turn owner; it cannot
            // schedule or drain continuation work without corrupting the parent turn.
            disableContinuationTools: true,
            skillUsagePaths,
            skillInstructionDeliveryCache,
            conversationCapabilityProfile: runtimeCapabilityProfile,
            preparedModelRuntime: params.preparedModelRuntime,
          },
          skillReadResources,
        )
      : [];
    const runtimePlanModelContext = {
      workspaceDir: effectiveWorkspace,
      modelApi: effectiveModel.api,
      model: effectiveModel,
    };
    const toolDiagnosticContext = {
      runId,
      agentId: sessionAgentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
    };
    const normalizeToolSchemas = async (
      sourceTools: typeof toolsRaw,
      source: "core" | "bundle",
    ) => {
      const projection = filterProviderNormalizableTools(sourceTools);
      if (source === "core" || projection.diagnostics.length > 0) {
        await logRuntimeToolSchemaQuarantine({
          ...toolDiagnosticContext,
          diagnostics: projection.diagnostics,
          tools: sourceTools,
        });
      }
      return source === "core" || sourceTools.length > 0
        ? runtimePlan.tools.normalize([...projection.tools], runtimePlanModelContext)
        : sourceTools;
    };
    const tools = await normalizeToolSchemas(toolsRaw, "core");
    bundleMcpRuntime = toolsEnabled
      ? await createBundleMcpToolRuntime({
          workspaceDir: effectiveWorkspace,
          cfg: params.config,
          reservedToolNames: tools.map((tool) => tool.name),
        })
      : undefined;
    bundleLspRuntime = toolsEnabled
      ? await createBundleLspToolRuntime({
          workspaceDir: effectiveWorkspace,
          cfg: params.config,
          abortSignal: params.abortSignal,
          reservedToolNames: [
            ...tools.map((tool) => tool.name),
            ...(bundleMcpRuntime?.tools.map((tool) => tool.name) ?? []),
          ],
        })
      : undefined;
    const filteredBundledTools = applyFinalEffectiveToolPolicy({
      bundledTools: [...(bundleMcpRuntime?.tools ?? []), ...(bundleLspRuntime?.tools ?? [])],
      config: params.config,
      conversationCapabilityProfile: runtimeCapabilityProfile,
      warn: (message) => log.warn(message),
    });
    const normalizedBundledTools = await normalizeToolSchemas(filteredBundledTools, "bundle");
    const projectedEffectiveTools = [...tools, ...normalizedBundledTools];
    const toolSchemaProjection = filterRuntimeCompatibleTools(projectedEffectiveTools);
    await logRuntimeToolSchemaQuarantine({
      ...toolDiagnosticContext,
      diagnostics: toolSchemaProjection.diagnostics,
      tools: projectedEffectiveTools,
    });
    const effectiveTools = [...toolSchemaProjection.tools];
    const allowedToolNames = collectAllowedToolNames({
      tools: effectiveTools.filter(isAgentToolExecutionAvailable),
    });
    const promptPolicyRestricted = toolPolicyRestrictsTools(toolGrantPolicy(params.toolsAllow));
    const promptTools = applyEmbeddedToolGrant(effectiveTools, params.toolsAllow, {
      toolMeta: (tool) => getPluginToolMeta(tool),
    });
    const promptAllowedToolNames = collectAllowedToolNames({
      tools: promptTools.filter(isAgentToolExecutionAvailable),
    });
    runtimePlan.tools.logDiagnostics(effectiveTools, runtimePlanModelContext);
    const machineName = await getMachineDisplayName();
    const {
      runtimeChannel,
      runtimeCapabilities,
      reactionGuidance,
      messageToolHints,
      customInlineButtonHint,
    } = resolveRuntimeChannelPromptContext({
      cfg: params.config,
      channel: params.messageChannel ?? params.messageProvider,
      accountId: params.agentAccountId,
      requester: params,
    });

    const runtimeInfo = {
      agentId: sessionAgentId,
      agentName: params.config ? resolveRuntimeAgentName(params.config, sessionAgentId) : undefined,
      sessionKey: params.sessionKey,
      host: machineName,
      os: resolveRuntimeOsLabel(),
      arch: os.arch(),
      node: process.version,
      model: `${provider}/${modelId}`,
      shell: await resolveRuntimeShell({
        execHost: resolveExecConfigState({
          cfg: params.config,
          agentId: sessionAgentId,
          sessionKey: params.sessionKey,
          sessionEntry: params.sessionEntry,
          execOverrides,
        }).host,
        sandboxed: sandbox?.enabled,
      }),
      channel: runtimeChannel,
      chatType: params.chatType,
      capabilities: runtimeCapabilities,
      customInlineButtonHint,
      blind: params.sessionEntry?.blindPrompt,
      activeProcessSessions: listActiveProcessSessionReferences({
        scopeKey: resolveProcessToolScopeKey({
          sessionKey: params.sessionKey,
          sessionId: params.sessionId,
          agentId: sessionAgentId,
        }),
      }),
    };
    if (sandbox?.enabled) {
      params.abortSignal?.throwIfAborted();
    }
    const sandboxInfoExecPolicy =
      sandbox?.enabled && params.bashElevated?.enabled === true
        ? await resolveEmbeddedSandboxInfoExecPolicy(
            {
              config: params.config,
              agentId: sessionAgentId,
              sessionKey: params.sessionKey,
              permissionMode: sessionPermissionPolicy?.mode,
              sandboxAvailable: sandbox.enabled,
              execOverrides,
            },
            { signal: params.abortSignal },
          )
        : undefined;
    const sandboxInfo = buildEmbeddedSandboxInfo(
      sandbox,
      params.bashElevated,
      sandboxInfoExecPolicy,
    );
    const reasoningTagHint = isReasoningTagProvider(provider, {
      config: params.config,
      workspaceDir: effectiveWorkspace,
      env: process.env,
      modelId,
      modelApi: effectiveModel.api,
      model: effectiveModel,
    });
    const promptSurface = resolveAgentPromptSurfaceForSessionKey(params.sessionKey);
    const promptMode = promptPolicyRestricted
      ? "minimal"
      : resolvePromptModeForSession(params.sessionKey);
    const nativeCommandGuidanceLines = listRegisteredPluginAgentPromptGuidance({
      surface: promptSurface,
    });
    const openClawReferences = await resolveOpenClawReferencePaths({
      sandbox,
      workspaceDir: effectiveWorkspace,
      argv1: process.argv[1],
      cwd: effectiveCwd,
      moduleUrl: import.meta.url,
    });
    const buildPromptContributionContext = () => ({
      config: params.config,
      agentDir,
      workspaceDir: effectiveWorkspace,
      provider,
      modelId,
      promptMode,
      runtimeChannel,
      runtimeCapabilities,
      agentId: sessionAgentId,
    });
    const promptContribution = runtimePlan.prompt.resolveSystemPromptContribution(
      buildPromptContributionContext(),
    );
    const preparedMemoryPrompt = await prepareAgentMemoryPrompt({
      enabled: promptMode === "full",
      toolNames: callableAgentToolNames(promptTools),
      citationsMode: params.config?.memory?.citations,
      agentId: runtimeInfo.agentId,
      agentSessionKey: runtimeInfo.sessionKey,
      sandboxed: sandboxInfo?.enabled === true,
    });
    const preparedWatchedSessions = await prepareWatchedSessionsPromptAsync({
      enabled: promptMode === "full",
      config: params.config,
      sessionKey: params.sessionKey,
      sandboxed: sandboxInfo?.enabled === true,
      toolNames: callableAgentToolNames(promptTools),
      capabilityToolNames: promptAllowedToolNames,
      assertCurrent: () => params.abortSignal?.throwIfAborted(),
    });
    const activeProjectKeys = params.preparedModelRuntime?.activeProjectKeys ?? [];
    const { prepareTtsPreferences } = await import("../../tts/tts-preferences.js");
    const preparedTtsPreferences =
      promptMode === "full" ? await prepareTtsPreferences() : undefined;
    const buildSystemPromptText = async () => {
      const builtSystemPrompt = await buildConfiguredAgentSystemPrompt({
        preparedTtsPreferences,
        config: params.config,
        preparedModelRuntime: params.preparedModelRuntime,
        agentId: sessionAgentId,
        workspaceDir: effectiveWorkspace,
        runtimeCwd: effectiveCwd,
        reasoningLevel: params.reasoningLevel ?? "off",
        extraSystemPrompt: params.extraSystemPrompt,
        ownerNumbers: params.ownerNumbers,
        reasoningTagHint,
        skillsPrompt: promptPolicyRestricted ? undefined : skillsPrompt,
        docsPath: openClawReferences.docsPath ?? undefined,
        sourcePath: openClawReferences.sourcePath ?? undefined,
        promptMode,
        promptSurface,
        sourceReplyDeliveryMode: params.sourceReplyDeliveryMode,
        acpEnabled: isAcpRuntimeSpawnAvailable({
          config: params.config,
          sandboxed: sandboxInfo?.enabled === true,
        }),
        runtimeInfo,
        reactionGuidance,
        messageToolHints,
        sandboxInfo,
        tools: promptTools,
        capabilityToolNames: [...promptAllowedToolNames],
        contextFiles: promptContextFiles,
        bootstrapTruncationNotice,
        activeProjectKeys,
        preparedMemoryPrompt,
        preparedWatchedSessions,
        promptContribution,
        nativeCommandGuidanceLines,
      });
      return transformProviderSystemPrompt({
        provider,
        config: params.config,
        workspaceDir: effectiveWorkspace,
        context: {
          ...buildPromptContributionContext(),
          systemPrompt: builtSystemPrompt,
        },
      });
    };

    return {
      ...prepared,
      contextTokenBudget,
      effectiveModel,
      runtimePlan,
      runtimePlanModelContext,
      effectiveTools,
      allowedToolNames,
      capabilityToolNames: promptAllowedToolNames,
      buildSystemPromptText,
      resolvedMessageProvider,
    };
  } catch (err) {
    restoreSkillEnvironment();
    throw err;
  }
}

export type PreparedCompactionRuntime = Awaited<ReturnType<typeof buildPreparedCompactionRuntime>>;
