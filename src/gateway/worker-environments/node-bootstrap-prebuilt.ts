import fs from "node:fs/promises";
import path from "node:path";
import { root as openFsRoot } from "../../infra/fs-safe.js";
import {
  DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
  readWorkerBundleArchiveManifest,
} from "../../shared/worker-bundle-archive.js";
import { MAX_WORKER_BUNDLE_ARCHIVE_BYTES } from "../../shared/worker-bundle-limits.js";

export const NODE_BOOTSTRAP_PREBUILT_ARCHIVE = "node-runtime.tgz";

export async function copyNodeBootstrapPrebuiltArchive(packageRoot: string, temporaryRoot: string) {
  if (process.platform === "win32") {
    return undefined;
  }
  const tarballPath = path.join(temporaryRoot, NODE_BOOTSTRAP_PREBUILT_ARCHIVE);
  const source = await openFsRoot(packageRoot, {
    symlinks: "reject",
    hardlinks: "allow",
  });
  const destination = await openFsRoot(temporaryRoot);
  try {
    await destination.copyIn(
      NODE_BOOTSTRAP_PREBUILT_ARCHIVE,
      { root: source, relativePath: NODE_BOOTSTRAP_PREBUILT_ARCHIVE },
      { maxBytes: MAX_WORKER_BUNDLE_ARCHIVE_BYTES, overwrite: false, durable: false, mode: 0o600 },
    );
    return await readWorkerBundleArchiveManifest(tarballPath, DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS);
  } catch {
    await fs.rm(tarballPath, { force: true });
    return undefined;
  }
}
