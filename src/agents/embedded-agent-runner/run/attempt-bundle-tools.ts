import { observeDiagnosticsTimelinePhases } from "../../../infra/diagnostics-timeline.js";
import { getPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { readRunOperatorAuthority } from "../../admitted-run-context.js";
import { createBundleLspToolRuntime } from "../../agent-bundle-lsp-runtime.js";
import { TOOL_NAME_SEPARATOR } from "../../agent-bundle-mcp-names.js";
import { loadSessionMcpConfig } from "../../agent-bundle-mcp-runtime-config.js";
import {
  acquireSessionMcpRuntime,
  materializeBundleMcpToolsForRun,
} from "../../agent-bundle-mcp-tools.js";
import {
  profileMcpRequesterScope,
  readWebchatMcpRequester,
} from "../../agent-bundle-mcp-webchat-requester.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { bindAgentToolSourceExecutionGuard } from "../../agent-tool-source-execution-guard.js";
import { wrapToolWithAbortSignal } from "../../agent-tools.abort.js";
import { wrapToolWithBeforeToolCallHook } from "../../agent-tools.before-tool-call.wrapper.js";
import { createDelegatedToolExecutionAssertion } from "../../agent-tools.caller.js";
import { captureEffectiveChildToolPolicy } from "../../agent-tools.inheritance.js";
import { filterLocalModelLeanTools } from "../../local-model-lean.js";
import { participationAllowsTool, participationToolPolicy } from "../../participation-ceiling.js";
import { recordAgentCleanupFailure } from "../../run-cleanup-timeout.js";
import { normalizeAgentRuntimeTools } from "../../runtime-plan/tools.js";
import { createRuntimeToolMatcher } from "../../tool-policy-match.js";
import {
  attachToolAllowlistIntersection,
  readToolAllowlistIntersection,
} from "../../tool-policy.js";
import { filterRuntimeCompatibleTools } from "../../tool-schema-projection.js";
import {
  withRuntimeToolSchemaQuarantine,
  type RuntimeToolSchemaQuarantineRecorder,
} from "../../tool-schema-quarantine.js";
import { captureFinalEffectiveCronCreatorToolAllowlist } from "../../tools/cron-tool-creator-cap.js";
import { applyFinalEffectiveToolPolicy } from "../effective-tool-policy.js";
import { log } from "../logger.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import {
  applyEmbeddedAttemptToolsAllow,
  shouldCreateBundleLspRuntimeForAttempt,
  shouldCreateBundleMcpRuntimeForAttempt,
} from "./attempt-tool-construction-plan.js";
import type { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import { gateEmbeddedAttemptToolsAllow } from "./attempt-tools-allow-gate.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PreparedToolBase = Awaited<ReturnType<typeof prepareEmbeddedAttemptToolBase>>;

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
    effectiveToolsAllow,
    fixedListing,
    inheritedToolAllowlist,
    requesterToolAllowlist,
    inheritedToolDenylist,
    requesterToolDenylist,
    additionalInheritedToolNamesRef,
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
  phases.mark("attempt.bundle-tools.mcp-config");
  const auxiliaryToolsEnabled =
    toolsEnabled &&
    params.attempt.trigger !== "memory" &&
    !params.attempt.disableTools &&
    !params.isRawModelRun &&
    runtimeCapabilityProfile.policy.globalPolicy?.deny?.some((name) => name.trim() === "*") !==
      true;
  const participationCeiling = readRunOperatorAuthority(params.attempt)?.participationCeiling;
  let clientTools = auxiliaryToolsEnabled ? params.attempt.clientTools : undefined;
  // Client functions share the attempt's authority; filter before their names
  // can reserve bundled tools or enter deferred catalogs and provider requests.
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
  const bundleToolsAllow = participationAllow
    ? attachToolAllowlistIntersection(
        [...participationAllow],
        [
          ...readToolAllowlistIntersection(participationAllow)!,
          ...(params.attempt.toolsAllow
            ? (readToolAllowlistIntersection(params.attempt.toolsAllow) ?? [
                params.attempt.toolsAllow,
              ])
            : []),
        ],
      )
    : params.attempt.toolsAllow;
  // A fixed session listing builds bundle tools whatever this turn's run allowlist says, so a
  // later turn can call them; the allowlist refuses them below. Participation still narrows.
  const bundleRuntimeAllow = fixedListing ? participationAllow || undefined : bundleToolsAllow;
  const bundleMetadataSnapshot = params.setup.getCurrentAttemptPluginMetadataSnapshot();
  // Scoped registries are partial views; only complete snapshots can bypass bundle discovery.
  const bundleManifestRegistry =
    bundleMetadataSnapshot?.pluginIds === undefined
      ? bundleMetadataSnapshot?.manifestRegistry
      : undefined;
  const mcpConfig = {
    workspaceDir: params.setup.effectiveWorkspace,
    cfg: params.attempt.config,
    manifestRegistry: bundleManifestRegistry,
    toolOverrides: params.attempt.toolOverrides,
    // A fixed listing connects servers only sender or group policy denies; the turn gates calls.
    toolDenylist: fixedListing
      ? runtimeCapabilityProfile.policy.sessionToolDenylist
      : runtimeCapabilityProfile.policy.explicitToolDenylist,
  };
  let resolvedMcp: ReturnType<typeof loadSessionMcpConfig> | undefined;
  const resolveMcp = () =>
    (resolvedMcp ??= loadSessionMcpConfig({ ...mcpConfig, logDiagnostics: false }));
  const bundleMcpAllowed = shouldCreateBundleMcpRuntimeForAttempt({
    toolsEnabled: auxiliaryToolsEnabled,
    toolsAllow: bundleRuntimeAllow,
    resolveConfiguredMcpNamespaces: () => {
      const configuredNames = Object.keys(mcpConfig.cfg?.mcp?.servers ?? {});
      if (configuredNames.length === 0) {
        return [];
      }
      const { loaded, safeServerNamesByServer } = resolveMcp();
      // Use the complete merged declaration order: bundled peers can own a
      // collision suffix before a configured server. This does not connect MCP.
      return configuredNames.flatMap((name) => {
        const safeName = Object.hasOwn(loaded.mcpServers, name)
          ? safeServerNamesByServer.get(name)
          : undefined;
        return safeName ? [`${safeName}${TOOL_NAME_SEPARATOR}`] : [];
      });
    },
  });
  const bundleMcpEnabled =
    bundleMcpAllowed && Object.keys(resolveMcp().loaded.mcpServers).length > 0;
  phases.mark("attempt.bundle-tools.mcp-acquire");
  const webchatRequester = bundleMcpEnabled ? readWebchatMcpRequester(params.attempt) : undefined;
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
        messageChannel: params.attempt.messageChannel ?? params.attempt.messageProvider,
        ...(webchatRequester && profileMcpRequesterScope(webchatRequester)),
        assertRequesterCurrent: webchatRequester?.assertCurrent,
      })
    : undefined;
  phases.mark("attempt.bundle-tools.mcp-materialize");
  const bundleMcpRuntime = bundleMcpAcquisition
    ? await materializeBundleMcpToolsForRun({
        ...bundleMcpAcquisition,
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
        reservedToolNames: [
          ...tools.map((tool) => tool.name),
          ...(clientTools?.map((tool) => tool.function.name) ?? []),
        ],
      })
    : undefined;
  let bundleLspRuntime: Awaited<ReturnType<typeof createBundleLspToolRuntime>> | undefined;
  try {
    phases.mark("attempt.bundle-tools.lsp");
    const bundleLspEnabled = shouldCreateBundleLspRuntimeForAttempt({
      toolsEnabled: auxiliaryToolsEnabled,
      toolsAllow: bundleRuntimeAllow,
    });
    bundleLspRuntime = bundleLspEnabled
      ? await createBundleLspToolRuntime({
          workspaceDir: params.setup.effectiveWorkspace,
          cfg: params.attempt.config,
          abortSignal: params.attempt.abortSignal,
          manifestRegistry: bundleManifestRegistry,
          reservedToolNames: [
            ...tools.map((tool) => tool.name),
            ...(clientTools?.map((tool) => tool.function.name) ?? []),
            ...(bundleMcpRuntime?.tools.map((tool) => tool.name) ?? []),
          ],
        })
      : undefined;
    phases.mark("attempt.bundle-tools.policy");
    const applyRuntimeAllowlist = (bundleTools: typeof toolsRaw) =>
      applyEmbeddedAttemptToolsAllow(bundleTools, effectiveToolsAllow, {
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
    // A fixed session listing keeps bundled tools the run allowlist omits and refuses them.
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
      // The view outlives this attempt; capture policy against the complete MCP catalog now.
      bundleMcpRuntime.restrictAppTools(
        applyBundlePolicy(
          applyRuntimeAllowlist(bundleMcpRuntime.appTools ?? bundleMcpRuntime.tools),
        ),
      );
    }
    phases.mark("attempt.bundle-tools.bundle-normalize");
    const delegationAssertionForTool = createDelegatedToolExecutionAssertion({
      config: params.attempt.config,
      capabilityProfile: runtimeCapabilityProfile,
    });
    const normalizedBundledTools = (
      filteredBundledTools.length > 0
        ? await withRuntimeToolSchemaQuarantine((record) =>
            normalizeTools(filteredBundledTools, record),
          )
        : filteredBundledTools
    ).map((tool) => {
      const assertDelegationCurrent = delegationAssertionForTool(tool);
      return wrapToolWithBeforeToolCallHook(
        assertDelegationCurrent
          ? bindAgentToolSourceExecutionGuard(tool, assertDelegationCurrent)
          : tool,
        params.preparedToolBase.toolHookContext,
      );
    });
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
      // Listed tools this turn refuses are never delegated or captured as authority.
      const executable = schemaProjection.tools.filter(isAgentToolExecutionAvailable);
      // Cron is constructed before bundled tools; capture only the executable
      // surface that survived provider normalization and schema quarantine.
      captureFinalEffectiveCronCreatorToolAllowlist(
        cronCreatorToolAllowlist,
        cronCreatorToolAllowlistCaptureRef,
        executable,
        (tool) => getPluginToolMeta(tool),
      );
      if (inheritedToolAllowlist) {
        // Runtime availability limits this turn; independently approved workspace
        // capabilities remain delegable under the same final runtime cap.
        const inheritableTools = [
          ...executable,
          ...applyEmbeddedAttemptToolsAllow(
            toolsEnabled ? additionalInheritedToolNamesRef.map((name) => ({ name })) : [],
            effectiveToolsAllow,
          ),
        ];
        captureEffectiveChildToolPolicy({
          capabilityProfile: runtimeCapabilityProfile,
          tools: inheritableTools,
          inheritedToolAllowlist,
          requesterToolAllowlist,
          inheritedToolDenylist,
          requesterToolDenylist,
        });
      }
      recordQuarantine({
        diagnostics: schemaProjection.diagnostics,
        tools: projectedTools,
        runId: params.attempt.runId,
        agentId: params.setup.sessionAgentId,
        sessionKey: params.attempt.sessionKey,
        sessionId: params.attempt.sessionId,
      });
      // Presentation-only absence must not become a delegated capability denial.
      // Capture after final policy/quarantine, then omit from the model surface. Availability
      // comes from session and config facts (source channel, configured routes), so a fixed
      // listing stays fixed for the session.
      return params.preparedToolBase.messageToolAvailable
        ? schemaProjection.tools
        : schemaProjection.tools.filter((tool) => tool.name !== "message");
    };
    phases.mark("attempt.bundle-tools.project");
    const uncompactedEffectiveTools = await withRuntimeToolSchemaQuarantine((record) =>
      projectTools(tools, record),
    );
    return {
      bundleLspRuntime,
      bundleMcpRuntime,
      requesterMcpListingKey: bundleMcpAcquisition?.runtime.requesterConnect?.requesterListingKey,
      clientTools,
      tools,
      uncompactedEffectiveTools,
      refreshTools: (recordQuarantine: RuntimeToolSchemaQuarantineRecorder) => {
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
