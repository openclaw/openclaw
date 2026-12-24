import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { constants, createZstdCompress } from "node:zlib";
import * as tar from "tar/raw";
import { createWorkerBundleProducer } from "../src/gateway/worker-environments/bundle.js";
import {
  DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
  readWorkerBundleArchiveManifest,
  type WorkerBundlePackageFile,
} from "../src/shared/worker-bundle-archive.js";
import { WORKER_BUNDLE_PACKAGE_FILES_SUFFIX } from "../src/shared/worker-bundle-hash.js";
import { WORKER_BUNDLE_ZSTD_WINDOW_LOG } from "../src/shared/worker-bundle-limits.js";
import {
  PACKAGED_WORKER_BUNDLE_DIRECTORY,
  restorePackagedWorkerBundle,
} from "./package-worker-bundle-lifecycle.mjs";

// Worker files that the npm package already ships byte-identical. The Zstandard archive leaves
// them out; the Gateway and the npm worker bootstrap copy them back from the installed package.
const PACKAGE_WORKER_FILES: Record<string, string> = {
  "worker-chunk-quickjs.wasm": "dist/extensions/code-mode-quickjs/assets/quickjs.wasm",
  "worker-chunk-tree-sitter-bash.wasm": "dist/tree-sitter-bash.wasm",
};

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
      const packageFiles: WorkerBundlePackageFile[] = [];
      for (const entry of await readWorkerBundleArchiveManifest(
        cachePath,
        DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
      )) {
        const source = PACKAGE_WORKER_FILES[entry.path];
        if (!source) {
          continue;
        }
        const sha256 = createHash("sha256")
          .update(await fs.readFile(path.join(packageRoot, source)))
          .digest("hex");
        if (sha256 !== entry.sha256) {
          throw new Error(
            `Worker file ${entry.path} differs from package file ${source}; update PACKAGE_WORKER_FILES`,
          );
        }
        packageFiles.push({ path: entry.path, source, size: entry.size, sha256 });
      }
      const omitted = new Set(packageFiles.map((file) => file.path));
      await pipeline(
        tar.create(
          {
            noDirRecurse: true,
            noMtime: true,
            portable: true,
            strict: true,
            filter: (entryPath) => !omitted.has(entryPath),
          },
          [tar.entries(createReadStream(cachePath), { strict: true })],
        ),
        createZstdCompress({
          params: {
            [constants.ZSTD_c_compressionLevel]: 21,
            [constants.ZSTD_c_windowLog]: WORKER_BUNDLE_ZSTD_WINDOW_LOG,
            [constants.ZSTD_c_checksumFlag]: 1,
          },
        }),
        createWriteStream(destination, { flags: "wx" }),
      );
      if (packageFiles.length) {
        await fs.writeFile(
          path.join(
            archiveDirectory,
            `${artifact.bundleHash}${WORKER_BUNDLE_PACKAGE_FILES_SUFFIX}`,
          ),
          `${JSON.stringify(packageFiles)}\n`,
          { flag: "wx" },
        );
      }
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
