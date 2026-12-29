import { findCompatClosedObjectPaths } from "@openclaw/ai/internal/tool-schema";
import type { AnyAgentTool } from "../agents/tools/common.js";
import type { ProviderToolSchemaDiagnostic } from "./provider-replay.types.js";

const schemaPaths = new WeakMap<object, string[]>();

export function inspectOpenDictionaryToolSchemas(
  tools: readonly Pick<AnyAgentTool, "name" | "parameters">[],
  warnedTools?: ReadonlySet<string>,
): ProviderToolSchemaDiagnostic[] {
  return tools.flatMap((tool, toolIndex) => {
    try {
      const toolName = tool.name;
      if (warnedTools?.has(toolName)) {
        return [];
      }
      const parameters = tool.parameters;
      if (!parameters || typeof parameters !== "object") {
        return [];
      }
      let paths = schemaPaths.get(parameters);
      if (!paths) {
        paths = findCompatClosedObjectPaths(parameters, "");
        schemaPaths.set(parameters, paths);
      }
      const violations = paths.map((path) => `${toolName}.parameters${path}`);
      return violations.length ? [{ toolName, toolIndex, violations }] : [];
    } catch {
      return [];
    }
  });
}
