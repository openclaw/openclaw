import { resolveStdioTraceTarget } from "./mcp-trace-target.js";

export function mcpStdioTraceTarget(
  ...args: Parameters<typeof resolveStdioTraceTarget>
): string | undefined {
  const result = resolveStdioTraceTarget(...args);
  return result && "target" in result ? result.target : undefined;
}
