import { isRecord } from "@openclaw/normalization-core/record-coerce";

export function isHostedWebSearchTool(tool: unknown): boolean {
  return (
    isRecord(tool) &&
    typeof tool.type === "string" &&
    (tool.type === "web_search" || tool.type.startsWith("web_search_"))
  );
}

export function hasResponsesWebSearchTool(tools: unknown): boolean {
  if (!Array.isArray(tools)) {
    return false;
  }
  return tools.some((tool) => {
    if (!isRecord(tool)) {
      return false;
    }
    if (tool.type === "web_search") {
      return true;
    }
    if (tool.type === "function" && tool.name === "web_search") {
      return true;
    }
    const fn = tool.function;
    return isRecord(fn) && fn.name === "web_search";
  });
}
