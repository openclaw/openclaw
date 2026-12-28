import fs from "node:fs";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { resolveStdioTraceTarget } from "./mcp-trace-target.js";

export function previousStdioGrant(
  probe: { cwd: string; command: string; args: string[]; env: Record<string, string> },
  file: string,
) {
  return (
    "stdio:" +
    sha256Hex(stableStringify(["probe", probe, fs.realpathSync(probe.cwd), fs.realpathSync(file)]))
  );
}

export function mcpStdioTraceTarget(
  ...args: Parameters<typeof resolveStdioTraceTarget>
): string | undefined {
  const result = resolveStdioTraceTarget(...args);
  return result && "target" in result ? result.target : undefined;
}
