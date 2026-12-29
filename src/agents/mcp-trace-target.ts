import fs from "node:fs";
import path from "node:path";
import { readFileWindowFullySync } from "@openclaw/fs-safe/advanced";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
import { parseMcpTraceparentOrigin } from "../config/mcp-traceparent-origin.js";
import type { McpConfig } from "../config/types.mcp.js";
import { isDispatchWrapperExecutable } from "../infra/dispatch-wrapper-resolution.js";
import { normalizeExecutableToken } from "../infra/exec-wrapper-tokens.js";
import {
  isExecutableFile,
  isRegularFile,
  resolveExecutableFromPathEnv,
} from "../infra/executable-path.js";
import { mergeProcessEnv, resolveEnvironmentValue } from "../infra/process-env.js";
import { unwrapKnownShellMultiplexerInvocation } from "../infra/shell-wrapper-resolution.js";
import { hasUnixExecutableHeader } from "../infra/unix-executable-header.js";
import { resolveWindowsSpawnProgramCandidate } from "../plugin-sdk/windows-spawn.js";
import { isWindowsBatchCommand, resolveWindowsChildCommand } from "../process/windows-command.js";
import { parseMcpDockerCommand } from "./mcp-docker-command.js";
import { normalizedStdioLaunch, sameMcpStdioLaunch } from "./mcp-stdio.js";
import { resolveMcpTransportConfig } from "./mcp-transport-config.js";

function dockerTraceExclusion(
  command: string,
  args: string[],
): { reason: "shell" | "docker" } | undefined {
  const docker = parseMcpDockerCommand(command, args);
  if (docker.kind !== "other") {
    return { reason: docker.kind === "unsafe" && docker.unverifiedShell ? "shell" : "docker" };
  }
  return undefined;
}

function resolveWindowsTraceExecutable(
  program: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): string | { reason: "windows-suffix" } | undefined {
  const { root, dir, base } = path.win32.parse(program);
  if (!dir || (root && root !== path.parse(cwd).root && root.length < 3)) {
    return undefined;
  }
  const file = path.isAbsolute(program) ? program : path.resolve(cwd, program);
  const dot = base.indexOf(".");
  if (dot >= 0 && dot < base.length - 1 && isRegularFile(file)) {
    return /\.(exe|com)$/iu.test(base) ? file : undefined;
  }
  const prefix = file.endsWith(".") ? file : file + ".";
  const native = isExecutableFile(prefix + "com") ? prefix + "com" : prefix + "exe";
  if (
    process.versions.bun &&
    !program.includes("/") &&
    !/\.(exe|com)$/iu.test(base) &&
    resolveEnvironmentValue(env, "PATH")
  ) {
    const bun = [".exe", ".cmd", ".bat", ".com"].map((suffix) => file + suffix).find(isRegularFile);
    if (bun !== native && (bun || isRegularFile(native))) {
      return { reason: "windows-suffix" };
    }
  }
  return native;
}

function isStdioDispatcher(program: string): boolean {
  const name = normalizeExecutableToken(program);
  return (
    isDispatchWrapperExecutable(name) ||
    (name.startsWith("g") && isDispatchWrapperExecutable(name.slice(1))) ||
    unwrapKnownShellMultiplexerInvocation([name]).kind !== "not-wrapper"
  );
}

