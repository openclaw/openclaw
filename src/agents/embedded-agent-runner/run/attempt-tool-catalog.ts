import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { emitTrustedDiagnosticEvent } from "../../../infra/diagnostic-events.js";
import {
  isCodeModeDiagnosticEnabled,
  logCodeModeDiagnostic,
} from "../../../logging/code-mode-diagnostic.js";
import { copyPluginToolMeta, getPluginToolMeta } from "../../../plugins/tool-metadata.js";
import { normalizeReservedToolNames } from "../../agent-bundle-mcp-names.js";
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
import { selectAlwaysLoadedPluginToolNames } from "../../tool-surface-plan.js";
import type { AnyAgentTool } from "../../tools/common.js";
import { log } from "../logger.js";
import { createSessionToolPublicationPlan } from "../session-prompt-state.js";
import {
  indexSessionTools,
  sessionToolMcpIdentity,
  type SessionToolDefinition,
} from "../session-tool-definition.js";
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
  let readReservations: ((tools: AnyAgentTool[]) => Set<string> | undefined) | undefined;
  let readBindings:
    | (() => {
        bindings?: ReadonlyMap<string, string | undefined>;
        requesterChanged: boolean;
        pin?: {
          unresolvedToolNames?: readonly string[];
          missingToolIdentities?: Record<string, unknown>;
        };
      })
    | undefined;
  let legacyRefusalAliases: ReadonlySet<string> | undefined;
  const search = input.preparedToolBase.toolSearchConfig;
  const additive =
    !input.preparedToolBase.codeModeControlsEnabledForRun && !search.include && search.exclude;
  const deferredBySelector =
    !input.preparedToolBase.codeModeControlsEnabledForRun &&
    (search.mode === "tools" || additive) &&
    (search.include || search.exclude)
      ? createToolSearchSelectionMatcher(search)
      : undefined;
  const restorePinPlacement = (tools: AnyAgentTool[]) => {
    const definitions = catalogRef?.current ? readToolPin?.() : undefined;
    if (catalogRef) {
      // A saved listing is complete. The initial preferred MCP subset is not.
      catalogRef.hasSessionToolListing = definitions !== undefined;
    }
    const snapshot =
      catalogRef?.current && (definitions || deferredBySelector) ? readBindings?.() : undefined;
    const pin =
      snapshot?.pin ?? input.attempt.memoryFlushPin ?? input.attempt.sessionForkRequest?.pin;
    const unresolved = pin?.unresolvedToolNames && new Set(pin.unresolvedToolNames);
    let refusals: Set<string> | undefined;
    let displacedPlugins: Set<string> | undefined;
    let names: Set<string> | undefined;
    legacyRefusalAliases = readReservations?.(tools);
    let aliases = legacyRefusalAliases && new Set(legacyRefusalAliases);
    let available: ReturnType<typeof indexSessionTools> | undefined;
    const placeVerified = (name: string, identity: string, listed = false) => {
      available ??= indexSessionTools(tools);
      const match = available.get(identity);
      if (match?.name !== name) {
        (aliases ??= new Set()).add(name);
      }
      if (!match) {
        return;
      }
      const source = getPluginToolMeta(match)?.mcp ? "mcp" : "openclaw";
      if (
        deferredBySelector &&
        (!listed || search.include || unresolved?.has(name)) &&
        (source === "mcp" || (additive && search.mode === "directory")) &&
        deferredBySelector({ source, name })
      ) {
        if (additive && definitions && !listed) {
          (refusals ??= new Set(legacyRefusalAliases)).add(name);
        }
        if (!deferredBySelector({ source, name: match.name })) {
          (aliases ??= new Set()).add(match.name);
        }
        return;
      }
      (names ??= new Set()).add(match.name);
    };
    if (catalogRef) {
      catalogRef.resolvePluginNames = undefined;
    }
    if (definitions) {
      names = new Set();
      let mcpNames: Set<string> | undefined;
      const rawClients = catalogRef?.directClientToolNames;
      const clients = rawClients && new Set(Array.from(rawClients, normalizeToolPolicyName));
      const clientOwners =
        clients &&
        new Map(
          tools
            .filter((t) => clients.has(normalizeToolPolicyName(t.name)))
            .map((t) => [normalizeToolPolicyName(t.name), t]),
        );
      const listed = new Map(definitions.map((tool) => [tool.name, tool.mcpIdentity]));
      const identities = new Map(listed);
      available = indexSessionTools(tools);
      for (const [name, identity] of snapshot?.bindings ?? []) {
        if (identity && available.has(identity) && !legacyRefusalAliases?.has(name)) {
          identities.set(name, identity);
        }
      }
      for (const [name, mcpIdentity] of identities) {
        if (mcpIdentity == null) {
          mcpNames ??= new Set(
            tools.filter((tool) => getPluginToolMeta(tool)?.mcp).map((tool) => tool.name),
          );
          if (mcpNames.has(name)) {
            (aliases ??= new Set()).add(name);
          } else {
            const displaced = clientOwners?.get(normalizeToolPolicyName(name));
            const meta = displaced && getPluginToolMeta(displaced);
            if (
              !meta ||
              (!deferredBySelector?.({ source: "openclaw", name }) &&
                (meta.alwaysLoadedRank === undefined || !rawClients?.has(name)))
            ) {
              names.add(name);
            } else if (displaced) {
              (displacedPlugins ??= new Set()).add(displaced.name);
            }
          }
        } else {
          placeVerified(name, mcpIdentity, listed.get(name) === mcpIdentity);
        }
      }
    } else if (snapshot?.bindings) {
      names = new Set();
      const reserved = normalizeReservedToolNames(legacyRefusalAliases);
      for (const [name, identity] of snapshot.bindings) {
        if (identity && !(snapshot.requesterChanged && reserved.has(name.toLowerCase()))) {
          placeVerified(name, identity);
        }
      }
      if (additive && catalogRef && aliases?.size) {
        catalogRef.resolvePluginNames = createSessionToolPublicationPlan(
          snapshot,
          legacyRefusalAliases,
          input.bundleTools.clientTools,
        );
      }
    }
    if (catalogRef) {
      catalogRef.displacedPluginNames = displacedPlugins;
    }
    legacyRefusalAliases = refusals ?? legacyRefusalAliases;
    return {
      names,
      aliasesRequireRefresh:
        setToolSearchPinnedMcpAliases(catalogRef, aliases) ||
        Boolean(catalogRef?.resolvePluginNames),
    };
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
    if (catalogRef && additive) {
      catalogRef.directClientToolNames = clientTools?.length
        ? new Set(
            clientTools
              .map((t) => t.function.name)
              .filter(
                (name) =>
                  search.mode === "directory" || !deferredBySelector?.({ source: "client", name }),
              ),
          )
        : undefined;
    }
    if (refreshListing && readToolPin) {
      const { names } = restorePinPlacement(currentTools);
      if (catalogRef && names) {
        catalogRef.sessionPinnedToolNames = names;
      }
    }
    const uncompactedEffectiveTools =
      pinToolListing?.(currentTools, refreshListing) ?? currentTools;
    const abortSignal = preparedToolBase.toolAbortSignal ?? input.abortSignal;
    let effectiveTools = attempt.toolExecutionAllow
      ? gateToolExecution(
          uncompactedEffectiveTools,
          attempt.toolExecutionAllow,
          attempt.sessionForkRequest?.toolRefusalNote,
          Boolean(additive),
        )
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
    const catalogRoute = codeModeControlsEnabledForRun
      ? CODE_MODE_EXEC_TOOL_NAME
      : TOOL_CALL_RAW_TOOL_NAME;
    const catalogCallable =
      deferredDirectoryToolsCallable ||
      effectiveTools.some(
        (tool) =>
          normalizeToolPolicyName(tool.name) === catalogRoute &&
          isAgentToolExecutionAvailable(tool),
      );
    for (const entry of catalogCallable
      ? (preparedToolBase.toolSurfaceRuntime.toolSearchCatalogRef?.current?.entries ?? [])
      : []) {
      if (entry.source === "openclaw" && isAgentToolExecutionAvailable(entry.tool)) {
        capabilityToolNames.add(normalizeToolPolicyName(entry.name));
      }
    }
    if (controlsEnabled) {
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
    for (const tool of effectiveTools.filter(isCodeModeControlTool)) {
      nonTaskControlNames.add(normalizeToolPolicyName(tool.name));
    }
    const clientToolMatchers = explicitToolAllowlistSources.map((source) =>
      createToolPolicyMatcher({ allow: source.entries }),
    );
    const explicitlyAllowedClientTool = (clientTools ?? []).some(({ function: fn }) =>
      Boolean(fn?.name?.trim() && clientToolMatchers.some((matches) => matches(fn.name))),
    );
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
      catalogCallable,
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
      get legacyRefusalAliases() {
        return legacyRefusalAliases;
      },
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
    current.toolSearchRunPlan.catalogCallable = next.toolSearchRunPlan.catalogCallable;
  };
  return Object.assign(current, {
    installToolListingPin: async (
      pin: NonNullable<typeof pinToolListing>,
      readPinnedTools?: () => readonly SessionToolDefinition[] | undefined,
      readLegacyNames?: typeof readReservations,
      readSavedBindings?: typeof readBindings,
    ) => {
      pinToolListing = pin;
      readToolPin = readPinnedTools;
      readReservations = readLegacyNames;
      readBindings = readSavedBindings;
      const tools = input.bundleTools.uncompactedEffectiveTools;
      const restored = restorePinPlacement(tools);
      let catalogChanged = restored.aliasesRequireRefresh;
      if (catalogRef?.current) {
        const entries = catalogRef.current.entries;
        const previous = catalogRef.sessionPinnedToolNames;
        const { codeModeControlsEnabledForRun, toolSearchConfig } = input.preparedToolBase;
        let next = restored.names ?? previous;
        if (
          !next &&
          !codeModeControlsEnabledForRun &&
          !toolSearchConfig.include &&
          !toolSearchConfig.exclude &&
          entries.some((entry) => entry.source === "mcp")
        ) {
          const admitted = entries.map((entry) => entry.tool);
          const sized =
            toolSearchConfig.mode === "tools"
              ? selectDirectMcpToolNames(admitted, undefined)
              : new Set<string>();
          const saved = new Set(readBindings?.().bindings?.values());
          const eligible = admitted.filter(
            (t) => !legacyRefusalAliases?.has(t.name) || saved.has(sessionToolMcpIdentity(t) ?? ""),
          );
          const first = new Set(
            eligible.map((tool) => tool.name).filter((name) => sized.has(name)),
          );
          for (const name of selectAlwaysLoadedPluginToolNames(eligible, first)) {
            first.add(name);
          }
          next = first;
        }
        catalogRef.sessionPinnedToolNames = next;
        if (!catalogChanged && additive && next && catalogRef.hasSessionToolListing) {
          catalogChanged = current.effectiveTools.some((t) => {
            const meta = getPluginToolMeta(t);
            return (
              !next.has(t.name) &&
              meta !== undefined &&
              (!meta.mcp || meta.alwaysLoadedRank !== undefined)
            );
          });
        }
        if (!catalogChanged && next && additive && !previous && !catalogRef.hasSessionToolListing) {
          catalogChanged = entries.some((entry) => next.has(entry.name) && !entry.directVisible);
        } else if (!catalogChanged && next) {
          const pinnedMcp = selectDirectMcpToolNames(tools, next, toolSearchConfig);
          catalogChanged = entries.some((entry) =>
            entry.source === "mcp"
              ? Boolean(entry.directVisible) !== pinnedMcp.has(entry.name)
              : !TOOL_SEARCH_CONTROL_TOOL_NAMES.has(entry.name) &&
                (next.has(entry.name)
                  ? !entry.directVisible
                  : entry.directVisible &&
                    (catalogRef.hasSessionToolListing ||
                      getPluginToolMeta(entry.tool)?.alwaysLoadedRank !== undefined)),
          );
        }
      }
      if (!catalogChanged && pin(tools, false) === tools) {
        return false;
      }
      await withRuntimeToolSchemaQuarantine((record) => refreshTools(record, false));
      return true;
    },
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
  refusalNote: string | undefined,
  preserveLoading: boolean,
): AnyAgentTool[] {
  const executionAllowed = createToolExecutionMatcher(allowNames);
  return tools.map((tool) => {
    if (TOOL_SEARCH_CONTROL_TOOL_NAMES.has(tool.name)) {
      return tool;
    }
    const allowed = restrictToolOperations(tool, executionAllowed);
    if (allowed) {
      return allowed;
    }
    const gated = gateAgentToolExecution(
      tool,
      [
        formatToolExecutionGatedMessage(tool.name, allowNames),
        ...(refusalNote ? [refusalNote] : []),
      ].join(" "),
    );
    if (preserveLoading && getPluginToolMeta(tool)?.alwaysLoadedRank !== undefined) {
      copyPluginToolMeta(tool, gated);
    }
    return gated;
  });
}
