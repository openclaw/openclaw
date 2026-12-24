import { isDeepStrictEqual } from "node:util";
import {
  finalizeAgentToolAvailability,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { readToolExecutionRefusal } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import {
  previousSearchDeclaration,
  projectCodexDynamicTools,
  type CodexDynamicToolSchemaQuarantine,
  type ProjectedCodexDynamicTool,
} from "./dynamic-tool-catalog.js";
import {
  flattenCodexDynamicToolFunctions,
  type CodexDynamicToolFunctionSpec,
  type CodexDynamicToolSpec,
} from "./protocol.js";

export function isCodexDynamicToolCallable(tool: Pick<AnyAgentTool, "execute">): boolean {
  return readToolExecutionRefusal(tool.execute)?.pureGate !== true;
}

export function matchCodexToolDeclaration<T extends ProjectedCodexDynamicTool<AnyAgentTool>>(
  entry: T,
  declaration: CodexDynamicToolFunctionSpec | undefined,
): T | undefined {
  if (!declaration) {
    return undefined;
  }
  const candidate =
    declaration.description === entry.description ? entry : previousSearchDeclaration(entry);
  return candidate &&
    declaration.description === candidate.description &&
    isDeepStrictEqual(declaration.inputSchema, candidate.inputSchema)
    ? candidate
    : undefined;
}

export function finalizeCodexToolAvailability(
  entries: readonly ProjectedCodexDynamicTool<AnyAgentTool>[],
  acceptedSpecs?: readonly CodexDynamicToolSpec[],
) {
  const accepted = acceptedSpecs
    ? new Map(flattenCodexDynamicToolFunctions(acceptedSpecs).map((spec) => [spec.name, spec]))
    : undefined;
  let candidates = entries;
  let replacementSearch: ProjectedCodexDynamicTool<AnyAgentTool> | undefined;
  const preparedNames = new Set<string>();
  const quarantinedTools: CodexDynamicToolSchemaQuarantine[] = [];
  for (;;) {
    const snapshots = candidates.map((entry) => ({
      entry,
      parameters: entry.tool.parameters,
      description: entry.tool.description,
    }));
    finalizeAgentToolAvailability(
      candidates.map((entry) => entry.tool),
      { onPrepared: (tool) => preparedNames.add(tool.name) },
    );
    const tools: ProjectedCodexDynamicTool<AnyAgentTool>[] = [];
    for (const { entry, parameters, description } of snapshots) {
      if (
        !preparedNames.has(entry.name) &&
        entry.tool.parameters === parameters &&
        entry.tool.description === description
      ) {
        tools.push(entry);
        continue;
      }
      const projected = projectCodexDynamicTools([entry.tool]);
      tools.push(...projected.tools);
      quarantinedTools.push(...projected.quarantinedTools);
    }
    if (!accepted) {
      return { tools, quarantinedTools, preparedNames, replacementSearch };
    }
    const matching = tools.flatMap((entry) => {
      const candidate = matchCodexToolDeclaration(entry, accepted.get(entry.name));
      if (entry.name === "sessions_search" && candidate && candidate !== entry) {
        replacementSearch = entry;
      }
      return candidate ? [candidate] : [];
    });
    if (matching.length === candidates.length || matching.length === 0) {
      return {
        tools: matching,
        quarantinedTools,
        preparedNames,
        replacementSearch: matching.some((entry) => entry.name === "sessions_search")
          ? replacementSearch
          : undefined,
      };
    }
    candidates = matching;
  }
}
