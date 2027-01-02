import { observeDiagnosticsTimelinePhases } from "../../../infra/diagnostics-timeline.js";
import { resolveEventSessionRoutingPolicy } from "../../../infra/event-session-routing.js";
import { captureExecRequestProcessOwnership } from "../../../infra/exec-request-context.js";
import { loadPluginManifestRegistryForPluginRegistry } from "../../../plugins/plugin-registry.js";
import { getPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { readToolGrant, isExactToolGrant } from "../../../shared/tool-grant.js";
import { isDeliverableMessageChannel } from "../../../utils/message-channel-normalize.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { createBundleLspToolRuntime } from "../../agent-bundle-lsp-runtime.js";
import { buildBundleMcpToolsFromCatalog } from "../../agent-bundle-mcp-materialize.js";
import {
  listSessionMcpNamespaces,
  loadSessionMcpConfig,
} from "../../agent-bundle-mcp-runtime-config.js";
import {
  acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "../../agent-bundle-mcp-tools.js";
import {
  profileMcpRequesterScope,
  readWebchatMcpRequester,
} from "../../agent-bundle-mcp-webchat-requester.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { wrapToolWithAbortSignal } from "../../agent-tools.abort.js";
import { wrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.wrapper.js";
import { resolveProcessToolScopeKey } from "../../bash-process-scope.js";
import { isGatewayToolAllowedWithoutAction } from "../../gateway-tool-policy.js";
import { resolveExecToolConfig } from "../../lazy-exec-tool.js";
import { filterLocalModelLeanTools } from "../../local-model-lean.js";
import { participationAllowsTool, participationToolPolicy } from "../../participation-ceiling.js";
import { recordAgentCleanupFailure } from "../../run-cleanup-timeout.js";
import { normalizeAgentRuntimeTools } from "../../runtime-plan/tools.js";
import { toolPolicyNames } from "../../tool-operation-identity.js";
import { createRuntimeToolMatcher, intersectRuntimeToolGrants } from "../../tool-policy-match.js";
import { replaceWithEffectiveToolAllowlist } from "../../tool-policy.js";
import { filterRuntimeCompatibleTools } from "../../tool-schema-projection.js";
import {
  withRuntimeToolSchemaQuarantine,
  type RuntimeToolSchemaQuarantineRecorder,
} from "../../tool-schema-quarantine.js";
import { captureFinalEffectiveCronCreatorToolAllowlist } from "../../tools/cron-tool-creator-cap.js";
import { getGatewayToolCallerIdentity } from "../../tools/gateway-caller-context.js";
import { isBuiltInMobileUiTool } from "../../tools/mobile-ui-tool-name.js";
import { hasMobileUiNodeCapabilities } from "../../tools/mobile-ui-tool.js";
import { applyFinalEffectiveToolPolicy } from "../effective-tool-policy.js";
import { log } from "../logger.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import {
  applyEmbeddedToolGrant,
  shouldCreateBundleLspRuntimeForGrant,
  shouldCreateBundleMcpRuntimeForGrant,
} from "./attempt-tool-grant.js";
import type { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import { gateEmbeddedAttemptToolsAllow } from "./attempt-tools-allow-gate.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PreparedToolBase = Awaited<ReturnType<typeof prepareEmbeddedAttemptToolBase>>;

async function readLocalOfferNodes() {
  const context = getGatewayToolCallerIdentity()?.gatewayContextResolver?.();
  if (!context || context.localEmbedded) {
    return undefined;
  }
  const { readKnownNodeCatalog } = await import("../../../gateway/node-catalog-read.js");
  return (await readKnownNodeCatalog(context.nodeRegistry).catch(() => undefined))?.nodes;
}

export async function prepareEmbeddedAttemptBundleTools(params: {
  agentDir: string;
  attempt: EmbeddedRunAttemptParams;
  setup: EmbeddedAttemptSetup;
  isRawModelRun: boolean;
  preparedToolBase: PreparedToolBase;
}) {
  using phases = observeDiagnosticsTimelinePhases("attempt.bundle-tools.normalize");
  const {
    cronCreatorToolAllowlist,
    cronCreatorToolAllowlistCaptureRef,
    effectiveToolsAllow: runtimeAllow,
    fixedListing,
    inheritedToolAllowlist,
    childToolPolicyCapture,
    additionalInheritedToolNamesRef,
    sessionEventToolNamesRef,
    localModelLeanPreserveToolNames,
    runtimeCapabilityProfile,
    toolsEnabled,
    toolsRaw,
  } = params.preparedToolBase;
  const normalizeTools = (
    tools: Parameters<typeof normalizeAgentRuntimeTools>[0]["tools"],
    recordQuarantine: RuntimeToolSchemaQuarantineRecorder,
  ) =>
    normalizeAgentRuntimeTools({
      runtimePlan: params.attempt.runtimePlan,
      tools,
      provider: params.attempt.provider,
      config: params.attempt.config,
      workspaceDir: params.setup.effectiveWorkspace,
      env: process.env,
      modelId: params.attempt.modelId,
      modelApi: params.attempt.model.api,
      model: params.attempt.model,
      runtimeHandle: params.setup.getProviderRuntimeHandle(),
      onPreNormalizationSchemaDiagnostics: (diagnostics, sourceTools) =>
        recordQuarantine({
          diagnostics,
          tools: sourceTools,
          runId: params.attempt.runId,
          agentId: params.setup.sessionAgentId,
          sessionKey: params.attempt.sessionKey,
          sessionId: params.attempt.sessionId,
        }),
    });
  const tools = await withRuntimeToolSchemaQuarantine((record) =>
    normalizeTools(toolsEnabled ? toolsRaw : [], record),
  );
  const replaysToolListing =
    params.attempt.memoryFlushPin ||
    params.attempt.sessionForkRequest?.pin ||
    params.attempt.sessionForkRequest?.preparedRequest;
  const offerNodes =
    !replaysToolListing &&
    tools.some((tool) => isBuiltInMobileUiTool(tool) || getPluginToolMeta(tool)?.nodeToolOffer)
      ? await readLocalOfferNodes()
      : undefined;
  const absentMobileUiRoute =
    offerNodes && tools.some(isBuiltInMobileUiTool) && !offerNodes.some(hasMobileUiNodeCapabilities)
      ? { otherwiseCallable: false }
      : undefined;
  const absentPluginNodeOffers = new Map<string, boolean>();
  phases.mark("attempt.bundle-tools.mcp-config");
  const auxiliaryToolsEnabled =
    toolsEnabled &&
    params.attempt.trigger !== "memory" &&
    !params.attempt.disableTools &&
    !params.isRawModelRun &&
    runtimeCapabilityProfile.policy.globalPolicy?.deny?.some((name) => name.trim() === "*") !==
      true;
  const participationCeiling = readRunOperatorAuthority(params.attempt)?.participationCeiling;
  const effectiveToolsAllow = params.attempt.exactToolGrant ?? runtimeAllow;
  let clientTools = auxiliaryToolsEnabled ? params.attempt.clientTools : undefined;
  if (clientTools && effectiveToolsAllow) {
    const matchesRuntime = createRuntimeToolMatcher(effectiveToolsAllow);
    clientTools = clientTools.filter((definition) => matchesRuntime(definition.function.name));
  }
  if (clientTools && participationCeiling) {
    clientTools = clientTools.filter((tool) =>
      participationAllowsTool(participationCeiling!, tool.function.name),
    );
  }
  const participationAllow =
    participationCeiling && participationToolPolicy(participationCeiling).allow;
  const runGrant = readToolGrant(params.attempt);
  const bundleToolsAllow =
    participationAllow && runGrant
      ? intersectRuntimeToolGrants(runGrant, participationAllow)
      : (runGrant ?? participationAllow);
  const bundleRuntimeAllow = fixedListing ? undefined : bundleToolsAllow;
  const bundleLspAllow = fixedListing ? participationAllow || undefined : bundleToolsAllow;
  const bundleMetadataSnapshot = params.setup.getCurrentAttemptPluginMetadataSnapshot();
  const bundleManifestRegistry =
    bundleMetadataSnapshot?.pluginIds === undefined
      ? bundleMetadataSnapshot?.manifestRegistry
      : undefined;
  const mcpConfig = {
    workspaceDir: params.setup.effectiveWorkspace,
    cfg: params.attempt.config,
    manifestRegistry: bundleManifestRegistry,
    toolOverrides: params.attempt.toolOverrides,
    toolDenylist: fixedListing
      ? runtimeCapabilityProfile.policy.sessionToolDenylist
      : runtimeCapabilityProfile.policy.explicitToolDenylist,
  };
  let resolvedMcp: ReturnType<typeof loadSessionMcpConfig> | undefined;
  const resolveMcp = () => {
    mcpConfig.manifestRegistry ??= loadPluginManifestRegistryForPluginRegistry({
      workspaceDir: mcpConfig.workspaceDir,
      config: mcpConfig.cfg,
      includeDisabled: true,
    });
    return (resolvedMcp ??= loadSessionMcpConfig({ ...mcpConfig, logDiagnostics: false }));
  };
  const bundleMcpAllowed = shouldCreateBundleMcpRuntimeForGrant({
    toolsEnabled: auxiliaryToolsEnabled,
    toolsAllow: bundleRuntimeAllow,
    resolveConfiguredMcpNamespaces: () => {
      if (isExactToolGrant(bundleRuntimeAllow)) {
        return listSessionMcpNamespaces(resolveMcp());
      }
      const configuredNames = Object.keys(mcpConfig.cfg?.mcp?.servers ?? {});
      return configuredNames.length ? listSessionMcpNamespaces(resolveMcp(), configuredNames) : [];
    },
  });
  const bundleMcpEnabled =
    bundleMcpAllowed && Object.keys(resolveMcp().loaded.mcpServers).length > 0;
  phases.mark("attempt.bundle-tools.mcp-acquire");
  const webchatRequester = bundleMcpEnabled ? readWebchatMcpRequester(params.attempt) : undefined;
  const messageChannel = params.attempt.messageChannel ?? params.attempt.messageProvider;
  const bundleMcpAcquisition = bundleMcpEnabled
    ? await acquireSessionMcpRuntime({
        ...mcpConfig,
        storeAdmission:
          !params.attempt.sessionManager && params.attempt.sessionPersistence !== "detached"
            ? params.attempt.admittedRunContext.operationalRunInstance
            : undefined,
        sessionId: params.attempt.sessionId,
        sessionKey: params.attempt.sessionKey,
        agentId: params.setup.sessionAgentId,
        agentDir: params.agentDir,
        requesterSenderId: params.attempt.senderId,
        agentAccountId: params.attempt.agentAccountId,
        messageChannel,
        ...(webchatRequester && profileMcpRequesterScope(webchatRequester)),
        assertRequesterCurrent: webchatRequester?.assertCurrent,
      })
    : undefined;
  phases.mark("attempt.bundle-tools.mcp-materialize");
  const { attempt } = params;
  const execConfig = resolveExecToolConfig({
    cfg: attempt.config,
    agentId: params.setup.sessionAgentId,
  });
  const taskSessionKey = attempt.sessionKey?.trim() || attempt.sessionId;
  const taskDefaults = {
    config: attempt.config,
    agentId: params.setup.sessionAgentId,
    runId: attempt.runId,
    sessionId: attempt.sessionId,
    sessionKey: taskSessionKey,
    scopeKey: resolveProcessToolScopeKey({ sessionKey: taskSessionKey }),
    allowBackground:
      !attempt.oneShotCliRun &&
      attempt.trigger !== "cron" &&
      !participationCeiling &&
      tools.some((tool) => tool.name === "process"),
    sessionsYieldAvailabilityRef: { value: tools.some((tool) => tool.name === "sessions_yield") },
    backgroundMs: execConfig.backgroundMs,
    cleanupMs: execConfig.cleanupMs,
    memoryReserveMiB: execConfig.memoryReserveMiB,
    admissionFloorMiB: execConfig.admissionFloorMiB,
    admissionMaxWaitMs: execConfig.admissionMaxWaitMs,
    eventRouting: resolveEventSessionRoutingPolicy({
      cfg: attempt.config,
      sessionKey: taskSessionKey,
      channel: attempt.messageProvider ?? attempt.messageChannel,
      accountId: attempt.agentAccountId,
    }),
    messageProvider: attempt.messageProvider ?? attempt.messageChannel,
    currentChannelId: attempt.currentChannelId,
    currentMessagingTarget: attempt.currentMessagingTarget,
    currentThreadTs: attempt.currentThreadTs,
    accountId: attempt.agentAccountId,
    requestOwners: captureExecRequestProcessOwnership(attempt)(false).requestOwners,
  };
  const reservedToolNames = [
    ...tools.map((tool) => tool.name),
    ...(clientTools?.map((tool) => tool.function.name) ?? []),
  ];
  const bundleMcpRuntime = bundleMcpAcquisition
    ? await materializeBundleMcpToolsForRun({
        ...bundleMcpAcquisition,
        manifestRegistry: mcpConfig.manifestRegistry,
        pluginIdsByServer: resolveMcp().loaded.pluginIdsByServer,
        assertRequesterCurrent: webchatRequester?.assertCurrent,
        agentId: params.setup.sessionAgentId,
        operatorConnect: params.attempt.config
          ? {
              cfg: params.attempt.config,
              metadata: bundleMetadataSnapshot,
              senderIsOwner: params.attempt.senderIsOwner,
              chatType: params.attempt.chatType,
              toolOverrides: params.attempt.toolOverrides,
              toolDenylist: runtimeCapabilityProfile.policy.explicitToolDenylist,
            }
          : undefined,
        ...(isDeliverableMessageChannel(messageChannel ?? "")
          ? {
              questionDelivery: {
                onBlockReply: params.attempt.onBlockReply,
                onPartialReply: params.attempt.onPartialReply,
                onToolResult: params.attempt.onToolResult,
              },
            }
          : {}),
        followTask: async (...task) => {
          const { followMcpTask } = await import("../../mcp-task-background.js");
          return await followMcpTask(taskDefaults, ...task);
        },
        reservedToolNames,
      })
    : undefined;
  let bundleLspRuntime: Awaited<ReturnType<typeof createBundleLspToolRuntime>> | undefined;
  try {
    phases.mark("attempt.bundle-tools.lsp");
    const bundleLspEnabled = shouldCreateBundleLspRuntimeForGrant({
      toolsEnabled: auxiliaryToolsEnabled,
      toolsAllow: bundleLspAllow,
    });
    bundleLspRuntime = bundleLspEnabled
      ? await createBundleLspToolRuntime({
          workspaceDir: params.setup.effectiveWorkspace,
          cfg: params.attempt.config,
          abortSignal: params.attempt.abortSignal,
          manifestRegistry: bundleManifestRegistry,
          reservedToolNames: [
            ...reservedToolNames,
            ...(bundleMcpRuntime?.tools.map((tool) => tool.name) ?? []),
          ],
        })
      : undefined;
    phases.mark("attempt.bundle-tools.policy");
    const applyRuntimeAllowlist = (bundleTools: typeof toolsRaw) =>
      applyEmbeddedToolGrant(bundleTools, effectiveToolsAllow, {
        toolMeta: (tool) => getPluginToolMeta(tool),
      });
    const applyBundlePolicy = (bundledTools: typeof toolsRaw, listing = false) =>
      applyFinalEffectiveToolPolicy({
        bundledTools,
        config: params.attempt.config,
        workspaceDir: params.setup.effectiveWorkspace,
        metadataSnapshot: bundleMetadataSnapshot,
        conversationCapabilityProfile: runtimeCapabilityProfile,
        warn: (message) => log.warn(message),
        fixedListing: listing,
      });
    const listRuntimeAllowlist = (bundleTools: typeof toolsRaw) =>
      fixedListing
        ? gateEmbeddedAttemptToolsAllow(bundleTools, effectiveToolsAllow, {
            toolMeta: getPluginToolMeta,
          })
        : applyRuntimeAllowlist(bundleTools);
    const filteredBundledTools = applyBundlePolicy(
      [
        ...listRuntimeAllowlist(bundleMcpRuntime?.tools ?? []),
        ...listRuntimeAllowlist(bundleLspRuntime?.tools ?? []),
      ],
      fixedListing,
    );
    if (bundleMcpRuntime?.restrictAppTools) {
      bundleMcpRuntime.restrictAppTools(
        applyBundlePolicy(
          applyRuntimeAllowlist(bundleMcpRuntime.appTools ?? bundleMcpRuntime.tools),
        ),
      );
    }
    phases.mark("attempt.bundle-tools.bundle-normalize");
    const normalizedBundledTools = (
      filteredBundledTools.length > 0
        ? await withRuntimeToolSchemaQuarantine((record) =>
            normalizeTools(filteredBundledTools, record),
          )
        : filteredBundledTools
    ).map((tool) => wrapToolWithBeforeToolCallHook(tool, params.preparedToolBase.toolHookContext));
    const bundledToolNames = new Set(
      [bundleMcpRuntime, bundleLspRuntime].flatMap(
        (runtime) => runtime?.tools.map((tool) => tool.name) ?? [],
      ),
    );
    const signIn = bundleMcpAcquisition?.runtime.requesterConnect;
    const signInTools = signIn
      ? applyBundlePolicy(
          applyRuntimeAllowlist(
            signIn.authorizedServerNames.flatMap((server) =>
              buildBundleMcpToolsFromCatalog({
                catalog: {
                  ...signIn.catalog,
                  tools: signIn.catalog.tools.filter(({ serverName }) => serverName === server),
                },
                reservedToolNames: [
                  ...reservedToolNames,
                  ...(bundleMcpRuntime?.tools ?? [])
                    .filter((tool) => getPluginToolMeta(tool)?.mcp?.serverName !== server)
                    .map((tool) => tool.name),
                ],
              }),
            ),
          ),
        )
      : [];
    const projectTools = (
      coreTools: typeof toolsRaw,
      recordQuarantine: RuntimeToolSchemaQuarantineRecorder,
    ) => {
      const projectedTools = filterLocalModelLeanTools({
        tools: [...coreTools, ...normalizedBundledTools].map((tool) =>
          wrapToolWithAbortSignal(tool, params.preparedToolBase.toolAbortSignal),
        ),
        config: params.attempt.config,
        agentId: params.setup.sessionAgentId,
        preserveToolNames: localModelLeanPreserveToolNames,
      });
      const schemaProjection = filterRuntimeCompatibleTools(projectedTools);
      const executable = schemaProjection.tools.filter(isAgentToolExecutionAvailable);
      if (absentMobileUiRoute) {
        absentMobileUiRoute.otherwiseCallable = executable.some(isBuiltInMobileUiTool);
      }
      absentPluginNodeOffers.clear();
      if (offerNodes) {
        for (const tool of schemaProjection.tools) {
          const requirement = getPluginToolMeta(tool)?.nodeToolOffer;
          if (
            requirement &&
            !offerNodes.some((node) => {
              const platform = node.platform?.toLowerCase().split(/\s/u, 1)[0];
              return (
                (!requirement.platform || !platform || platform === requirement.platform) &&
                (!node.commands ||
                  requirement.commands.every((command) => node.commands?.includes(command)))
              );
            })
          ) {
            absentPluginNodeOffers.set(tool.name, isAgentToolExecutionAvailable(tool));
          }
        }
      }
      captureFinalEffectiveCronCreatorToolAllowlist(
        cronCreatorToolAllowlist,
        cronCreatorToolAllowlistCaptureRef,
        executable,
        (tool) => getPluginToolMeta(tool),
      );
      if (childToolPolicyCapture?.refresh || inheritedToolAllowlist?.length) {
        const finalTools = [
          ...executable,
          ...applyEmbeddedToolGrant(
            toolsEnabled
              ? [
                  ...additionalInheritedToolNamesRef.map((name) => ({ name })),
                  ...(params.preparedToolBase.hasNativeWebSearch &&
                  isGatewayToolAllowedWithoutAction("web_search", params.attempt.config)
                    ? [{ name: "web_search" }]
                    : []),
                ]
              : [],
            effectiveToolsAllow,
          ),
        ];
        if (childToolPolicyCapture?.refresh) {
          childToolPolicyCapture.refresh(finalTools);
        } else {
          replaceWithEffectiveToolAllowlist(inheritedToolAllowlist, finalTools);
        }
      }
      recordQuarantine({
        diagnostics: schemaProjection.diagnostics,
        tools: projectedTools,
        runId: params.attempt.runId,
        agentId: params.setup.sessionAgentId,
        sessionKey: params.attempt.sessionKey,
        sessionId: params.attempt.sessionId,
      });
      return params.preparedToolBase.messageToolAvailable &&
        !absentMobileUiRoute &&
        absentPluginNodeOffers.size === 0
        ? schemaProjection.tools
        : schemaProjection.tools.filter(
            (tool) =>
              (params.preparedToolBase.messageToolAvailable || tool.name !== "message") &&
              (!absentMobileUiRoute || !isBuiltInMobileUiTool(tool)) &&
              !absentPluginNodeOffers.has(tool.name),
          );
    };
    const readCoreGrant = () =>
      sessionEventToolNamesRef.map((name) => ({
        name,
        source: toolsRaw.find((tool) => toolPolicyNames(tool).includes(name)),
      }));
    let coreGrant = readCoreGrant();
    const settleSessionEventTools = (callable: typeof toolsRaw, toolsAllow?: string[]) => {
      const callableNames = new Set(callable.flatMap(toolPolicyNames));
      const allowed = new Set(
        applyEmbeddedToolGrant(coreGrant, toolsAllow, {
          toolMeta: ({ source }) => source && getPluginToolMeta(source),
        }).map(({ name }) => name),
      );
      const coreNames = coreGrant
        .filter(
          ({ name, source }) =>
            allowed.has(name) || callableNames.has(name) || (name === "web_search" && !source),
        )
        .map(({ name }) => name);
      const bundledNames = [
        ...callable.filter(
          (tool) => bundledToolNames.has(tool.name) && isAgentToolExecutionAvailable(tool),
        ),
        ...applyEmbeddedToolGrant(signInTools, toolsAllow, { toolMeta: getPluginToolMeta }),
      ].flatMap(toolPolicyNames);
      sessionEventToolNamesRef.splice(0, Infinity, ...coreNames, ...bundledNames);
    };
    phases.mark("attempt.bundle-tools.project");
    const uncompactedEffectiveTools = await withRuntimeToolSchemaQuarantine((record) =>
      projectTools(tools, record),
    );
    return {
      bundleLspRuntime,
      bundleMcpRuntime,
      ...(absentMobileUiRoute ? { absentMobileUiRoute } : {}),
      ...(offerNodes ? { absentPluginNodeOffers } : {}),
      requesterMcpListingKey: bundleMcpAcquisition?.runtime.requesterConnect?.requesterListingKey,
      clientTools,
      tools,
      uncompactedEffectiveTools,
      settleSessionEventTools,
      refreshTools: (recordQuarantine: RuntimeToolSchemaQuarantineRecorder) => {
        coreGrant = readCoreGrant();
        const nextTools = normalizeTools(toolsEnabled ? toolsRaw : [], recordQuarantine);
        tools.splice(0, tools.length, ...nextTools);
        const nextEffectiveTools = projectTools(tools, recordQuarantine);
        uncompactedEffectiveTools.splice(
          0,
          uncompactedEffectiveTools.length,
          ...nextEffectiveTools,
        );
      },
    };
  } catch (error) {
    phases.mark("attempt.bundle-tools.cleanup");
    const cleanup = await Promise.allSettled(
      [bundleMcpRuntime, bundleLspRuntime].map(async (runtime) => await runtime?.dispose()),
    );
    if (cleanup.some((result) => result.status === "rejected")) {
      recordAgentCleanupFailure();
    }
    throw error;
  }
}
