import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { normalizeHomeDirValue } from "@openclaw/normalization-core/home-dir";
import { applyCliProfileEnv, parseCliProfileArgs } from "../cli/profile.js";
import { isNamedProfile, resolveConfigPath, resolveStateDir } from "../config/paths.js";
import { resolveRequiredHomeDir } from "../infra/home-dir.js";

const SELECTOR =
  /\b(?:OPENCLAW_(?:CONFIG_PATH|STATE_DIR|PROFILE|HOME)|HOME|USERPROFILE)\b|\$include/;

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
  const pathsPinned =
    path.isAbsolute(env.OPENCLAW_STATE_DIR?.trim() ?? "") &&
    path.isAbsolute(env.OPENCLAW_CONFIG_PATH?.trim() ?? "");
  for (const file of [
    ...(pathsPinned ? [] : [selection.config]),
    path.join(selection.stateDir, ".env"),
    path.join(path.dirname(selection.config), ".env"),
    path.join(resolveRequiredHomeDir(env, os.homedir), ".config", "openclaw", "gateway.env"),
  ]) {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8").replaceAll("\0", "");
    } catch {
      continue;
    }
    if (SELECTOR.test(file === selection.config ? text : text.replace(/#.*$/gm, ""))) {
      return undefined;
    }
  }
  return selection;
}
