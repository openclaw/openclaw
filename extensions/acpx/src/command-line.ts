import { createAgentRegistry, resolvePreferredInstalledAgentCommand } from "acpx/agent-registry";
import type { AcpAgentRegistry } from "acpx/runtime";
import { getRootOptionAwareCommandPath } from "openclaw/plugin-sdk/cli-argv";
import { normalizeOptionalLowercaseString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { CODEX_ACP_PACKAGE } from "./codex-adapter.js";

export type AcpxAgentCommand = string | string[];

/** Generated adapter wrappers run the configured command that follows this argument. */
export const RUN_CONFIGURED_COMMAND_SENTINEL = "--openclaw-run-configured";

export function renderAgentCommand(command: AcpxAgentCommand): string {
  return typeof command === "string"
    ? command
    : command
        .map((part) => (/^[A-Za-z0-9_@%+=:,./^~-]+$/.test(part) ? part : JSON.stringify(part)))
        .join(" ");
}

export function splitCommandParts(value: AcpxAgentCommand): string[] {
  if (Array.isArray(value)) {
    return value;
  }
  const windows = process.platform === "win32";
  const parts: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaping = false;
  let hasPart = false;

  for (const ch of value) {
    if (escaping) {
      current += ch;
      escaping = false;
      hasPart = true;
      continue;
    }
    if (ch === "\\" && quote !== "'" && !windows) {
      escaping = true;
      hasPart = true;
      continue;
    }
    if (windows && ch === '"' && quote !== "'") {
      const backslashes = current.match(/\\+$/)?.[0].length ?? 0;
      current =
        current.slice(0, current.length - backslashes) + "\\".repeat(Math.floor(backslashes / 2));
      if (backslashes % 2 === 1) {
        current += '"';
        continue;
      }
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasPart = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasPart) {
        parts.push(current);
        current = "";
        hasPart = false;
      }
      continue;
    }
    current += ch;
    hasPart = true;
  }

  if (escaping) {
    current += "\\";
  }
  if (quote) {
    throw new Error("Invalid agent command: unterminated quote");
  }
  if (hasPart) {
    parts.push(current);
  }
  return parts;
}

function basename(value: string): string {
  return value.split(/[\\/]/).pop() ?? value;
}

function isEnvAssignment(value: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(value);
}

function unwrapEnvCommand(parts: string[]): string[] {
  const command = parts.at(0);
  if (!command || basename(command) !== "env") {
    return parts;
  }
  let index = 1;
  while (true) {
    const part = parts.at(index);
    if (!part || !isEnvAssignment(part)) {
      break;
    }
    index += 1;
  }
  return parts.slice(index);
}

function matchesExecutableName(value: string, executableName: string): boolean {
  const normalized = basename(value).toLowerCase();
  return normalized === executableName || normalized === `${executableName}.exe`;
}

function matchesPackageSpec(value: string, packageName: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === packageName || normalized.startsWith(`${packageName}@`);
}

function stripModuleExtension(value: string): string {
  return value.replace(/\.[cm]?js$/i, "").toLowerCase();
}

function isAcpCommand(
  command: AcpxAgentCommand | undefined,
  params: { packageName: string; executableName: string },
): boolean {
  if (!command) {
    return false;
  }
  const argv = splitCommandParts(command);
  const parts = unwrapEnvCommand(argv);
  if (parts[0] === process.execPath && argv[1] === "BUN_BE_BUN=1" && parts !== argv) {
    return basename(parts[1] ?? "") === `${params.executableName}-wrapper.mjs`;
  }
  if (!parts.length) {
    return false;
  }
  if (parts.some((part) => matchesPackageSpec(part, params.packageName))) {
    return true;
  }
  const commandName = basename(parts[0] ?? "");
  if (matchesExecutableName(commandName, params.executableName)) {
    return true;
  }
  // The generated Claude wrapper launches with process.execPath, including under Bun.
  if (matchesExecutableName(commandName, "bun")) {
    return (
      params.executableName === "claude-agent-acp" &&
      basename(parts[1] ?? "") === "claude-agent-acp-wrapper.mjs"
    );
  }
  if (!matchesExecutableName(commandName, "node")) {
    return false;
  }
  const scriptName = stripModuleExtension(basename(parts[1] ?? ""));
  return scriptName === params.executableName || scriptName === `${params.executableName}-wrapper`;
}

