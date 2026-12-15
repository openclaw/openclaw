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
