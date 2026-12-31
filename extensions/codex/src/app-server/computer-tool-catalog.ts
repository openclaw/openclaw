import type { AnyAgentTool } from "openclaw/plugin-sdk/agent-harness-runtime";
import { isCodexHostComputer, retainedComputerSchema } from "./dynamic-tool-availability.js";
import type { ProjectedCodexDynamicTool } from "./dynamic-tool-catalog.js";
import type { CodexDynamicToolFunctionSpec, CodexDynamicToolSpec } from "./protocol.js";
import { codexDynamicToolsFingerprint } from "./thread-fingerprints.js";

type ComputerEntry = ProjectedCodexDynamicTool<AnyAgentTool>;
export type ManagedComputerDeclaration = {
  fingerprint: string;
  declaration: CodexDynamicToolFunctionSpec;
};

export function registerCodexComputerTool(tools: AnyAgentTool[], registered: AnyAgentTool[]) {
  const computer = tools.find(isCodexHostComputer);
  if (!computer) {
    return registered;
  }
  const index = registered.findIndex((tool) => tool.name === "computer");
  if (index === -1) {
    return [...registered, computer];
  }
  const current = registered[index];
  return current && isCodexHostComputer(current) ? registered.with(index, computer) : registered;
}

export function retainManagedComputerDeclaration(
  specs: CodexDynamicToolSpec[],
  entry: ComputerEntry | undefined,
  saved: ManagedComputerDeclaration,
) {
  if (
    !entry ||
    !isCodexHostComputer(entry.tool) ||
    codexDynamicToolsFingerprint(specs) === saved.fingerprint
  ) {
    return specs;
  }
  const schema = retainedComputerSchema(entry, saved.declaration);
  if (!schema) {
    return specs;
  }
  const restore = (spec: CodexDynamicToolFunctionSpec) =>
    spec.name === entry.name
      ? {
          ...spec,
          description: saved.declaration.description,
          inputSchema: saved.declaration.inputSchema,
        }
      : spec;
  const restored = specs.map((spec) =>
    spec.type === "namespace" ? { ...spec, tools: spec.tools.map(restore) } : restore(spec),
  );
  if (codexDynamicToolsFingerprint(restored) !== saved.fingerprint) {
    return specs;
  }
  entry.inputSchema = schema;
  return restored;
}
