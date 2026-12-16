import fs from "node:fs/promises";
import path from "node:path";
import { ignoreMissingPath } from "./errno.js";
import {
  GIT_RELEASE_LAUNCHER,
  resolveGitReleasePrefix,
  servingGitReleaseSlot,
} from "./git-release-paths.js";
import { readPackageReleaseSlotSync } from "./package-release-slot-path.js";
import { realpathOrResolve } from "./path-existence.js";
import type { CommandRunner } from "./update-global-command-runner.js";
import { probeNpmGlobalPrefix } from "./update-npm-prefix.js";

export function readPackageForwardingLauncher(root: string) {
  return fs
    .readFile(path.join(root, ".openclaw-launcher"), "utf8")
    .then((marker) => fs.realpath(path.resolve(marker.trim())))
    .catch(ignoreMissingPath);
}

/** The selected package serves the version; the original global package still records its owner. */
export async function resolveServingNpmFrontend(
  root: string,
  timeoutMs: number,
  runCommand: CommandRunner,
) {
  const slot = readPackageReleaseSlotSync(servingGitReleaseSlot(resolveGitReleasePrefix()));
  if (!slot || slot.releaseRoot !== (await realpathOrResolve(root))) {
    return undefined;
  }
  const layout = await probeNpmGlobalPrefix(runCommand, timeoutMs);
  if (!layout) {
    return undefined;
  }
  const frontend = path.join(layout.globalRoot, "openclaw");
  return (await readPackageForwardingLauncher(frontend)) ===
    path.join(slot.prefix, GIT_RELEASE_LAUNCHER)
    ? frontend
    : undefined;
}
