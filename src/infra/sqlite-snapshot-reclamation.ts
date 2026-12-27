import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { resolvePrivateSqliteSnapshotStagingRoot } from "./sqlite-private-directory.js";
import { retireSqliteSnapshotPayload } from "./sqlite-readonly-location-cleanup.js";
import type { SqliteSnapshotReclamation } from "./sqlite-readonly-worker-protocol.js";
import {
  beginSqliteSnapshotRetirement,
  SQLITE_SNAPSHOT_LEGACY_AGE_MS,
  SQLITE_SNAPSHOT_PREFIX,
} from "./sqlite-snapshot-retirement.js";

const GRACE_MS = 15 * 60_000;
const NAMESPACE = /^sqlite-[a-f0-9]{24}$/u;

export async function reclaimSqliteSnapshotInstallationInProcess(): Promise<SqliteSnapshotReclamation> {
  const root = resolvePrivateSqliteSnapshotStagingRoot();
  const result = { removed: 0, bytes: 0, skipped: 0 };
  if (!NAMESPACE.test(path.basename(root))) {
    return result;
  }
  const sweep = async (directory: string) => {
    const swept = await reclaimSnapshotDirectory(directory, root);
    result.removed += swept.removed;
    result.bytes += swept.bytes;
    result.skipped += swept.skipped;
  };
  await sweep(root);
  const parent = path.dirname(root);
  try {
    const siblings: string[] = [];
    for await (const entry of await fs.promises.opendir(parent)) {
      if (entry.isDirectory() && NAMESPACE.test(entry.name) && entry.name !== path.basename(root)) {
        siblings.push(path.join(parent, entry.name));
      }
    }
    for (const directory of [...siblings, parent]) {
      await sweep(directory).catch(() => {
        result.skipped++;
      });
    }
  } catch {
    result.skipped++;
  }
  return result;
}

async function reclaimSnapshotDirectory(
  root: string,
  own: string,
): Promise<SqliteSnapshotReclamation> {
  const stat = fs.lstatSync(root);
  const stranded =
    root === path.dirname(own) ||
    (path.dirname(root) === path.dirname(own) && NAMESPACE.test(path.basename(root)));
  if (
    !stat.isDirectory() ||
    (process.getuid && stat.uid !== process.getuid()) ||
    !NAMESPACE.test(path.basename(own)) ||
    (root !== own && !stranded)
  ) {
    throw new Error("SQLite snapshot reclamation requires an install-scoped private root");
  }
  const result = { removed: 0, bytes: 0, skipped: 0 };
  const cutoff =
    Date.now() -
    (root === own
      ? resolveTimeoutMs("infra.sqlite-snapshot-reclamation", GRACE_MS)
      : SQLITE_SNAPSHOT_LEGACY_AGE_MS);
  const entries = await fs.promises.opendir(root);
  for await (const entry of entries) {
    await setImmediate();
    if (!entry.isDirectory() || !entry.name.startsWith(SQLITE_SNAPSHOT_PREFIX)) {
      continue;
    }
    const directory = path.join(root, entry.name);
    try {
      const retirement = beginSqliteSnapshotRetirement(directory, { cutoff, allowLegacy: false });
      try {
        for (const _ of retireSqliteSnapshotPayload(retirement)) {
          await setImmediate();
        }
        fs.rmSync(directory, { recursive: true });
        result.removed++;
        result.bytes += retirement.bytes;
      } finally {
        retirement.release();
      }
    } catch {
      result.skipped++;
    }
  }
  return result;
}
