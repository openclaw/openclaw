import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { resolveIsConfigReadOnly } from "../config/paths.js";
import { ignoreMissingPath } from "../infra/errno.js";
import { writeGitReleaseLauncher } from "../infra/git-release-launcher.js";
import { MAX_LAUNCHER_SCRIPT_BYTES } from "../infra/launcher-script.js";
import { readPackageReleaseSlotSync } from "../infra/package-release-slot-path.js";
import { resolvePrefix } from "./store.js";

const LEGACY_LAUNCHER_SHA256 = "2a385c15d15dd9df5cd3a968909600c548ee70100334a7c2d5ba4fcfe6328fda";

export async function repairLegacyGitReleaseLauncher(params: {
  root: string;
  env?: NodeJS.ProcessEnv;
}): Promise<string | null> {
  const env = params.env ?? process.env;
  if (resolveIsConfigReadOnly(env)) {
    return null;
  }
  const slot = readPackageReleaseSlotSync(path.join(resolvePrefix(env), "openclaw"));
  if (!slot || slot.releaseRoot !== (await fs.realpath(params.root))) {
    return null;
  }
  const launcher = path.join(slot.prefix, "openclaw-launcher.mjs");
  const stat = await fs.lstat(launcher).catch(ignoreMissingPath);
  const uid = process.getuid?.();
  if (
    !stat?.isFile() ||
    stat.size === 0 ||
    stat.size > MAX_LAUNCHER_SCRIPT_BYTES ||
    (uid !== undefined && (stat.uid !== uid || (await fs.stat(slot.prefix)).uid !== uid))
  ) {
    return null;
  }
  const source = await fs.readFile(launcher);
  if (createHash("sha256").update(source).digest("hex") !== LEGACY_LAUNCHER_SHA256) {
    return null;
  }
  return await writeGitReleaseLauncher(slot.prefix);
}
