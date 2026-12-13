// Runs before check-release loads anything from node_modules: imports stay on node: built-ins.
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import {
  PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
} from "../../scripts/lib/package-dist-inventory-contract.mts";
import { isMissingPathError } from "../infra/errno.js";

type BundledFile = { path: string; sha256: string };

/**
 * Shipped updaters through 2026.12.2 discard the archive and run npm install in the
 * extracted project. Restore any replaced bundled files from the release itself, without
 * assuming its version was fetched from the public registry (or published there at all).
 */
export async function restoreBundledFiles(root: string): Promise<number> {
  let inventory: BundledFile[];
  try {
    inventory = JSON.parse(
      await fs.readFile(path.join(root, PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH), "utf8"),
    );
  } catch (error) {
    // Source builds have no packed inventory.
    if (isMissingPathError(error)) {
      return 0;
    }
    throw error;
  }
  const changed = (
    await Promise.all(
      inventory.map(async (file) => {
        try {
          const bytes = await fs.readFile(path.join(root, file.path));
          return createHash("sha256").update(bytes).digest("hex") === file.sha256 ? null : file;
        } catch {
          // Missing, or a directory where the file was: the restore reports the real cause.
          return file;
        }
      }),
    )
  ).filter((file) => file !== null);
  if (!changed.length) {
    return 0;
  }
  const repair: Record<string, { base64: string; mode: number }> = JSON.parse(
    gunzipSync(
      await fs.readFile(path.join(root, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH)),
    ).toString("utf8"),
  );
  // Check every replacement before touching the staged install.
  const replacements = changed.map((file) => {
    const entry = Object.hasOwn(repair, file.path) ? repair[file.path] : undefined;
    const bytes =
      typeof entry?.base64 === "string" ? Buffer.from(entry.base64, "base64") : undefined;
    if (
      !entry ||
      !bytes ||
      !Number.isInteger(entry.mode) ||
      entry.mode < 0 ||
      entry.mode > 0o777 ||
      createHash("sha256").update(bytes).digest("hex") !== file.sha256
    ) {
      throw new Error("the bundled repair payload does not match " + file.path);
    }
    return { target: path.join(root, file.path), bytes, mode: entry.mode };
  });
  const work = await fs.mkdtemp(path.join(root, ".bundled-restore-"));
  try {
    for (const [index, { target, bytes, mode }] of replacements.entries()) {
      const temp = path.join(work, String(index));
      await fs.writeFile(temp, bytes, { mode });
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.rename(temp, target);
    }
    return changed.length;
  } finally {
    await fs.rm(work, { recursive: true, force: true });
  }
}
