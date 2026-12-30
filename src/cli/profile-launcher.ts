import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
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
import { normalizeProfileName } from "./profile-name.js";
import { applyCliProfileEnv, parseCliProfileArgs } from "./profile.js";

async function readBuildId(root: string) {
  const info = await readFile(path.join(root, "dist", "build-info.json"), "utf8").catch(() => "");
  return normalizeOptionalString(safeParseJsonRecord(info)?.buildId);
}

export function isShellPackage(root: string): boolean {
  if (process.platform === "win32") {
    return true;
  }
  const cli = resolveExecutablePath("openclaw");
  return Boolean(cli) && normalizePathForComparison(cli!) === path.join(root, "openclaw.mjs");
}

async function isOlderPackage(root: string, slot: string) {
  const [{ readPackageVersion }, { compareSemverStrings }] = await Promise.all([
    import("../infra/package-json.js"),
    import("../infra/npm-registry-spec.js"),
  ]);
  const [installed, selected] = await Promise.all([
    readPackageVersion(root),
    readPackageVersion(slot),
  ]);
  return compareSemverStrings(installed, selected) === -1;
}

export async function resolveProfileLauncher(root: string, marker: string | null) {
  const parsed = parseCliProfileArgs(process.argv);
  if (!parsed.ok) {
    return null;
  }
  const profile = normalizeProfileName(parsed.profile);
  if (!profile) {
    return null;
  }
  const argv = rewriteUpdateFlagArgv(parsed.argv);
  const [command, action] = resolveCliArgvInvocation(argv).commandPath;
  const usesInstalledPackage =
    command === "update" ||
    ((command === "gateway" || command === "daemon") &&
      ["run", "status", "install", "start", "restart"].includes(action ?? "run"));
  const env = { ...process.env };
  applyCliProfileEnv({ env, profile });
  const prefix = resolveGitReleasePrefix(env);
  const launcher = path.join(prefix, GIT_RELEASE_LAUNCHER);
  const slot = gitReleaseSlot(prefix);
  const entry = path.join(slot, "dist", "entry.js");
  if (marker === launcher || !statSync(entry, { throwIfNoEntry: false })?.isFile()) {
    return null;
  }
  if ((usesInstalledPackage || !isShellPackage(root)) && !(await isOlderPackage(root, slot))) {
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
