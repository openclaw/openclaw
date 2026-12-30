import { constants, statSync } from "node:fs";
import { access, readFile } from "node:fs/promises";
import path from "node:path";
import { safeParseJsonRecord } from "@openclaw/normalization-core/json-coercion";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizePathForComparison } from "../config/paths.js";
import { resolveExecutablePath } from "../infra/executable-path.js";
import {
  GIT_RELEASE_LAUNCHER,
  gitReleaseSlot,
  resolveGitReleasePrefix,
} from "../infra/git-release-paths.js";
import { resolveCliArgvInvocation } from "./argv-invocation.js";
import { rewriteUpdateFlagArgv } from "./argv.js";
import { resolveCliContainerTarget } from "./container-target.js";
import { normalizeProfileName } from "./profile-name.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

async function readBuildId(root: string) {
  const info = await readFile(path.join(root, "dist", "build-info.json"), "utf8").catch(() => "");
  return normalizeOptionalString(safeParseJsonRecord(info)?.buildId);
}

export async function resolveProfileLauncher(root: string, marker: string | null) {
  const parsed = parseCliProfileArgs(process.argv);
  if (!parsed.ok) {
    return null;
  }
  const profile = normalizeProfileName(parsed.profile ?? process.env.OPENCLAW_PROFILE);
  if (!profile || resolveCliContainerTarget(process.argv)) {
    return null;
  }
  const argv = rewriteUpdateFlagArgv(parsed.argv);
  const [command, action] = resolveCliArgvInvocation(argv).commandPath;
  if (
    command === "update" ||
    ((command === "gateway" || command === "daemon") &&
      ["run", "status", "install", "start", "restart"].includes(action ?? "run"))
  ) {
    return null;
  }
  const env = { ...process.env };
  applyCliProfileEnv({ env, profile });
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const slot = gitReleaseSlot(prefix);
  const entry = path.join(slot, "dist", "entry.js");
  if (marker === launcher || !statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    return null;
  }
  await access(entry, constants.R_OK);
  const cli = resolveExecutablePath("openclaw");
  if (!cli || normalizePathForComparison(cli) !== path.join(root, "openclaw.mjs")) {
    return null;
  }
  if (!marker) {
    const [installed, selected] = await Promise.all([readBuildId(root), readBuildId(slot)]);
    if (installed && installed === selected) {
      return null;
    }
  }
  const { usesProfileLauncher } = await import("../update/attach-launcher.js");
  if (!(await usesProfileLauncher(launcher, env))) {
    return null;
  }
  const { isManagedReleaseLauncher } = await import("../update/launcher.js");
  return (await isManagedReleaseLauncher(launcher, env)) ? launcher : null;
}
