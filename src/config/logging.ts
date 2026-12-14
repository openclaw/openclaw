import fs from "node:fs";
import { terminalText } from "../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../packages/terminal-core/src/theme.js";
import type { RuntimeEnv } from "../runtime.js";
import { displayPath } from "../utils.js";
import { resolveConfigPath, resolveStateDir } from "./paths.js";

type LogConfigUpdatedOptions = {
  path?: string;
  backupPath?: string | false;
  suffix?: string;
};

export function formatConfigFilePath(
  path: string = resolveConfigPath(process.env, resolveStateDir()),
): string {
  return displayPath(path);
}

export function formatConfigUpdatedMessage(
  path: string,
  opts: LogConfigUpdatedOptions = {},
): string {
  const displayConfigPath = theme.muted(formatConfigFilePath(path));
  const suffix = opts.suffix ? terminalText` ${opts.suffix}` : "";
  const backupPath = opts.backupPath === undefined ? `${path}.bak` : opts.backupPath;
  const lines = [`Updated config: ${displayConfigPath}${suffix}`];
  if (backupPath && fs.existsSync(backupPath)) {
    lines.push(`  Backup: ${theme.muted(formatConfigFilePath(backupPath))}`);
  }
  return lines.join("\n");
}

export function logConfigUpdated(runtime: RuntimeEnv, opts: LogConfigUpdatedOptions = {}): void {
  runtime.log(
    formatConfigUpdatedMessage(
      opts.path ?? resolveConfigPath(process.env, resolveStateDir()),
      opts,
    ),
  );
}
