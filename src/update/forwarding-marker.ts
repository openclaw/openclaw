import fs from "node:fs/promises";
import path from "node:path";
import { isReleaseLauncherPathEligible } from "../../release-launcher-forward.mjs";
import { ignoreMissingPath } from "../infra/errno.js";
import { readRegularFile } from "../infra/fs-safe.js";
import { GIT_RELEASE_LAUNCHER, resolveGitReleasePrefix } from "../infra/git-release-paths.js";

// A marker contains one absolute path; bound malformed input without narrowing long paths.
const FORWARDING_MARKER_MAX_BYTES = 128 * 1024;

/** Only this installation's untracked forwarding marker is exempt from local edits. */
export async function filterOwnedForwardingMarker(
  changes: string[],
  root: string,
  launcher = path.join(resolveGitReleasePrefix(), GIT_RELEASE_LAUNCHER),
): Promise<string[]> {
  return changes.includes("?? .openclaw-launcher") &&
    (await matchesForwardingMarker(path.join(root, ".openclaw-launcher"), launcher))
    ? changes.filter((line) => line !== "?? .openclaw-launcher")
    : changes;
}

/** Qualification is shared by attachment and the untracked-marker dirty exemption. */
export async function matchesForwardingMarker(marker: string, launcher: string): Promise<boolean> {
  let cause: unknown;
  try {
    const existing = await readRegularFile({
      filePath: marker,
      maxBytes: FORWARDING_MARKER_MAX_BYTES,
    }).catch(ignoreMissingPath);
    if (!existing) {
      return false;
    }
    const current = existing.buffer.toString("utf8").trim();
    const canonical = path.isAbsolute(current) ? await fs.realpath(current) : undefined;
    if (
      canonical !== undefined &&
      canonical === (await fs.realpath(launcher)) &&
      isReleaseLauncherPathEligible(current, canonical)
    ) {
      return true;
    }
  } catch (error) {
    cause = error;
  }
  throw new Error(
    `The existing forwarding marker at ${marker} conflicts with this launcher and was preserved. Review that marker before retrying the update.`,
    { cause },
  );
}
