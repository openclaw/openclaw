import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { theme } from "../../packages/terminal-core/src/theme.js";
import { HOOK_INSTALL_ERROR_CODE } from "../hooks/install.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { formatCliCommand } from "./command-format.js";

export function createPluginInstallLogger(runtime: RuntimeEnv = defaultRuntime): {
  info: (msg: string) => void;
  warn: (msg: string) => void;
} {
  return {
    info: (msg) => runtime.log(msg),
    warn: (msg) => runtime.log(msg.includes("╭─") ? msg : theme.warn(msg)),
  };
}

export function formatPluginInstallWithHookFallbackError(
  pluginError: string,
  hookFallback: { error: string; code?: string },
): string {
  const formattedPluginError = formatPluginInstallAttemptError(pluginError);
  if (/plugin already exists: .+ \(delete it first\)/.test(pluginError)) {
    return `${formattedPluginError}\nRerun install with \`--force\` to replace it. To upgrade the tracked plugin instead, stop the Gateway, run \`${formatCliCommand("openclaw plugins update <id-or-npm-spec>")}\`, then start the Gateway again, even if the update fails.`;
  }
  if (
    pluginError.startsWith("Invalid extensions directory:") ||
    pluginError === "Invalid path: must stay within extensions directory" ||
    hookFallback.code === HOOK_INSTALL_ERROR_CODE.MISSING_OPENCLAW_HOOKS
  ) {
    return formattedPluginError;
  }
  return `${formattedPluginError}\nAlso not a valid hook pack: ${formatPluginInstallAttemptError(hookFallback.error)}`;
}

const MISSING_GIT_FOR_NPM_DEPENDENCY_HINT =
  "Git is required because one of this plugin's npm dependencies is fetched from a git URL, but `git` was not found on PATH. Install Git and rerun the install. On Windows, use `winget install --id Git.Git -e` or add a portable Git `bin` directory to PATH.";

function formatPluginInstallAttemptError(error: string): string {
  const normalized = normalizeLowercaseStringOrEmpty(error);
  return /\bspawn\s+git\b/u.test(normalized) &&
    /\benoent\b/u.test(normalized) &&
    !error.includes(MISSING_GIT_FOR_NPM_DEPENDENCY_HINT)
    ? `${error}\n\n${MISSING_GIT_FOR_NPM_DEPENDENCY_HINT}`
    : error;
}
