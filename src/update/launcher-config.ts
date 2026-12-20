import fs from "node:fs";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { parse as parseDotEnv } from "dotenv";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { isNamedProfile, resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { resolveGatewayDotEnvPath } from "../infra/dotenv-global-paths.js";
import { cloneEnvWithPlatformSemantics } from "../infra/env.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";

const SELECTOR =
  /\b(?:OPENCLAW_(?:CONFIG_PATH|STATE_DIR|PROFILE|HOME)|HOME|USERPROFILE)\b|\$include/;
const isDotEnvSelector = (key: string) =>
  SELECTOR.test(process.platform === "win32" ? key.toUpperCase() : key);

export function resolveLauncherConfig(): { config: string; stateDir: string } | undefined {
  const profile = parseCliProfileArgs(process.argv);
  const env = cloneEnvWithPlatformSemantics(process.env);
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
  const gatewayEnvPath = resolveGatewayDotEnvPath(stateEnvPath, resolveRequiredHomeDir(env));
  const pathsPinned =
    path.isAbsolute(env.OPENCLAW_STATE_DIR?.trim() ?? "") &&
    path.isAbsolute(env.OPENCLAW_CONFIG_PATH?.trim() ?? "");
  for (const [file, isDotEnv] of [
    ...(pathsPinned ? [] : [[selection.config, false] as const]),
    [stateEnvPath, true],
    [path.join(resolveConfigDir(env), ".env"), true],
    ...(gatewayEnvPath ? [[gatewayEnvPath, true] as const] : []),
  ] as const) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (isDotEnv ? Object.keys(parseDotEnv(text)).some(isDotEnvSelector) : SELECTOR.test(text)) {
        return undefined;
      }
    } catch {}
  }
  return selection;
}
