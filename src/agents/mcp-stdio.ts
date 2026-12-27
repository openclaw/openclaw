import fs from "node:fs";
import path from "node:path";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { filterStringEntries } from "@openclaw/normalization-core/string-normalization";
import { redactSensitiveArgv } from "../config/redact-argv.js";
import { isExecutableFile, resolveExecutableFromPathEnv } from "../infra/executable-path.js";
import { mergeProcessEnv } from "../infra/process-env.js";
import { resolveWindowsSpawnProgramCandidate } from "../plugin-sdk/windows-spawn.js";
import { toMcpEnvRecord } from "./mcp-config-shared.js";
import { parseMcpDockerCommand } from "./mcp-docker-command.js";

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

function normalizedStdioLaunch(server: unknown) {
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

export function mcpStdioTraceTarget(
  ...args: Parameters<typeof resolveStdioTraceTarget>
): string | undefined {
  const result = resolveStdioTraceTarget(...args);
  return result && "target" in result ? result.target : undefined;
}

export function resolveStdioTraceTarget(
  name: string,
  server: unknown,
  launchEnv?: NodeJS.ProcessEnv,
  started?: { pid?: number },
): { target: string } | { reason: "ambiguous" } | undefined {
  const launch = normalizedStdioLaunch(server);
  if (!launch || parseMcpDockerCommand(launch.command, launch.args).kind !== "other") {
    return undefined;
  }
  try {
    const directory = launch.cwd ?? ".";
    const cwd = fs.realpathSync.native(
      path.isAbsolute(directory) ? directory : process.cwd() + path.sep + directory,
    );
    const { command } = launch;
    const env =
      launchEnv ??
      mergeProcessEnv([{ PATH: process.env.PATH, PATHEXT: process.env.PATHEXT }, launch.env]);
    let executable: string | undefined;
    if (process.platform === "win32") {
      const candidate = resolveWindowsSpawnProgramCandidate({ command, env });
      if (candidate.resolution !== "direct" || !/\.(exe|com)$/iu.test(candidate.command)) {
        return undefined;
      }
      const { root } = path.win32.parse(candidate.command);
      if (root && root !== path.parse(cwd).root && root.length < 3) {
        return undefined;
      }
      if (path.isAbsolute(candidate.command)) {
        executable = candidate.command;
      } else if (candidate.command.includes("/") || candidate.command.includes("\\")) {
        executable = path.resolve(cwd, candidate.command);
      }
    } else if (command.includes("/")) {
      executable = path.isAbsolute(command) ? command : cwd + "/" + command;
    } else if (env.PATH !== undefined) {
      const search =
        process.platform === "linux" ? [env.PATH] : new Set(env.PATH.split(path.delimiter));
      for (const entry of search) {
        const match = resolveExecutableFromPathEnv(command, entry, env, { cwd, useCache: false });
        if (!match) {
          continue;
        }
        const file = fs.realpathSync.native(match);
        if (executable && executable !== file) {
          return { reason: "ambiguous" };
        }
        executable = file;
      }
    }
    if (!executable || !isExecutableFile(executable) || !fs.statSync(cwd).isDirectory()) {
      return undefined;
    }
    const recipient = fs.realpathSync.native(executable);
    if (started && process.platform === "linux" && !command.includes("/")) {
      if (!started.pid || fs.readlinkSync(`/proc/${started.pid}/exe`) !== recipient) {
        return undefined;
      }
    }
    return { target: "stdio:" + sha256Hex(stableStringify([name, launch, cwd, recipient])) };
  } catch {
    return undefined;
  }
}

export function describeStdioMcpServerLaunchConfig(config: StdioMcpServerLaunchConfig): string {
  const redactedArgs = redactSensitiveArgv(config.args ?? []);
  const args = redactedArgs.length > 0 ? ` ${redactedArgs.join(" ")}` : "";
  const cwd = config.cwd ? ` (cwd=${config.cwd})` : "";
  return `${config.command}${args}${cwd}`;
}
