import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ToolSearchCatalogToolExecutor } from "./tool-search-types.js";
import { AUTOMATIONS_TOOL_NAME } from "./tools/automations-tool-name.js";

export function isDispatchRead(name: string, input: unknown): boolean {
  return (
    name === "read" ||
    (name === AUTOMATIONS_TOOL_NAME && isRecord(input) && input.action === "list")
  );
}

export const completedCatalogReadResults = new WeakMap<
  Parameters<ToolSearchCatalogToolExecutor>[0],
  object
>();

// Key by the fresh dispatch envelope. Inner result objects can be reused across calls.
export const completedDispatchReads = new WeakSet<object>();
