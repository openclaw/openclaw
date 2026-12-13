import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { emitTrustedDiagnosticEvent } from "../../../infra/diagnostic-events.js";
import {
  isCodeModeDiagnosticEnabled,
  logCodeModeDiagnostic,
} from "../../../logging/code-mode-diagnostic.js";
import { getPluginToolMeta } from "../../../plugins/tool-metadata.js";
import {
  finalizeAgentToolAvailability,
  gateAgentToolExecution,
  isAgentToolExecutionAvailable,
  isAgentToolRunPolicyDenied,
} from "../../agent-tool-availability.js";
import { wrapToolWithAbortSignal } from "../../agent-tools.abort.js";
import { isCodeModeControlTool } from "../../code-mode-control-tools.js";
import { CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME } from "../../code-mode.js";
import {
  logAgentRuntimeToolDiagnostics,
  normalizeAgentRuntimeTools,
} from "../../runtime-plan/tools.js";
import { restrictToolOperations } from "../../tool-operation-policy.js";
import { createToolPolicyMatcher } from "../../tool-policy-match.js";
import {
  createToolExecutionMatcher,
  formatToolExecutionGatedMessage,
} from "../../tool-policy-shared.js";
import { normalizeToolPolicyName } from "../../tool-policy.js";
import {
  withRuntimeToolSchemaQuarantine,
  type RuntimeToolSchemaQuarantineRecorder,
} from "../../tool-schema-quarantine.js";
import {
  selectDirectMcpToolNames,
  setToolSearchPinnedMcpAliases,
} from "../../tool-search-catalog.js";
import { TOOL_SEARCH_CONTROL_TOOL_NAMES } from "../../tool-search-protocol.js";
import { createToolSearchSelectionMatcher } from "../../tool-search-selection.js";
import {
  collectUniqueCatalogToolNames,
  TOOL_CALL_RAW_TOOL_NAME,
  TOOL_DESCRIBE_RAW_TOOL_NAME,
  TOOL_SEARCH_RAW_TOOL_NAME,
  type ToolSearchCatalogToolExecutor,
} from "../../tool-search.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { log } from "../logger.js";
import { indexSessionTools, type SessionToolDefinition } from "../session-tool-definition.js";
import { collectAllowedToolNames } from "../tool-name-allowlist.js";
import type { prepareEmbeddedAttemptBundleTools } from "./attempt-bundle-tools.js";
import type { EmbeddedAttemptSetup } from "./attempt-setup.js";
import type { prepareEmbeddedAttemptToolBase } from "./attempt-tool-prepare.js";
import { wrapEmbeddedAttemptToolWithActivity } from "./tool-activity-heartbeat.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PreparedToolBase = Awaited<ReturnType<typeof prepareEmbeddedAttemptToolBase>>;
type PreparedBundleTools = Awaited<ReturnType<typeof prepareEmbeddedAttemptBundleTools>>;

