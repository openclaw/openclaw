import { isDeepStrictEqual } from "node:util";
import type { AnyAgentTool } from "openclaw/plugin-sdk/agent-harness-runtime";
import { applyGatewayToolPolicy } from "openclaw/plugin-sdk/agent-harness-tool-runtime";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { getRuntimeConfigSnapshot } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { isCodexHostComputer, retainedComputerSchema } from "./dynamic-tool-availability.js";
import type { ProjectedCodexDynamicTool } from "./dynamic-tool-catalog.js";
import {
  isJsonObject,
  type CodexDynamicToolFunctionSpec,
  type CodexDynamicToolSpec,
} from "./protocol.js";

type ComputerEntry = ProjectedCodexDynamicTool<AnyAgentTool>;
export type ManagedComputerDeclaration = {
  fingerprint: string;
  fingerprintCatalog: (catalog: readonly CodexDynamicToolSpec[]) => string;
  declaration: CodexDynamicToolFunctionSpec;
  catalog: CodexDynamicToolSpec[];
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
  entries: Pick<Map<string, ComputerEntry>, "get" | "delete">,
  saved: ManagedComputerDeclaration,
  config: OpenClawConfig | undefined = getRuntimeConfigSnapshot() ?? undefined,
) {
  const proposedFingerprint = saved.fingerprintCatalog(specs);
  if (proposedFingerprint === saved.fingerprint) {
    return specs;
  }
  const entry = entries.get("computer");
  const schema = entry && retainedComputerSchema(entry, saved.declaration);
  if (!entry || schema === null) {
    if (!config?.tools?.gatewayPolicy) {
      return specs;
    }
    const parameters = saved.declaration.inputSchema;
    const [allowed] = applyGatewayToolPolicy([{ name: "computer", parameters }], config);
    if (!allowed || !isDeepStrictEqual(allowed.parameters, parameters)) {
      return specs;
    }
  }
  if (!entry) {
    const remaining = saved.catalog.flatMap<CodexDynamicToolSpec>((spec) => {
      if (spec.type === "function") {
        return spec.name === "computer" ? [] : [spec];
      }
      const tools = spec.tools.filter((tool) => tool.name !== "computer");
      return tools.length ? [{ ...spec, tools }] : [];
    });
    return saved.fingerprintCatalog(remaining) === proposedFingerprint ? saved.catalog : specs;
  }
  if (schema === undefined) {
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
  if (saved.fingerprintCatalog(restored) !== saved.fingerprint) {
    return specs;
  }
  if (schema === null) {
    entries.delete(entry.name);
  } else {
    entry.inputSchema = schema;
  }
  return restored;
}

function hostTargets(schema: unknown) {
  if (!isJsonObject(schema) || !isJsonObject(schema.properties)) {
    return undefined;
  }
  const target = schema.properties.target;
  return isJsonObject(target) && Array.isArray(target.enum) ? target.enum : undefined;
}

export function prepareCodexComputerTarget(entry: ComputerEntry, args: unknown) {
  if (!isCodexHostComputer(entry.tool) || !isJsonObject(args)) {
    return args;
  }
  const accepted = hostTargets(entry.inputSchema);
  if (accepted?.length !== 1 || accepted[0] !== "node") {
    return args;
  }
  if (args.target === "gateway") {
    throw new Error("The Gateway desktop is unavailable for this thread. Select a paired node.");
  }
  return args.target === undefined &&
    args.node === undefined &&
    args.environmentId === undefined &&
    hostTargets(entry.tool.parameters)?.includes("gateway")
    ? { ...args, target: "node" }
    : args;
}
