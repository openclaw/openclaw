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

/** Formats a config path for operator-facing log output. */
export function formatConfigFilePath(
  path: string = resolveConfigPath(process.env, resolveStateDir()),
): string {
  return displayPath(path);
}

/** Builds the config-updated log message, including backup detail only when it exists. */
export function formatConfigUpdatedMessage(
  path: string,
  opts: LogConfigUpdatedOptions = {},
  backupLabel: "Backup" | "Previous config" = "Backup",
): string {
  const displayConfigPath = theme.muted(formatConfigFilePath(path));
  const suffix = opts.suffix ? terminalText` ${opts.suffix}` : "";
  const backupPath = opts.backupPath === undefined ? `${path}.bak` : opts.backupPath;
  const lines = [`Updated config: ${displayConfigPath}${suffix}`];
  if (backupPath && fs.existsSync(backupPath)) {
    // Only mention backups that were actually written; callers can pass `false` for flows that
    // intentionally skip backup creation.
    lines.push(`  ${backupLabel}: ${theme.muted(formatConfigFilePath(backupPath))}`);
  }
  return lines.join("\n");
}

/** Emits the standard config-updated message through the active runtime logger. */
export function logConfigUpdated(runtime: RuntimeEnv, opts: LogConfigUpdatedOptions = {}): void {
  runtime.log(
    formatConfigUpdatedMessage(
      opts.path ?? resolveConfigPath(process.env, resolveStateDir()),
      opts,
    ),
  );
}
