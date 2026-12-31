import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { AsyncContext } from "../../shared/async-context.js";
import { runWithAsyncStore } from "../../shared/async-store.js";
import { wrapAgentToolExecutionContext } from "../agent-tool-metadata.js";
import type { AnyAgentTool } from "./common.js";

const pinnedCategory = new AsyncContext<boolean | readonly string[]>(Symbol("webSearchCategory"));

export function getPinnedWebSearchCategory(category: unknown): boolean | "previous" | undefined {
  const pin = pinnedCategory.getStore();
  if (typeof pin === "boolean" || pin === undefined) {
    return pin;
  }
  return typeof category === "string" && pin.includes(category) ? "previous" : undefined;
}

export function webSearchCategoryValues(tool: AnyAgentTool): string[] {
  const properties = isRecord(tool.parameters) ? tool.parameters.properties : undefined;
  const category = isRecord(properties) ? properties.category : undefined;
  return isRecord(category) && Array.isArray(category.enum)
    ? category.enum.filter((value): value is string => typeof value === "string")
    : [];
}

export function bindWebSearchSessionCategory(
  tool: AnyAgentTool,
  catalogValues?: readonly string[],
): AnyAgentTool {
  const advertised = catalogValues ?? webSearchCategoryValues(tool).length > 0;
  const run = <R>(operation: () => Promise<R>) =>
    runWithAsyncStore(pinnedCategory, advertised, operation);
  const wrap = (source: AnyAgentTool): AnyAgentTool =>
    wrapAgentToolExecutionContext(
      source,
      (...args) => run(() => source.execute(...args)),
      run,
      wrap,
    );
  return wrap(tool);
}
