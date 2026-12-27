import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { redactSensitiveArgv } from "../config/redact-argv.js";
import { toMcpEnvRecord } from "./mcp-config-shared.js";

export type StdioMcpServerLaunchConfig = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
};

type StdioMcpServerLaunchResult =
  | { ok: true; config: StdioMcpServerLaunchConfig }
  | { ok: false; reason: string };

export function resolveStdioMcpServerLaunchConfig(
  raw: unknown,
  options?: { onDroppedEnv?: (key: string, value: unknown) => void },
): StdioMcpServerLaunchResult {
  if (!isRecord(raw)) {
    return { ok: false, reason: "server config must be an object" };
  }
  if (typeof raw.command !== "string" || raw.command.trim().length === 0) {
    if (typeof raw.url === "string" && raw.url.trim().length > 0) {
      return {
        ok: false,
        reason: "not a stdio server (has url)",
      };
    }
    return { ok: false, reason: "its command is missing" };
  }
  const cwd =
    typeof raw.cwd === "string" && raw.cwd.trim().length > 0
      ? raw.cwd
      : typeof raw.workingDirectory === "string" && raw.workingDirectory.trim().length > 0
        ? raw.workingDirectory
        : undefined;
  return {
    ok: true,
    config: {
      command: raw.command,
      args: Array.isArray(raw.args) ? filterStringEntries(raw.args) : undefined,
      env: toMcpEnvRecord(raw.env, { onDroppedEntry: options?.onDroppedEnv }),
      cwd,
    },
  };
}

export function normalizedStdioLaunch(server: unknown) {
  const launch = resolveStdioMcpServerLaunchConfig(server);
  if (!launch.ok) {
    return undefined;
  }
  const { command, args = [], env = {}, cwd } = launch.config;
  return { command, args, env, cwd };
}

export function sameMcpStdioLaunch(before: unknown, after: unknown): boolean {
  const prior = normalizedStdioLaunch(before);
  const next = normalizedStdioLaunch(after);
  return (
    prior !== undefined && next !== undefined && stableStringify(prior) === stableStringify(next)
  );
}

export function describeStdioMcpServerLaunchConfig(config: StdioMcpServerLaunchConfig): string {
  const redactedArgs = redactSensitiveArgv(config.args ?? []);
  const args = redactedArgs.length > 0 ? ` ${redactedArgs.join(" ")}` : "";
  const cwd = config.cwd ? ` (cwd=${config.cwd})` : "";
  return `${config.command}${args}${cwd}`;
}