export function isOpenClawBridgeCommand(command: AcpxAgentCommand | undefined): boolean {
  const [executable = "", ...args] = command ? unwrapEnvCommand(splitCommandParts(command)) : [];
  const runtime =
    basename(executable) !== "openclaw" &&
    (executable === process.execPath || /^(?:node|bun)(?:\.exe)?$/i.test(basename(executable)));
  const scriptName = basename(runtime ? (args[0] ?? "") : executable);
  if (!(runtime ? /^openclaw(?:\.[cm]?js)?$/i.test(scriptName) : scriptName === "openclaw")) {
    return false;
  }
  // The CLI strips root options such as `--profile` before dispatching `acp`.
  const cliArgs = runtime ? args.slice(1) : args;
  return getRootOptionAwareCommandPath([executable, scriptName, ...cliArgs], 1)[0] === "acp";
}

export function isCodexAcpCommand(command: AcpxAgentCommand | undefined): boolean {
  return isAcpCommand(command, {
    packageName: CODEX_ACP_PACKAGE,
    executableName: "codex-acp",
  });
}

export function isClaudeAcpCommand(command: AcpxAgentCommand | undefined): boolean {
  return isAcpCommand(command, {
    packageName: "@agentclientprotocol/claude-agent-acp",
    executableName: "claude-agent-acp",
  });
}

/**
 * npm reads project config (`.npmrc`) and local packages from its working
 * directory, which is the session workspace. Resolve npx and npm exec launches
 * from an OpenClaw-owned prefix instead; the agent process still starts in the
 * workspace, and user and environment npm config still apply. Built-in
 * commands that acpx replaces with an installed binary are left unchanged.
 * A command that already carries this prefix is recomputed from its logical
 * form, so saved sessions follow an agent being installed or removed.
 */
export function withNpmPackagePrefix(command: AcpxAgentCommand, prefix: string): AcpxAgentCommand {
  const prefixArg = `--prefix=${prefix}`;
  const parts = splitCommandParts(command);
  const sentinel = parts.indexOf(RUN_CONFIGURED_COMMAND_SENTINEL) + 1;
  // npm takes options anywhere before its subcommand, so the prefix goes right after the program.
  const insertAt = parts.length - unwrapEnvCommand(parts.slice(sentinel)).length + 1;
  const logical =
    parts[insertAt] === prefixArg
      ? [...parts.slice(0, insertAt), ...parts.slice(insertAt + 1)]
      : parts;
  const program = logical.slice(insertAt - 1);
  const name = basename(program[0] ?? "")
    .toLowerCase()
    .replace(/\.(?:cmd|exe)$/, "");
  if (!(name === "npx" || (name === "npm" && isNpmExec(program.slice(1))))) {
    return command;
  }
  // acpx swaps only a top-level built-in default for its installed binary.
  const result =
    logical[insertAt]?.startsWith("--prefix=") || (insertAt === 1 && hasInstalledLaunch(program))
      ? logical
      : [...logical.slice(0, insertAt), prefixArg, ...logical.slice(insertAt)];
  return result.length === parts.length && result.every((part, index) => part === parts[index])
    ? command
    : result;
}

// npm options that take a separate value when written before the subcommand.
const NPM_VALUE_OPTIONS = new Set([
  "--cache",
  "--call",
  "--globalconfig",
  "--loglevel",
  "--node-options",
  "--otp",
  "--package",
  "--prefix",
  "--registry",
  "--script-shell",
  "--userconfig",
  "--workspace",
  "-C",
  "-c",
  "-w",
]);

function isNpmExec(args: string[]): boolean {
  for (let index = 0; index < args.length; index += 1) {
    const part = args[index] ?? "";
    if (part === "--") {
      return false;
    }
    if (part.startsWith("-")) {
      index += NPM_VALUE_OPTIONS.has(part) ? 1 : 0;
      continue;
    }
    return part === "exec" || part === "x";
  }
  return false;
}

function hasInstalledLaunch([command = "", ...args]: string[]): boolean {
  const installed = resolvePreferredInstalledAgentCommand({ command, args }, (executable) => {
    const launch = createAgentRegistry({ overrides: { [executable]: [executable] } }).inspect(
      executable,
    )?.launch;
    return launch?.kind === "installed" ? launch.argv[0] : undefined;
  });
  return installed !== undefined;
}

export function resolveAgentCommand(params: {
  agentName: string | undefined;
  agentRegistry: AcpAgentRegistry;
}): AcpxAgentCommand | undefined {
  const normalizedAgentName = normalizeOptionalLowercaseString(params.agentName);
  if (!normalizedAgentName) {
    return undefined;
  }
  return splitCommandParts(params.agentRegistry.resolve(normalizedAgentName));
}
