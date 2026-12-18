import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { getFileLockProcessStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";
import { ignoreMissingPath } from "./errno.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import {
  PACKAGE_RELEASES_DIR,
  packageReleasePrefixOfRoot,
  readPackageReleaseSlotSync,
} from "./package-release-slot-path.js";

export function packageReleaseLeaseDir(releasesDir: string, id: string): string {
  return path.join(releasesDir, ".leases", id);
}

export function readPackageReleaseLeases(
  prefix: string,
  id: string,
): { live: number; stale: string[] } {
  const dir = packageReleaseLeaseDir(path.join(prefix, PACKAGE_RELEASES_DIR), id);
  let names: string[];
  try {
    names = fsSync.readdirSync(dir);
  } catch (error) {
    ignoreMissingPath(error);
    return { live: 0, stale: [] };
  }
  let live = 0;
  const stale: string[] = [];
  for (const name of names) {
    const match = /^(\d+)-(\d+|unknown)-[0-9a-f]+$/u.exec(name);
    const pid = match ? Number(match[1]) : Number.NaN;
    const startedAt = match?.[2] === "unknown" ? null : Number(match?.[2]);
    if (!match || !isPidDefinitelyDead(pid)) {
      const current = match ? getFileLockProcessStartTime(pid) : null;
      if (!match || startedAt === null || current === null || current === startedAt) {
        live += 1;
        continue;
      }
    }
    stale.push(path.join(dir, name));
  }
  return { live, stale };
}

const NO_LEASE = () => {};

function retainedReleasePrefix(runningRoot: string): string | null {
  const root = fsSync.realpathSync.native(runningRoot);
  const releasePrefix = packageReleasePrefixOfRoot(root);
  if (!releasePrefix || path.basename(releasePrefix).startsWith(".")) {
    return null;
  }
  const releasesDir = path.dirname(releasePrefix);
  const prefix = path.dirname(releasesDir);
  const slot = readPackageReleaseSlotSync(path.join(prefix, path.relative(releasePrefix, root)));
  return slot &&
    path.join(slot.prefix, PACKAGE_RELEASES_DIR) === releasesDir &&
    path.join(releasePrefix, path.relative(slot.prefix, slot.slot)) === root &&
    fsSync.statSync(releasePrefix).uid === fsSync.statSync(slot.prefix).uid
    ? releasePrefix
    : null;
}

function acquirePackageReleaseLease(runningRoot: string): () => void {
  const releasePrefix = retainedReleasePrefix(runningRoot);
  if (!releasePrefix) {
    return NO_LEASE;
  }
  const releasesDir = path.dirname(releasePrefix);
  const dir = packageReleaseLeaseDir(releasesDir, path.basename(releasePrefix));
  const lease = path.join(
    dir,
    `${process.pid}-${getFileLockProcessStartTime(process.pid) ?? "unknown"}-${randomBytes(4).toString("hex")}`,
  );
  fsSync.mkdirSync(dir, { recursive: true });
  fsSync.writeFileSync(lease, "");
  return () => fsSync.rmSync(lease, { force: true });
}

export function holdPackageReleaseLeaseForModule(moduleUrl: string): void {
  try {
    const root = resolveOpenClawPackageRootSync({ moduleUrl });
    if (root) {
      holdPackageReleaseLease(root);
    }
  } catch {}
}

export function holdPackageReleaseLease(runningRoot: string): void {
  try {
    const release = acquirePackageReleaseLease(runningRoot);
    if (release === NO_LEASE) {
      return;
    }
    process.once("exit", () => {
      try {
        release();
      } catch {}
    });
  } catch {}
}
