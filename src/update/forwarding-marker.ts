import fs from "node:fs/promises";
import path from "node:path";
import { isReleaseLauncherPathEligible } from "../../release-launcher-forward.mjs";
import { ignoreMissingPath } from "../infra/errno.js";
import { readRegularFile } from "../infra/fs-safe.js";

// A marker contains one absolute path; bound malformed input without narrowing long paths.
const FORWARDING_MARKER_MAX_BYTES = 128 * 1024;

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