function inspectStdioExecutable(file: string): "non-native" | "unreadable" | undefined {
  const { O_RDONLY, O_NONBLOCK, O_NOFOLLOW } = fs.constants;
  try {
    const fd = fs.openSync(file, O_RDONLY | O_NONBLOCK | O_NOFOLLOW);
    try {
      const prefix = Buffer.alloc(4);
      const size = readFileWindowFullySync(fd, prefix, 0);
      return hasUnixExecutableHeader(prefix.subarray(0, size)) ? undefined : "non-native";
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "unreadable";
  }
}

export function resolveStdioTraceTarget(
  name: string,
  server: unknown,
  launchEnv?: NodeJS.ProcessEnv,
  started?: { pid?: number },
):
  | { target: string }
  | {
      reason:
        | "ambiguous"
        | "empty-path"
        | "docker"
        | "launcher"
        | "non-native"
        | "unreadable"
        | "shell"
        | "windows-cwd"
        | "windows-wrapper"
        | "windows-suffix";
    }
  | undefined {
  const launch = normalizedStdioLaunch(server);
  if (!launch) {
    return undefined;
  }
  const excluded = dockerTraceExclusion(launch.command, launch.args);
  if (excluded) {
    return excluded;
  }
  if (process.platform === "win32" && launch.cwd && !path.isAbsolute(launch.cwd)) {
    return { reason: "windows-cwd" };
  }
  try {
    const directory = launch.cwd ?? ".";
    const launchCwd =
      process.platform === "win32"
        ? path.resolve(directory)
        : path.isAbsolute(directory)
          ? directory
          : process.cwd() + path.sep + directory;
    const cwd = fs.realpathSync.native(launchCwd);
    const { command } = launch;
    const env =
      launchEnv ??
      mergeProcessEnv([{ PATH: process.env.PATH, PATHEXT: process.env.PATHEXT }, launch.env]);
    let executable: string | undefined;
    if (process.platform === "win32") {
      const candidate = resolveWindowsSpawnProgramCandidate({ command, env });
      const program = resolveWindowsChildCommand(command, candidate);
      if (candidate.resolution !== "direct" || isWindowsBatchCommand(program)) {
        return { reason: "windows-wrapper" };
      }
      const resolved = resolveWindowsTraceExecutable(program, launchCwd, env);
      if (typeof resolved !== "string") {
        return resolved;
      }
      executable = resolved;
    } else if (command.includes("/")) {
      executable = path.isAbsolute(command) ? command : cwd + "/" + command;
    } else if (env.PATH !== undefined) {
      if (process.versions.bun && !env.PATH) {
        return { reason: "empty-path" };
      }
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
    if (path.basename(recipient) !== path.basename(command)) {
      const resolvedExclusion = dockerTraceExclusion(recipient, launch.args);
      if (resolvedExclusion) {
        return resolvedExclusion;
      }
    }
    if (isStdioDispatcher(command) || isStdioDispatcher(recipient)) {
      return { reason: "launcher" };
    }
    if (started && process.platform === "linux") {
      if (!started.pid || fs.readlinkSync(`/proc/${started.pid}/exe`) !== recipient) {
        return undefined;
      }
    } else if (process.platform !== "win32") {
      const reason = inspectStdioExecutable(recipient);
      if (reason) {
        return { reason };
      }
    }
    return {
      target: "stdio:" + sha256Hex(stableStringify([name, launch, cwd, recipient])),
    };
  } catch {
    return undefined;
  }
}

export function resolveConfiguredMcpTraceTarget(
  mcp: McpConfig | undefined,
  name: string,
  effectiveServer: unknown,
): { target: string; full: boolean } | undefined {
  const servers = mcp?.servers;
  if (!servers || !Object.hasOwn(servers, name)) {
    return undefined;
  }
  const full = mcp.traceContextTargets;
  const target = full && Object.hasOwn(full, name) ? full[name] : undefined;
  if (typeof target === "string" && target.startsWith("stdio:")) {
    return sameMcpStdioLaunch(servers[name], effectiveServer) ? { target, full: true } : undefined;
  }
  const origins = mcp.traceparentOrigins;
  const allowed = parseMcpTraceparentOrigin(
    target ?? (origins && Object.hasOwn(origins, name) ? origins[name] : undefined),
  );
  if (!allowed) {
    return undefined;
  }
  const declared = resolveMcpTransportConfig(name, servers[name], { logWarnings: false });
  return declared?.kind === "http" && new URL(declared.url).origin === allowed
    ? { target: allowed, full: target !== undefined }
    : undefined;
}

export function resolveMcpTraceTarget(
  mcp: McpConfig | undefined,
  name: string,
  effectiveServer: unknown,
  launchEnv?: NodeJS.ProcessEnv,
  started?: { pid?: number },
): { target: string; full: boolean } | undefined {
  const consent = resolveConfiguredMcpTraceTarget(mcp, name, effectiveServer);
  if (!consent?.target.startsWith("stdio:")) {
    return consent;
  }
  const resolved = resolveStdioTraceTarget(name, effectiveServer, launchEnv, started);
  return resolved && "target" in resolved && resolved.target === consent.target
    ? { target: "stdio", full: true }
    : undefined;
}
