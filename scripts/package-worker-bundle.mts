import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { constants, createGunzip, createZstdCompress } from "node:zlib";
import { createWorkerBundleProducer } from "../src/gateway/worker-environments/bundle.js";
import { WORKER_BUNDLE_ZSTD_WINDOW_LOG } from "../src/shared/worker-bundle-limits.js";
import {
  PACKAGED_WORKER_BUNDLE_DIRECTORY,
  restorePackagedWorkerBundle,
} from "./package-worker-bundle-lifecycle.mjs";

export async function preparePackagedWorkerBundle(
  cwd = process.cwd(),
  compression: "gzip" | "zstd" = "gzip",
): Promise<string> {
  const packageRoot = path.resolve(cwd);
  const archiveDirectory = path.join(packageRoot, PACKAGED_WORKER_BUNDLE_DIRECTORY);
  await restorePackagedWorkerBundle(packageRoot);
  await fs.mkdir(archiveDirectory, { recursive: true });
  try {
    const artifact = await createWorkerBundleProducer({
      packageRoot,
      cacheDir: archiveDirectory,
    }).prepare();
    const cachePath = path.join(archiveDirectory, `${artifact.bundleHash}.tgz`);
    if (path.resolve(artifact.tarballPath) !== cachePath) {
      throw new Error("Packaged worker bundle was written outside its owned artifact directory");
    }
    if (compression === "zstd") {
      const destination = path.join(archiveDirectory, `${artifact.bundleHash}.tar.zst`);
      await pipeline(
        createReadStream(cachePath),
        createGunzip(),
        createZstdCompress({
          params: {
            [constants.ZSTD_c_compressionLevel]: 21,
            [constants.ZSTD_c_windowLog]: WORKER_BUNDLE_ZSTD_WINDOW_LOG,
            [constants.ZSTD_c_checksumFlag]: 1,
          },
        }),
        createWriteStream(destination, { flags: "wx" }),
      );
      await fs.unlink(cachePath);
      return destination;
    }
    const packagedPath = path.join(archiveDirectory, `${artifact.bundleHash}.tar.gz`);
    await fs.rename(cachePath, packagedPath);
    return packagedPath;
  } catch (error) {
    await restorePackagedWorkerBundle(packageRoot);
    throw error;
  }
}
