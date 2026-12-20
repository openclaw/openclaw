import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { parse as parseDotEnv } from "dotenv";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { isNamedProfile, resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { resolveGatewayDotEnvPath } from "../infra/dotenv-global-paths.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";

const SELECTOR =
  /\b(?:OPENCLAW_(?:CONFIG_PATH|STATE_DIR|PROFILE|HOME)|HOME|USERPROFILE)\b|\$include/;
const DOTENV_SELECTOR = new RegExp(SELECTOR, process.platform === "win32" ? "i" : "");

export function resolveLauncherConfig(): { config: string; stateDir: string } | undefined {
  const profile = parseCliProfileArgs(process.argv);
  const env = { ...process.env };
  if (
    !profile.ok ||
    !(
      profile.profile ||
      isNamedProfile(env) ||
      normalizeHomeDirValue(env.OPENCLAW_HOME) ||
      env.OPENCLAW_STATE_DIR?.trim() ||
      env.OPENCLAW_CONFIG_PATH?.trim()
    )
  ) {
    return undefined;
  }
  if (profile.profile) {
    applyCliProfileEnv({ profile: profile.profile, env });
  }
  const selection = { config: resolveConfigPath(env), stateDir: resolveStateDir(env) };
  const stateEnvPath = path.join(selection.stateDir, ".env");
  const gatewayEnvPath = resolveGatewayDotEnvPath(
    stateEnvPath,
    resolveRequiredHomeDir(env, os.homedir),
  );
  const pathsPinned =
    path.isAbsolute(env.OPENCLAW_STATE_DIR?.trim() ?? "") &&
    path.isAbsolute(env.OPENCLAW_CONFIG_PATH?.trim() ?? "");
  for (const [file, kind] of [
    ...(pathsPinned ? [] : [[selection.config, "config"] as const]),
    [stateEnvPath, "dotenv"],
    [path.join(resolveConfigDir(env), ".env"), "dotenv"],
    ...(gatewayEnvPath ? [[gatewayEnvPath, "dotenv"] as const] : []),
  ] as const) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    if (
      kind === "dotenv"
        ? Object.keys(parseDotEnv(text)).some((key) => DOTENV_SELECTOR.test(key))
        : SELECTOR.test(text)
    ) {
      return undefined;
    }
  }
  return selection;
}
