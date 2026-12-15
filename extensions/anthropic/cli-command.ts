import path from "node:path";
import { executableFileExistsSync } from "openclaw/plugin-sdk/path-existence-runtime";
import { CLAUDE_CLI_COMMAND } from "./cli-constants.js";
import { resolveClaudeCatalogHomeDir } from "./session-catalog-home.js";

export function claudeInstallLocation(env: NodeJS.ProcessEnv) {
  const home = resolveClaudeCatalogHomeDir(env);
  const prefix = path.join(home, ".openclaw", "tools", "claude-code");
  const launcher =
    process.platform === "win32"
      ? path.join(prefix, "claude.cmd")
      : path.join(prefix, "bin", "claude");
  return { home, prefix, launcher };
}

export function resolveClaudeCommand(env: NodeJS.ProcessEnv = process.env) {
  const { launcher } = claudeInstallLocation(env);
  return executableFileExistsSync(launcher, process.platform) ? launcher : CLAUDE_CLI_COMMAND;
}

export function claudeLoginInstructions(
  env: NodeJS.ProcessEnv,
  command = resolveClaudeCommand(env),
) {
  const launcher =
    command !== claudeInstallLocation(env).launcher
      ? command
      : process.platform === "win32"
        ? String.raw`& "$HOME\.openclaw\tools\claude-code\claude.cmd"`
        : "~/.openclaw/tools/claude-code/bin/claude";
  const directories = ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"]
    .filter((key) => env[key] !== undefined)
    .map((key) => `${key}: ${JSON.stringify(env[key])}`);
  const setup = directories.length
    ? `Match the Gateway’s environment in your terminal (${directories.join("; ")}). `
    : "";
  return { setup, login: `${launcher} auth login`, status: `${launcher} auth status --json` };
}
