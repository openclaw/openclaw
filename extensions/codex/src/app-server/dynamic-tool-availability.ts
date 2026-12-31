import { isDeepStrictEqual } from "node:util";
import {
  finalizeAgentToolAvailability,
  getChannelAgentToolMeta,
  getPluginToolMeta,
  type AnyAgentTool,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  projectCodexDynamicTools,
  type CodexDynamicToolSchemaQuarantine,
  type ProjectedCodexDynamicTool,
} from "./dynamic-tool-catalog.js";
import {
  flattenCodexDynamicToolFunctions,
  isJsonObject,
  type CodexDynamicToolFunctionSpec,
  type CodexDynamicToolSpec,
  type JsonObject,
  type JsonValue,
} from "./protocol.js";

/** Prepare the actual executable set, then reproject only changed owner definitions. */
export function finalizeCodexToolAvailability(
  entries: readonly ProjectedCodexDynamicTool<AnyAgentTool>[],
  acceptedSpecs?: readonly CodexDynamicToolSpec[],
  match: "exact" | "supervised" = "exact",
) {
  const accepted = acceptedSpecs
    ? new Map(flattenCodexDynamicToolFunctions(acceptedSpecs).map((spec) => [spec.name, spec]))
    : undefined;
  let candidates = entries;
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
      return { tools, quarantinedTools, preparedNames };
    }
    const matching = tools.flatMap((entry) => {
      if (match === "supervised" && entry.name !== "computer") {
        return [entry];
      }
      const declaration = accepted.get(entry.name);
      if (!declaration) {
        return [];
      }
      if (
        declaration.description === entry.description &&
        isDeepStrictEqual(declaration.inputSchema, entry.inputSchema)
      ) {
        return [entry];
      }
      const inputSchema = retainedComputerSchema(entry, declaration);
      return inputSchema ? [{ ...entry, inputSchema }] : [];
    });
    if (matching.length === candidates.length || matching.length === 0) {
      return { tools: matching, quarantinedTools, preparedNames };
    }
    // Removing an incompatible executor can change a dependent owner's contract.
    // Reprepare only the surviving cohort; every retry removes at least one tool.
    candidates = matching;
  }
}

export function isCodexHostComputer(tool: AnyAgentTool): boolean {
  return (
    tool.name === "computer" &&
    tool.catalogMode === "direct-only" &&
    tool.executionMode === "sequential" &&
    !getPluginToolMeta(tool) &&
    !getChannelAgentToolMeta(tool)
  );
}

function desktopContract(schema: JsonValue) {
  if (!isJsonObject(schema) || !isJsonObject(schema.properties)) {
    return undefined;
  }
  const { action, node, target } = schema.properties;
  if (!isJsonObject(action)) {
    return undefined;
  }
  const { enum: actions, ...selector } = action;
  if (!Array.isArray(actions) || !actions.every((name) => typeof name === "string")) {
    return undefined;
  }
  const properties: JsonObject = { ...schema.properties, action: selector };
  let nodeOnlyTarget: JsonObject | undefined;
  if (target !== undefined || node !== undefined || properties.environmentId !== undefined) {
    if (!isJsonObject(node) || !isJsonObject(target)) {
      return undefined;
    }
    const { enum: targets, description: _targetHelp, ...targetShape } = target;
    if (
      !Array.isArray(targets) ||
      !targets.includes("node") ||
      !targets.every((name) => name === "node" || name === "gateway")
    ) {
      return undefined;
    }
    properties.target = targetShape;
    if (!targets.includes("gateway")) {
      nodeOnlyTarget = target;
    }
  }
  for (const name of ["text", "duration", "query", "depth", "maxElements"]) {
    const property = properties[name];
    if (isJsonObject(property)) {
      const { description: _description, ...shape } = property;
      properties[name] = shape;
    }
  }
  if (actions.includes("run_steps")) {
    delete properties.steps;
  }
  return {
    actions,
    nodeOnlyTarget,
    steps: schema.properties.steps,
    shape: { ...schema, properties },
  };
}

export function retainedComputerSchema(
  entry: ProjectedCodexDynamicTool<AnyAgentTool>,
  saved: CodexDynamicToolFunctionSpec,
) {
  const schema = entry.inputSchema;
  if (!isCodexHostComputer(entry.tool) || saved.name !== entry.name || !isJsonObject(schema)) {
    return undefined;
  }
  const live = desktopContract(schema);
  const prior = desktopContract(saved.inputSchema);
  if (!live || !prior || !isDeepStrictEqual(live.shape, prior.shape)) {
    return undefined;
  }
  const actions = live.actions.filter((action) => prior.actions.includes(action));
  if (actions.includes("run_steps") && !isDeepStrictEqual(live.steps, prior.steps)) {
    return undefined;
  }
  const properties = schema.properties;
  if (!actions.length) {
    return null;
  }
  if (!isJsonObject(properties) || !isJsonObject(properties.action)) {
    return undefined;
  }
  return {
    ...schema,
    properties: {
      ...properties,
      action: { ...properties.action, enum: actions },
      ...(prior.nodeOnlyTarget ? { target: prior.nodeOnlyTarget } : {}),
    },
  };
}
