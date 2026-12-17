import { randomBytes } from "node:crypto";
import fsSync from "node:fs";
import path from "node:path";
import { getFileLockProcessStartTime, isPidDefinitelyDead } from "../shared/pid-alive.js";
import { ignoreMissingPath } from "./errno.js";
import { resolveOpenClawPackageRootSync } from "./openclaw-root.js";
import {
  PACKAGE_RELEASES_DIR,
  packageReleasePrefixOfRoot,
  resolvePackageReleaseSlotForRootSync,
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

function acquirePackageReleaseLease(runningRoot: string): () => void {
  const releasePrefix = packageReleasePrefixOfRoot(fsSync.realpathSync.native(runningRoot));
  if (!releasePrefix || !resolvePackageReleaseSlotForRootSync(runningRoot)) {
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

// Every process that loads code from a release holds its lease until exit; a dead holder's lease is stale.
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
