import { getAgentToolAssistantTurnId } from "../../../../packages/agent-core/src/tool-execution-context.js";
import { emitTrustedDiagnosticEvent } from "../../../infra/diagnostic-events.js";
import {
  classifyAgentToolSource,
  getPluginToolMeta,
  getPluginToolSideEffectOwnerKey,
} from "../../../plugins/tool-metadata.js";
import { isAgentToolExecutionAvailable } from "../../agent-tool-availability.js";
import { toClientToolDefinitions, toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import { wrapToolWithAbortSignal } from "../../agent-tools.abort.js";
import { isCodeModeExecTool } from "../../code-mode-control-tools.js";
import { isCoreToolResultMediaTrustedName } from "../../embedded-agent-tool-media.js";
import type { ModelProfileToolSearchDefaults } from "../../model-profile.types.js";
import type { AgentTool } from "../../runtime/index.js";
import {
  createToolDefinitionFromAgentTool,
  wrapToolDefinition,
} from "../../sessions/tools/tool-definition-wrapper.js";
import { normalizeToolPolicyName } from "../../tool-policy-shared.js";
import {
  collectReplaySafeToolNames,
  collectSideEffectToolOwners,
  isAgentToolReplaySafe,
} from "../../tool-replay-safety.js";
import { addClientToolsToToolCatalog, isRoutineKnowledgeTool } from "../../tool-search-catalog.js";
import { resolveToolSearchConfig } from "../../tool-search-config.js";
import type { ToolSearchConfig } from "../../tool-search-protocol.js";
import type { ToolSearchCatalogRef } from "../../tool-search.js";
import { bindToolUsageIds } from "../../tool-usage-bindings.js";
import { isToolUsageRecordingEnabled } from "../../tool-usage-recorder.js";
import {
  AGENT_RESERVED_TOOL_NAMES,
  CLIENT_TOOL_NAME_CONFLICT_PREFIX,
  collectRegisteredToolNames,
  findClientToolNameConflicts,
  toSessionToolAllowlist,
} from "../tool-name-allowlist.js";
import type { EmbeddedAttemptClientToolCallSlot, EmbeddedRunAttemptParams } from "./types.js";

export function prepareEmbeddedAttemptClientTools(params: {
  attempt: Pick<
    EmbeddedRunAttemptParams,
    "config" | "sessionId" | "sessionKey" | "runId" | "onToolOutcome" | "allocateToolOutcomeOrdinal"
  >;
  catalogToolHookContext: Parameters<typeof toToolDefinitions>[1];
  codeModeControlsEnabledForRun: boolean;
  deferredDirectoryToolsCallable: boolean;
  effectiveTools: AgentTool[];
  pinTools?: (tools: AgentTool[]) => AgentTool[];
  readReservedMcpNames?: () => string[];
  replaySafetyOptions: Parameters<typeof isAgentToolReplaySafe>[1];
  sandboxSessionKey?: string;
  sessionAgentId: string;
  toolSearchCatalogRef?: ToolSearchCatalogRef;
  toolSearchConfig: ToolSearchConfig;
  toolSearchEnabledOverride?: boolean;
  toolSearchProfileDefaults?: Readonly<Partial<ModelProfileToolSearchDefaults>>;
  toolSearchRuntimeConfig: EmbeddedRunAttemptParams["config"];
  uncompactedEffectiveTools: AgentTool[];
  clientTools: EmbeddedRunAttemptParams["clientTools"];
  getToolAbortSignal?: () => AbortSignal;
}) {
  const clientToolCallSlots: EmbeddedAttemptClientToolCallSlot[] = [];
  const clientToolCallSlotsById = new Map<string, EmbeddedAttemptClientToolCallSlot>();
  const clientToolCallSlotKey = (toolCallId: string) =>
    `${getAgentToolAssistantTurnId() ?? ""}\u0000${toolCallId}`;
  const reserveClientToolCallSlot = (toolCallId: string, toolName: string) => {
    const slotKey = clientToolCallSlotKey(toolCallId);
    let slot = clientToolCallSlotsById.get(slotKey);
    if (!slot) {
      slot = { toolCallId, name: toolName, completed: false };
      clientToolCallSlotsById.set(slotKey, slot);
      clientToolCallSlots.push(slot);
    }
    return slot;
  };
  const sourceClientToolDefs = params.clientTools
    ? toClientToolDefinitions(
        params.clientTools,
        {
          reserve: reserveClientToolCallSlot,
          complete: (toolCallId, toolName, toolParams) => {
            const slot = reserveClientToolCallSlot(toolCallId, toolName);
            slot.name = toolName;
            slot.params = toolParams;
            slot.completed = true;
          },
          discard: (toolCallId) => {
            const slot = clientToolCallSlotsById.get(clientToolCallSlotKey(toolCallId));
            if (slot) {
              slot.completed = false;
              slot.params = undefined;
            }
          },
        },
        {
          agentId: params.sessionAgentId,
          sessionKey: params.sandboxSessionKey,
          config: params.toolSearchRuntimeConfig,
          sessionId: params.attempt.sessionId,
          runId: params.attempt.runId,
          onToolOutcome: params.attempt.onToolOutcome,
          allocateToolOutcomeOrdinal: params.attempt.allocateToolOutcomeOrdinal,
        },
      )
    : [];
  const buildSurface = (search: ToolSearchConfig) => {
    let effectiveTools = params.pinTools?.(params.effectiveTools) ?? params.effectiveTools;
    const builtinToolNames = new Set<string>();
    const trustedLocalMediaToolNames = new Set<string>();
    for (const tool of params.uncompactedEffectiveTools) {
      const name = (tool.name ?? "").trim();
      if (!name) {
        continue;
      }
      builtinToolNames.add(name);
      const pluginMeta = getPluginToolMeta(tool);
      if (
        pluginMeta?.trustedLocalMedia === true ||
        (!pluginMeta && isCoreToolResultMediaTrustedName(name))
      ) {
        trustedLocalMediaToolNames.add(name);
      }
    }
    const coreBuiltinToolNames = collectRegisteredToolNames(
      params.uncompactedEffectiveTools.filter((tool) => !getPluginToolMeta(tool)),
    );
    const isReplaySafeTool = (tool: { name?: string }) =>
      isAgentToolReplaySafe(tool, params.replaySafetyOptions);
    const replaySafeTools = new Set(params.uncompactedEffectiveTools.filter(isReplaySafeTool));
    const replaySafeToolNames = collectReplaySafeToolNames(
      params.uncompactedEffectiveTools,
      params.replaySafetyOptions,
    );
    const codeModeExecToolNames = new Set(
      effectiveTools.filter((tool) => isCodeModeExecTool(tool)).map((tool) => tool.name),
    );
    const sourceReplyCapableToolNames = new Set(
      params.uncompactedEffectiveTools
        .filter((tool) => "canDeliverSourceReply" in tool && tool.canDeliverSourceReply === true)
        .map((tool) => normalizeToolPolicyName(tool.name ?? ""))
        .filter((name) => name.length > 0),
    );
    const clientConflictToolNames = params.deferredDirectoryToolsCallable
      ? builtinToolNames
      : coreBuiltinToolNames;
    const clientToolNameConflicts = findClientToolNameConflicts({
      tools: params.clientTools ?? [],
      existingToolNames: [...clientConflictToolNames, ...AGENT_RESERVED_TOOL_NAMES],
    });
    if (clientToolNameConflicts.length > 0) {
      throw new Error(`${CLIENT_TOOL_NAME_CONFLICT_PREFIX} ${clientToolNameConflicts.join(", ")}`);
    }

    let clientToolDefs = sourceClientToolDefs.map((definition) =>
      createToolDefinitionFromAgentTool(
        wrapToolWithAbortSignal(wrapToolDefinition(definition), params.getToolAbortSignal?.()),
      ),
    );
    const reservedMcpNames = clientToolDefs.length ? params.readReservedMcpNames?.() : undefined;
    const clientToolSearch = addClientToolsToToolCatalog({
      reservedMcpNames,
      tools: clientToolDefs,
      enabled:
        params.codeModeControlsEnabledForRun || (search.enabled && search.mode !== "directory"),
      catalogRef: params.toolSearchCatalogRef,
      selection: params.codeModeControlsEnabledForRun ? undefined : search,
    });
    clientToolDefs = clientToolSearch.tools;
    const catalog = params.toolSearchCatalogRef;
    if (clientToolDefs.length && catalog?.hasSessionToolListing && catalog.clientToolNames?.size) {
      const restored = new Set(
        catalog.current?.entries
          .filter((entry) => entry.directVisible && isRoutineKnowledgeTool(entry.tool))
          .map((entry) => entry.name),
      );
      clientToolDefs = clientToolDefs.filter((tool) => !restored.has(tool.name));
    }
    const sideEffectToolOwners = collectSideEffectToolOwners(
      [...params.uncompactedEffectiveTools, ...clientToolDefs],
      {
        declaredOwner: getPluginToolSideEffectOwnerKey,
      },
    );
    if (clientToolSearch.compacted && !clientToolSearch.catalogReused) {
      emitTrustedDiagnosticEvent({
        type: "tool.catalog",
        source: "client",
        mode: params.codeModeControlsEnabledForRun ? "code-mode" : "tool-search",
        toolCount: clientToolSearch.catalogToolCount,
      });
    }

    if (clientToolDefs.length > 0) {
      const directClientNames = new Set(
        clientToolDefs.map((tool) => normalizeToolPolicyName(tool.name)),
      );
      const hostNames = new Set(Array.from(builtinToolNames, normalizeToolPolicyName));
      effectiveTools = effectiveTools.filter((tool) => {
        if (isAgentToolExecutionAvailable(tool)) {
          return true;
        }
        const name = normalizeToolPolicyName(tool.name);
        if (!directClientNames.has(name)) {
          return true;
        }
        return (
          hostNames.has(name) &&
          !params.toolSearchCatalogRef?.current?.entries.some(
            (entry) =>
              entry.name === tool.name &&
              entry.directVisible === false &&
              isRoutineKnowledgeTool(entry.tool),
          )
        );
      });
      const finalClientToolNameConflicts = findClientToolNameConflicts({
        tools: (params.clientTools ?? []).filter((tool) =>
          directClientNames.has(normalizeToolPolicyName(tool.function?.name ?? "")),
        ),
        existingToolNames: [
          ...(reservedMcpNames ?? []),
          ...effectiveTools
            .filter(
              (tool) => !getPluginToolMeta(tool) || classifyAgentToolSource(tool).source === "mcp",
            )
            .map((tool) => tool.name),
        ],
      });
      if (finalClientToolNameConflicts.length > 0) {
        throw new Error(
          `${CLIENT_TOOL_NAME_CONFLICT_PREFIX} ${finalClientToolNameConflicts.join(", ")}`,
        );
      }
    }

    const customTools = toToolDefinitions(
      effectiveTools,
      params.catalogToolHookContext,
      params.getToolAbortSignal?.(),
    );
    const allCustomTools = [...customTools, ...clientToolDefs];
    const toolUsageIdsByName = isToolUsageRecordingEnabled(params.attempt)
      ? bindToolUsageIds(
          params.toolSearchCatalogRef?.current || params.deferredDirectoryToolsCallable
            ? params.uncompactedEffectiveTools
            : effectiveTools,
          clientToolDefs.map((tool) => tool.name),
        )
      : undefined;
    const sessionToolAllowlist = toSessionToolAllowlist(collectRegisteredToolNames(allCustomTools));
    return {
      allCustomTools,
      builtinToolNames,
      coreBuiltinToolNames,
      clientToolCallSlots,
      clientToolDefs,
      replaySafeToolNames,
      replaySafeTools,
      codeModeExecToolNames,
      sourceReplyCapableToolNames,
      sideEffectToolOwners,
      toolUsageIdsByName,
      sessionToolAllowlist,
      trustedLocalMediaToolNames,
    };
  };
  const current = buildSurface(params.toolSearchConfig);
  return {
    ...current,
    refreshTools: () => {
      const next = buildSurface(
        resolveToolSearchConfig(
          params.toolSearchRuntimeConfig,
          params.toolSearchProfileDefaults,
          undefined,
          params.toolSearchEnabledOverride,
        ),
      );
      const replaceItems = <T>(target: T[], source: T[]) =>
        target.splice(0, target.length, ...source);
      replaceItems(current.allCustomTools, next.allCustomTools);
      replaceItems(current.clientToolDefs, next.clientToolDefs);
      replaceItems(current.sessionToolAllowlist, next.sessionToolAllowlist);
      const replaceSet = <T>(target: Set<T>, source: Set<T>) => {
        target.clear();
        for (const item of source) {
          target.add(item);
        }
      };
      for (const key of [
        "builtinToolNames",
        "coreBuiltinToolNames",
        "replaySafeToolNames",
        "codeModeExecToolNames",
        "sourceReplyCapableToolNames",
        "trustedLocalMediaToolNames",
      ] as const) {
        replaceSet(current[key], next[key]);
      }
      replaceSet(current.replaySafeTools, next.replaySafeTools);
      if (current.toolUsageIdsByName) {
        current.toolUsageIdsByName.clear();
        for (const [name, id] of next.toolUsageIdsByName ?? []) {
          current.toolUsageIdsByName.set(name, id);
        }
      }
      current.sideEffectToolOwners.clear();
      for (const [name, owner] of next.sideEffectToolOwners) {
        current.sideEffectToolOwners.set(name, owner);
      }
    },
  };
}
