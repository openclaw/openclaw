import fs from "node:fs";
import path from "node:path";
import { root } from "@openclaw/fs-safe";
import { normalizeProfileName } from "../cli/profile-utils.js";
import { resolveStateDir } from "../config/state-dir.js";
import { sameFsObject } from "../infra/path-case.js";
import { resolveExistingPreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import type { HealthCheck, HealthFinding } from "./health-checks.js";

const CHECK_ID = "core/doctor/session-archive-read-cache";
// Include interrupted writes from the retired materializer, but no other names.
const CACHE_FILE =
  /^[a-f0-9]{32}-\d+-\d+\.jsonl(?:\.\d+\.[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\.tmp)?$/;

function isPathInsideDir(targetPath: string, parentDir: string): boolean {
  try {
    const parent = fs.statSync(fs.realpathSync(parentDir), { bigint: true });
    // Directory identity also handles case-insensitive filesystems that preserve spelling.
    for (let current = fs.realpathSync(targetPath); ; current = path.dirname(current)) {
      if (sameFsObject(fs.statSync(current, { bigint: true }), parent)) {
        return true;
      }
      if (path.dirname(current) === current) {
        return false;
      }
    }
  } catch {
    return false;
  }
}

function isScopedStateRun(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.OPENCLAW_STATE_DIR?.trim() || normalizeProfileName(env.OPENCLAW_PROFILE));
}

function inspectCache(env: NodeJS.ProcessEnv = process.env) {
  const tmp = resolveExistingPreferredOpenClawTmpDir();
  if (!tmp) {
    return undefined;
  }
  const directory = path.join(tmp, "session-archive-read-cache");
  const stateDir = isScopedStateRun(env) ? resolveStateDir(env) : undefined;
  // Scoped runs (OPENCLAW_STATE_DIR or named OPENCLAW_PROFILE) must not inspect or delete
  // files under the shared host temp root that may belong to another installation.
  if (stateDir && !isPathInsideDir(directory, stateDir)) {
    return undefined;
  }
  const stat = fs.lstatSync(directory, { throwIfNoEntry: false });
  if (!stat) {
    return { directory, stateDir, stat, bytes: 0, files: [], remaining: 0 };
  }
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.getuid && stat.uid !== process.getuid())
  ) {
    throw new Error(
      `Refusing archive read-cache cleanup at ${directory}: not an owned, non-symlink directory.`,
    );
  }
  const entries = fs.readdirSync(directory);
  let bytes = 0;
  const files: string[] = [];
  for (const name of entries) {
    const entry = fs.lstatSync(path.join(directory, name), { throwIfNoEntry: false });
    if (entry?.isFile()) {
      bytes += entry.size;
      if (CACHE_FILE.test(name)) {
        files.push(name);
      }
    }
  }
  return { directory, stateDir, stat, bytes, files, remaining: entries.length };
}

export const sessionArchiveCacheCheck: HealthCheck = {
  id: CHECK_ID,
  kind: "core",
  source: "doctor",
  description: "Plaintext read-cache files from older versions have been removed.",
  async detect(ctx) {
    try {
      const cache = inspectCache(ctx.env);
      return cache?.stat
        ? [
            {
              checkId: CHECK_ID,
              severity: "warning",
              path: cache.directory,
              message: `Legacy archive read-cache remains: ${cache.bytes} bytes in ${cache.remaining} entries at ${cache.directory}.`,
              fixHint:
                "Run `openclaw doctor --fix` to remove recognized cache files; unrelated entries are preserved.",
            } satisfies HealthFinding,
          ]
        : [];
    } catch (error) {
      return [{ checkId: CHECK_ID, severity: "warning", message: String(error) }];
    }
  },
  async repair(ctx) {
    const changes: string[] = [];
    const warnings: string[] = [];
    if (ctx.dryRun) {
      return { changes };
    }
    try {
      const cache = inspectCache(ctx.env);
      if (!cache?.stat) {
        return { changes };
      }
      const directory = await root(cache.directory, { mutationSymlinks: "reject" });
      const assertCurrent = (targetPath = directory.rootReal) => {
        const current = fs.lstatSync(targetPath);
        if (
          !current.isDirectory() ||
          current.isSymbolicLink() ||
          !sameFsObject(current, cache.stat) ||
          current.uid !== cache.stat.uid ||
          (cache.stateDir && !isPathInsideDir(targetPath, cache.stateDir))
        ) {
          throw new Error("Archive read-cache directory changed during cleanup.");
        }
      };
      assertCurrent();
      let removed = 0;
      for (const file of cache.files) {
        try {
          await directory.remove(file, {
            assertBeforeMutation: () => {
              assertCurrent();
              if (!fs.lstatSync(path.join(directory.rootReal, file)).isFile()) {
                throw new Error("Archive read-cache entry is no longer a regular file.");
              }
            },
          });
          removed++;
        } catch (error) {
          warnings.push(`Could not remove ${file}: ${String(error)}`);
        }
      }
      if (removed > 0) {
        changes.push(
          `Removed ${removed} legacy archive read-cache file(s) from ${cache.directory}.`,
        );
      }
      assertCurrent();
      if (fs.readdirSync(directory.rootReal).length === 0) {
        const parent = await root(path.dirname(directory.rootReal), { mutationSymlinks: "reject" });
        const name = path.basename(directory.rootReal);
        await parent.remove(name, {
          assertBeforeMutation: () => assertCurrent(path.join(parent.rootReal, name)),
        });
        changes.push(`Removed empty archive read-cache directory ${cache.directory}.`);
      }
    } catch (error) {
      warnings.push(String(error));
    }
    return { changes, warnings };
  },
};
