/**
 * Build canonical archives from each already-built adjacent main checkout, then compare them.
 * Run `node --import ./scripts/tsx.mjs scripts/build-all.mts sourcePerformance` in each checkout,
 * followed by this script's build command. Keep each output outside the source installation.
 *
 * node --import ./scripts/tsx.mjs scripts/perf/runtime-artifact-overlap.mjs build --output /absolute/older
 * node --import ./scripts/tsx.mjs scripts/perf/runtime-artifact-overlap.mjs build --output /absolute/newer
 * node --import ./scripts/tsx.mjs scripts/perf/runtime-artifact-overlap.mjs compare \
 *   --older /absolute/older --newer /absolute/newer --output /absolute/new-comparison --compression
 * --worker-only limits either command to sealed worker archives; build --package-root selects
 * a prepared installation without rebuilding unrelated runtime entries.
 *
 * Counts every file by SHA-256, independently of chunk names. --compression additionally measures
 * gzip-9 and Node's zstd-3/zstd-15 against the same tar bytes; it never changes the product format.
 */
import assert from "node:assert/strict";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { buffer } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";
import { parseArgs } from "node:util";
import { constants, createGzip, createGunzip, createZstdCompress, gunzipSync } from "node:zlib";
import { prepareArtifactDelta } from "../../src/gateway/worker-environments/artifact-transfer-delta.ts";
import { prepareWorkerBundle } from "../../src/gateway/worker-environments/bundle.ts";
import { prepareNodeBootstrapArtifact } from "../../src/gateway/worker-environments/node-bootstrap-artifact-build.ts";
import {
  readWorkerBundleArchiveManifest,
  DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
} from "../../src/shared/worker-bundle-archive.ts";
const {
  values,
  positionals: [mode],
} = parseArgs({
  allowPositionals: true,
  options: {
    output: { type: "string" },
    older: { type: "string" },
    newer: { type: "string" },
    compression: { type: "boolean", default: false },
    "worker-only": { type: "boolean", default: false },
    "package-root": { type: "string" },
  },
});
assert(values.output, "--output must name a new directory");
assert(mode === "build" || mode === "compare", "Use build or compare");
const output = path.resolve(values.output);
await fs.mkdir(output);
const read = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
const kinds = values["worker-only"] ? ["worker"] : ["npm", "bundle", "worker"];
if (mode === "build") {
  const packageRoot = await fs.realpath(values["package-root"] ?? process.cwd());
  const build = await read(path.join(packageRoot, "dist/build-info.json"));
  for (const kind of kinds) {
    const temporaryRoot = path.join(output, kind);
    await fs.mkdir(temporaryRoot);
    const start = performance.now();
    const artifact =
      kind === "worker"
        ? await prepareWorkerBundle({
            packageRoot,
            cacheDir: temporaryRoot,
            openclawVersion: build.version,
            protocolFeatures: [],
          })
        : await prepareNodeBootstrapArtifact(
            { packageRoot, runningBuildId: build.buildId, plugins: [], install: kind },
            temporaryRoot,
            false,
          );
    const manifest = await readWorkerBundleArchiveManifest(
      artifact.tarballPath,
      DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
    );
    const result = {
      ...artifact,
      kind,
      sourceCommit: build.commit,
      preparationMs: performance.now() - start,
      files: manifest.length,
      expandedBytes: manifest.reduce((sum, entry) => sum + entry.size, 0),
      manifest,
    };
    await fs.writeFile(path.join(output, kind + ".json"), JSON.stringify(result, null, 2));
    console.log(JSON.stringify({ ...result, manifest: undefined }));
  }
} else {
  assert(values.older && values.newer, "--older and --newer must name build outputs");
  const results = [];
  for (const kind of kinds) {
    const before = await read(path.join(values.older, kind + ".json"));
    const after = await read(path.join(values.newer, kind + ".json"));
    for (const artifact of [before, after]) {
      assert.deepEqual(
        await readWorkerBundleArchiveManifest(
          artifact.tarballPath,
          DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
        ),
        artifact.manifest,
      );
    }
    const previousDigests = new Set(before.manifest.map((entry) => entry.sha256));
    const missing = after.manifest.filter((entry) => !previousDigests.has(entry.sha256));
    const source = {
      handle: await fs.open(after.tarballPath, "r"),
      bytes: after.tarballBytes,
      sha256: after.tarballSha256,
    };
    const representations = [];
    let manifestBytes, deltaBytes;
    try {
      const manifest = await prepareArtifactDelta(source, undefined, new AbortController().signal);
      representations.push(manifest);
      manifestBytes = manifest.bytes;
      const entries = JSON.parse(
        gunzipSync(
          await buffer(manifest.handle.createReadStream({ start: 0, autoClose: false })),
        ).toString("utf8"),
      );
      const selection = Buffer.alloc(Math.ceil(entries.length / 8));
      entries.forEach((entry, index) => {
        if (!previousDigests.has(entry.sha256)) {
          selection[index >> 3] |= 1 << (index & 7);
        }
      });
      if (missing.length) {
        await source.handle.close();
        source.handle = await fs.open(after.tarballPath, "r");
        const delta = await prepareArtifactDelta(source, selection, new AbortController().signal);
        representations.push(delta);
        deltaBytes = delta.bytes;
      } else {
        deltaBytes = 0;
      }
    } finally {
      await source.handle.close();
      for (const representation of representations) {
        await representation.handle.close();
        await representation.dispose();
      }
    }
    const compression = [];
    if (values.compression) {
      for (const codec of ["gzip9", "zstd3", "zstd15"]) {
        const file = path.join(output, kind + "-" + codec);
        const compressor =
          codec === "gzip9"
            ? createGzip({ level: 9 })
            : createZstdCompress({
                params: { [constants.ZSTD_c_compressionLevel]: codec === "zstd3" ? 3 : 15 },
              });
        const start = performance.now();
        try {
          await pipeline(
            createReadStream(after.tarballPath),
            createGunzip(),
            compressor,
            createWriteStream(file, { flags: "wx" }),
          );
          compression.push({
            codec,
            bytes: (await fs.stat(file)).size,
            compressionMs: performance.now() - start,
          });
        } finally {
          await fs.rm(file, { force: true });
        }
      }
    }
    const result = {
      kind,
      beforeBytes: before.tarballBytes,
      afterBytes: after.tarballBytes,
      files: after.files,
      unchangedFiles: after.files - missing.length,
      unchangedExpandedBytes:
        after.expandedBytes - missing.reduce((sum, entry) => sum + entry.size, 0),
      expandedBytes: after.expandedBytes,
      missingFiles: missing.map(({ path: filePath, size }) => ({ path: filePath, size })),
      manifestBytes,
      deltaBytes,
      compression,
      workerHashBefore: before.bundleHash,
      workerHashAfter: after.bundleHash,
    };
    results.push(result);
    await fs.writeFile(path.join(output, "comparison.json"), JSON.stringify(results, null, 2));
    console.log(JSON.stringify(result));
  }
}