export async function prepareEmbeddedAttemptToolCatalog(input: {
  attempt: EmbeddedRunAttemptParams;
  setup: EmbeddedAttemptSetup;
  preparedToolBase: PreparedToolBase;
  bundleTools: Pick<PreparedBundleTools, "clientTools" | "uncompactedEffectiveTools">;
  abortSignal: AbortSignal;
  executeCodeModeTool: ToolSearchCatalogToolExecutor;
}) {
  const catalogRef = input.preparedToolBase.toolSurfaceRuntime.toolSearchCatalogRef;
  let pinToolListing: ((tools: AnyAgentTool[], refresh: boolean) => AnyAgentTool[]) | undefined;
  let readToolPin: (() => readonly SessionToolDefinition[] | undefined) | undefined;
  let readUnverifiedNames: (() => readonly string[] | undefined) | undefined;
  let legacyRefusalAliases: ReadonlySet<string> | undefined;
  const restorePinPlacement = (tools: AnyAgentTool[]) => {
    const definitions = catalogRef?.current ? readToolPin?.() : undefined;
    let names: Set<string> | undefined;
    let aliases: Set<string> | undefined;
    const unverified = definitions ? undefined : readUnverifiedNames?.();
    if (unverified?.length) {
      const oldNames = new Set(unverified);
      for (const tool of tools) {
        if (oldNames.has(tool.name) && getPluginToolMeta(tool)?.mcp) {
          (aliases ??= new Set()).add(tool.name);
        }
      }
    }
    legacyRefusalAliases = unverified?.length ? aliases : undefined;
    if (definitions) {
      names = new Set();
      let available: ReturnType<typeof indexSessionTools> | undefined;
      let mcpNames: Set<string> | undefined;
      for (const { name, mcpIdentity } of definitions) {
        if (mcpIdentity == null) {
          names.add(name);
          mcpNames ??= new Set(
            tools.filter((tool) => getPluginToolMeta(tool)?.mcp).map((tool) => tool.name),
          );
          if (mcpNames.has(name)) {
            (aliases ??= new Set()).add(name);
          }
          continue;
        }
        available ??= indexSessionTools(tools);
        const currentName = available.get(mcpIdentity)?.name;
        if (currentName) {
          names.add(currentName);
        }
        if (currentName !== name) {
          (aliases ??= new Set()).add(name);
        }
      }
    }
    return { names, aliasesRequireRefresh: setToolSearchPinnedMcpAliases(catalogRef, aliases) };
  };
  const buildCatalog = (
    recordQuarantine: RuntimeToolSchemaQuarantineRecorder,
    refreshListing = false,
  ) => {
    const { attempt, preparedToolBase } = input;
    const {
      codeModeControlsEnabledForRun,
      codeModeSkills,
      localModelLeanPreserveToolNames,
      runtimeCapabilityProfile,
      toolSearchConfig,
      toolSearchControlsEnabledForRun,
      toolsEnabled,
    } = preparedToolBase;
    const { clientTools, uncompactedEffectiveTools: currentTools } = input.bundleTools;
    if (refreshListing && catalogRef?.current && readToolPin) {
      catalogRef.sessionPinnedToolNames =
        restorePinPlacement(currentTools).names ?? catalogRef.sessionPinnedToolNames;
    }
    const uncompactedEffectiveTools =
      pinToolListing?.(currentTools, refreshListing) ?? currentTools;
    const abortSignal = preparedToolBase.toolAbortSignal ?? input.abortSignal;
    // Detached skill review keeps every foreground schema for prompt-cache reuse
    // but executes only the allowed tools. Wrap before catalog compaction so a
    // tool hidden behind dispatch_action/exec is gated too; the catalog controls stay
    // callable because they only dispatch into the gated tools.
    let effectiveTools = attempt.toolExecutionAllow
      ? gateToolExecution(uncompactedEffectiveTools, attempt.toolExecutionAllow)
      : uncompactedEffectiveTools;
    const catalogToolHookContext = preparedToolBase.toolHookContext;
    const compacted = preparedToolBase.toolSurfaceRuntime.compactTools(effectiveTools, {
      hookContext: catalogToolHookContext,
      prepared: {
        abortSignal,
        toolExecutionAllow: attempt.toolExecutionAllow,
        executeTool: input.executeCodeModeTool,
        codeModeSkills,
        preserveToolNames: localModelLeanPreserveToolNames,
      },
    });
    const toolSearch = compacted.catalog;
    recordQuarantine({
      diagnostics: compacted.diagnostics,
      tools: compacted.projectedTools,
      runId: attempt.runId,
      agentId: input.setup.sessionAgentId,
      sessionKey: attempt.sessionKey,
      sessionId: attempt.sessionId,
    });
    // Catalog controls (Code Mode exec/wait, tool search) are built after the bundle
    // provider pass; give them the same schema normalization before diagnostics and dispatch.
    const providerTools = normalizeAgentRuntimeTools({
      runtimePlan: attempt.runtimePlan,
      tools: compacted.tools,
      provider: attempt.provider,
      config: attempt.config,
      workspaceDir: input.setup.effectiveWorkspace,
      env: process.env,
      modelId: attempt.modelId,
      modelApi: attempt.model.api,
      model: attempt.model,
      runtimeHandle: input.setup.getProviderRuntimeHandle(),
    });
    effectiveTools = providerTools.map((tool) =>
      wrapEmbeddedAttemptToolWithActivity(
        wrapToolWithAbortSignal(tool, abortSignal),
        attempt.runId,
      ),
    );
    if (codeModeControlsEnabledForRun && isCodeModeDiagnosticEnabled()) {
      logCodeModeDiagnostic(log, "final-surface", {
        runId: attempt.runId,
        fallbackActive: attempt.fallbackActive === true,
        catalogToolCount: toolSearch.catalogToolCount,
        visibleToolNames: effectiveTools.map((tool) => tool.name),
      });
    }
    if (toolSearch.compacted && !toolSearch.catalogReused) {
      emitTrustedDiagnosticEvent({
        type: "tool.catalog",
        source: "builtin",
        mode: codeModeControlsEnabledForRun ? "code-mode" : "tool-search",
        toolCount: toolSearch.catalogToolCount,
      });
    }
    const deferredDirectoryToolsCallable =
      toolSearchControlsEnabledForRun &&
      toolSearchConfig.mode === "directory" &&
      toolSearch.catalogRegistered;
    // Use the same resolved policy that constructed and filtered the run's tools.
    const {
      agentId,
      globalPolicy,
      globalProviderPolicy,
      agentPolicy,
      agentProviderPolicy,
      groupPolicy,
      sandboxPolicy,
      subagentPolicy,
      inheritedToolPolicy,
    } = runtimeCapabilityProfile.policy;
    const agentToolLabel = agentId ? `agents.${agentId}.tools` : "agent tools";
    const explicitToolAllowlistSources = [
      { label: "tools.allow", allow: globalPolicy?.allow },
      { label: "tools.byProvider.allow", allow: globalProviderPolicy?.allow },
      { label: `${agentToolLabel}.allow`, allow: agentPolicy?.allow },
      { label: `${agentToolLabel}.byProvider.allow`, allow: agentProviderPolicy?.allow },
      { label: "group tools.allow", allow: groupPolicy?.allow },
      { label: "sandbox tools.allow", allow: sandboxPolicy?.allow },
      { label: "subagent tools.allow", allow: subagentPolicy?.allow },
      { label: "inherited tools.allow", allow: inheritedToolPolicy?.allow },
      { label: "runtime toolsAllow", allow: attempt.toolsAllow, enforceWhenToolsDisabled: true },
    ].flatMap(({ label, allow, enforceWhenToolsDisabled }) => {
      const entries = normalizeStringEntries(allow);
      return entries.length === 0 ? [] : [{ label, entries, enforceWhenToolsDisabled }];
    });
    const selectedClientTool = createToolSearchSelectionMatcher(
      codeModeControlsEnabledForRun ? undefined : toolSearchConfig,
    );
    const catalogedClientToolNames = new Set(
      toolSearch.catalogRegistered &&
        (codeModeControlsEnabledForRun ||
          (toolSearchConfig.enabled && toolSearchConfig.mode !== "directory"))
        ? (clientTools ?? [])
            .map((tool) => tool.function.name)
            .filter((name) => selectedClientTool({ source: "client", name }))
        : [],
    );
    const controlsEnabled = toolSearchControlsEnabledForRun || codeModeControlsEnabledForRun;
    const controlNames = codeModeControlsEnabledForRun
      ? [CODE_MODE_EXEC_TOOL_NAME, CODE_MODE_WAIT_TOOL_NAME]
      : toolSearchConfig.mode === "directory"
        ? [TOOL_SEARCH_RAW_TOOL_NAME, TOOL_DESCRIBE_RAW_TOOL_NAME, TOOL_CALL_RAW_TOOL_NAME]
        : [...TOOL_SEARCH_CONTROL_TOOL_NAMES];
    // Visible tools use compacted prompt state; replay keeps uncompacted identities.
    const visibleAllowedToolNames = collectAllowedToolNames({
      tools: effectiveTools,
      clientTools: clientTools?.filter((tool) => !catalogedClientToolNames.has(tool.function.name)),
    });
    const replayAllowedToolNames = collectAllowedToolNames({
      tools: uncompactedEffectiveTools,
      clientTools,
    });
    const capabilityToolNames = collectAllowedToolNames({
      tools: [
        ...(deferredDirectoryToolsCallable ? uncompactedEffectiveTools : effectiveTools),
      ].filter((tool) => {
        const meta = getPluginToolMeta(tool);
        return isAgentToolExecutionAvailable(tool) && !meta?.mcp && meta?.pluginId !== "bundle-mcp";
      }),
    });
    for (const entry of preparedToolBase.toolSurfaceRuntime.toolSearchCatalogRef?.current
      ?.entries ?? []) {
      if (entry.source === "openclaw" && isAgentToolExecutionAvailable(entry.tool)) {
        capabilityToolNames.add(normalizeToolPolicyName(entry.name));
      }
    }
    if (controlsEnabled) {
      // Visible compacted controls must remain allowed during uncompacted replay.
      for (const controlName of controlNames) {
        if (visibleAllowedToolNames.has(controlName)) {
          replayAllowedToolNames.add(controlName);
        }
      }
    }
    const catalogNames = (
      preparedToolBase.toolSurfaceRuntime.toolSearchCatalogRef?.current?.entries ?? []
    )
      .filter((entry) => !entry.requiresExactId)
      .map((entry) => normalizeToolPolicyName(entry.name));
    const liveAllowedToolNames = deferredDirectoryToolsCallable
      ? collectUniqueCatalogToolNames(uncompactedEffectiveTools)
      : new Set([...visibleAllowedToolNames, ...catalogNames]);
    if (deferredDirectoryToolsCallable) {
      // Hidden Tool Search controls are not deferred catalog entries.
      for (const controlName of TOOL_SEARCH_CONTROL_TOOL_NAMES) {
        if (!visibleAllowedToolNames.has(controlName)) {
          liveAllowedToolNames.delete(controlName);
          capabilityToolNames.delete(controlName);
        }
      }
      for (const visibleName of visibleAllowedToolNames) {
        liveAllowedToolNames.add(visibleName);
      }
    }
    const explicitControlAllowlistNames = new Set(
      explicitToolAllowlistSources.flatMap((source) =>
        source.entries.map((entry) => normalizeToolPolicyName(entry)),
      ),
    );
    const nonTaskControlNames = new Set(
      (controlsEnabled ? controlNames : []).filter(
        (controlName) => !explicitControlAllowlistNames.has(normalizeToolPolicyName(controlName)),
      ),
    );
    // Explicit shell exec grants do not make an empty Code Mode bridge a task tool.
    for (const tool of effectiveTools.filter(isCodeModeControlTool)) {
      nonTaskControlNames.add(normalizeToolPolicyName(tool.name));
    }
    const clientToolMatchers = explicitToolAllowlistSources.map((source) =>
      createToolPolicyMatcher({ allow: source.entries }),
    );
    const explicitlyAllowedClientTool = (clientTools ?? []).some(({ function: fn }) =>
      Boolean(fn?.name?.trim() && clientToolMatchers.some((matches) => matches(fn.name))),
    );
    // Run-policy refusals (absent on main) and auto-added controls cannot hide an empty allowlist.
    const runPolicyDenied = collectAllowedToolNames({
      tools: uncompactedEffectiveTools.filter(isAgentToolRunPolicyDenied),
    });
    const emptyAllowlistVisibleToolNames = deferredDirectoryToolsCallable
      ? collectAllowedToolNames({ tools: effectiveTools })
      : visibleAllowedToolNames;
    const hasCallableTools =
      preparedToolBase.hasNativeWebSearch ||
      toolSearch.catalogToolCount >
        (preparedToolBase.toolSurfaceRuntime.toolSearchCatalogRef?.current?.entries ?? []).filter(
          (entry) => runPolicyDenied.has(normalizeToolPolicyName(entry.name)),
        ).length ||
      ((catalogedClientToolNames.size > 0 || deferredDirectoryToolsCallable) &&
        explicitlyAllowedClientTool) ||
      [...emptyAllowlistVisibleToolNames].some(
        (toolName) => !nonTaskControlNames.has(toolName) && !runPolicyDenied.has(toolName),
      );
    const toolSearchRunPlan = {
      visibleAllowedToolNames,
      replayAllowedToolNames,
      liveAllowedToolNames,
      capabilityToolNames,
      hasCallableTools,
    };
    const emptyExplicitToolAllowlistError = (() => {
      const toolsIntentionallyDisabled =
        attempt.disableTools === true ||
        preparedToolBase.effectiveToolsAllow?.length === 0 ||
        runtimeCapabilityProfile.policy.explicitToolDenylist.includes("*");
      const sources = toolsIntentionallyDisabled
        ? explicitToolAllowlistSources.filter((source) => source.enforceWhenToolsDisabled === true)
        : explicitToolAllowlistSources;
      if (sources.length === 0 || hasCallableTools) {
        return null;
      }
      const requested = sources
        .map(
          (source) => `${source.label}: ${source.entries.map(normalizeToolPolicyName).join(", ")}`,
        )
        .join("; ");
      const reason =
        attempt.disableTools === true
          ? "tools are disabled for this run"
          : toolsEnabled
            ? "no registered tools matched"
            : "the selected model does not support tools";
      return new Error(
        `No callable tools remain after resolving explicit tool allowlist (${requested}); ${reason}. Fix the allowlist or enable the plugin that registers the requested tool.`,
      );
    })();
    logAgentRuntimeToolDiagnostics({
      runtimePlan: attempt.runtimePlan,
      tools: effectiveTools,
      provider: attempt.provider,
      config: attempt.config,
      workspaceDir: input.setup.effectiveWorkspace,
      env: process.env,
      modelId: attempt.modelId,
      modelApi: attempt.model.api,
      model: attempt.model,
      runtimeHandle: input.setup.getProviderRuntimeHandle(),
    });

    return {
      catalogToolHookContext,
      deferredDirectoryToolsCallable,
      effectiveTools,
      emptyExplicitToolAllowlistError,
      toolSearch,
      toolSearchRunPlan,
    };
  };
  const current = await withRuntimeToolSchemaQuarantine(buildCatalog);
  const promptPlanKeys = [
    "visibleAllowedToolNames",
    "liveAllowedToolNames",
    "capabilityToolNames",
  ] as const;
  const hostPromptPlan = {
    visibleAllowedToolNames: new Set(current.toolSearchRunPlan.visibleAllowedToolNames),
    liveAllowedToolNames: new Set(current.toolSearchRunPlan.liveAllowedToolNames),
    capabilityToolNames: new Set(current.toolSearchRunPlan.capabilityToolNames),
  };
  const refreshTools = (
    recordQuarantine: RuntimeToolSchemaQuarantineRecorder,
    refreshListing = true,
  ) => {
    const next = buildCatalog(recordQuarantine, refreshListing);
    current.effectiveTools.splice(0, current.effectiveTools.length, ...next.effectiveTools);
    for (const key of [...promptPlanKeys, "replayAllowedToolNames"] as const) {
      const target = current.toolSearchRunPlan[key];
      // Earlier tool calls remain valid history, even after their live authority is revoked.
      if (key !== "replayAllowedToolNames") {
        target.clear();
      }
      for (const name of next.toolSearchRunPlan[key]) {
        target.add(name);
      }
    }
    Object.assign(current.toolSearch, next.toolSearch);
    for (const key of promptPlanKeys) {
      hostPromptPlan[key] = new Set(next.toolSearchRunPlan[key]);
    }
    current.deferredDirectoryToolsCallable = next.deferredDirectoryToolsCallable;
    current.emptyExplicitToolAllowlistError = next.emptyExplicitToolAllowlistError;
    current.toolSearchRunPlan.hasCallableTools = next.toolSearchRunPlan.hasCallableTools;
  };
  return Object.assign(current, {
    installToolListingPin: async (
      pin: NonNullable<typeof pinToolListing>,
      readPinnedTools?: () => readonly SessionToolDefinition[] | undefined,
      readLegacyNames?: () => readonly string[] | undefined,
    ) => {
      pinToolListing = pin;
      readToolPin = readPinnedTools;
      readUnverifiedNames = readLegacyNames;
      const tools = input.bundleTools.uncompactedEffectiveTools;
      const restored = restorePinPlacement(tools);
      let catalogChanged = restored.aliasesRequireRefresh;
      if (catalogRef?.current) {
        const entries = catalogRef.current.entries;
        const previous = catalogRef.sessionPinnedToolNames;
        const { codeModeControlsEnabledForRun, toolSearchConfig } = input.preparedToolBase;
        const firstMcp =
          !restored.names &&
          !previous &&
          !codeModeControlsEnabledForRun &&
          toolSearchConfig.mode === "tools" &&
          !toolSearchConfig.include &&
          !toolSearchConfig.exclude &&
          entries.some((entry) => entry.source === "mcp")
            ? selectDirectMcpToolNames(tools, undefined)
            : undefined;
        const next = restored.names ?? previous ?? firstMcp;
        catalogRef.sessionPinnedToolNames = next;
        if (!catalogChanged) {
          const pinnedMcp = firstMcp ?? (next && selectDirectMcpToolNames(tools, next));
          catalogChanged = entries.some((entry) =>
            entry.source === "mcp"
              ? Boolean(entry.directVisible) !== (pinnedMcp?.has(entry.name) === true)
              : next?.has(entry.name) === true &&
                !entry.directVisible &&
                !TOOL_SEARCH_CONTROL_TOOL_NAMES.has(entry.name),
          );
        }
      }
      if (!catalogChanged && pin(tools, false) === tools) {
        return false;
      }
      await withRuntimeToolSchemaQuarantine((record) => refreshTools(record, false));
      return true;
    },
    readLegacyRefusalAliases: () => legacyRefusalAliases,
    applyPromptToolPolicy: (allowedNames: ReadonlySet<string>) => {
      if (!current.toolSearch.catalogRegistered) {
        finalizeAgentToolAvailability(current.effectiveTools, {
          toolExecutionAllow: [...allowedNames],
        });
      }
      for (const key of promptPlanKeys) {
        const names = current.toolSearchRunPlan[key];
        names.clear();
        for (const name of hostPromptPlan[key]) {
          if (allowedNames.has(name)) {
            names.add(name);
          }
        }
      }
    },
    refreshTools: (recordQuarantine: RuntimeToolSchemaQuarantineRecorder) =>
      refreshTools(recordQuarantine),
  });
}

function gateToolExecution(
  tools: readonly AnyAgentTool[],
  allowNames: readonly string[],
): AnyAgentTool[] {
  const executionAllowed = createToolExecutionMatcher(allowNames);
  return tools.map((tool) =>
    TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name)
      ? tool
      : (restrictToolOperations(tool, executionAllowed) ??
        gateAgentToolExecution(tool, formatToolExecutionGatedMessage(tool.name, allowNames))),
  );
}
