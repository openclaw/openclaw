#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { listDirectoryTreeStrictSync } from "../src/infra/directory-walk.ts";
import { resolveRepoRoot } from "./lib/repo-root.mjs";
const repoRoot: string = resolveRepoRoot(import.meta.url);
const outputDir = process.argv[2] ?? path.join(repoRoot, "dist/control-ui");
const assetsDir = path.join(outputDir, "assets");
const errors = [];
let checked = 0;

const gzipAssets: string[] = [];
const sidecarPaths = [
  ...listDirectoryTreeStrictSync(assetsDir)
    .filter(({ dirent }) => dirent.isFile())
    .map(({ relativePath }) => path.join(assetsDir, relativePath)),
  ...["sw.js.br", "sw.js.gz"]
    .map((file) => path.join(outputDir, file))
    .filter((file) => fs.existsSync(file)),
];
for (const sidecarPath of sidecarPaths) {
  const suffix = sidecarPath.endsWith(".br") ? ".br" : sidecarPath.endsWith(".gz") ? ".gz" : null;
  if (!suffix) {
    continue;
  }
  const sourcePath = sidecarPath.slice(0, -suffix.length);
  if (suffix === ".gz" && sourcePath !== path.join(outputDir, "sw.js")) {
    gzipAssets.push(path.relative(outputDir, sourcePath).split(path.sep).join("/"));
  }
  try {
    const encoded = fs.readFileSync(sidecarPath);
    const decoded = suffix === ".br" ? brotliDecompressSync(encoded) : gunzipSync(encoded);
    const source = fs.readFileSync(sourcePath);
    if (!decoded.equals(source)) {
      errors.push(
        `${path.basename(sidecarPath)}: decoded bytes differ from ${path.basename(sourcePath)}`,
      );
    }
  } catch (error) {
    errors.push(
      `${path.basename(sidecarPath)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  checked += 1;
}

if (
  fs.readFileSync(path.join(assetsDir, "gzip.list"), "utf8") !== gzipAssets.toSorted().join("\n")
) {
  errors.push("assets/gzip.list does not match finalized gzip sidecars");
}
if (checked === 0) {
  errors.push("no precompressed Control UI assets found");
}
if (errors.length > 0) {
  throw new Error(`Control UI precompressed asset verification failed:\n${errors.join("\n")}`);
}

process.stdout.write(`verified ${checked} finalized Control UI sidecars\n`);
