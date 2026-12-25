import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { constants, zstdCompressSync } from "node:zlib";
import { walkDirectory } from "@openclaw/fs-safe/walk";
import { sortUniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { listDirectoryTreeStrict } from "../../src/infra/directory-walk.ts";
import { hasErrnoCode } from "../../src/infra/errno.ts";
import { writeJson } from "../../src/infra/json-files.ts";
import {
  collectPackageDistContentInventory,
  PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH,
  collectPackageDistInventory,
} from "../../src/infra/package-dist-inventory.ts";
import { BUNDLED_DEVELOPMENT_FILE_PATTERN } from "./bundled-development-files.mjs";
import { listBundleDependencies } from "./package-bundle-dependencies.mts";
import {
  BUNDLED_REPAIR_HEADER_BYTES,
  BUNDLED_REPAIR_MAX_BYTES,
  LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH,
  PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH,
  PACKAGE_DIST_INVENTORY_RELATIVE_PATH,
} from "./package-dist-inventory-contract.mts";
import { PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH } from "./package-lifecycle-marker.mjs";

export { PACKAGE_DIST_INVENTORY_RELATIVE_PATH } from "./package-dist-inventory-contract.mts";

const INSTALL_STAGE_DEBRIS_DIR_PATTERN = /^\.openclaw-install-stage(?:-[^/]+)?$/iu;

function normalizeRelativePath(value: string): string {
  return value.replace(/\\/g, "/");
}

function isInstallStageDirName(value: string): boolean {
  return INSTALL_STAGE_DEBRIS_DIR_PATTERN.test(value);
}

export function isLegacyPluginDependencyInstallStagePath(relativePath: string): boolean {
  const parts = normalizeRelativePath(relativePath).split("/");
  return (
    parts.length >= 4 &&
    parts[0]?.toLowerCase() === "dist" &&
    parts[1]?.toLowerCase() === "extensions" &&
    Boolean(parts[2]) &&
    isInstallStageDirName(parts[3] ?? "")
  );
}

async function collectLegacyPluginDependencyStagingDebrisPaths(
  packageRoot: string,
): Promise<string[]> {
  const { entries, failedDirs } = await walkDirectory(packageRoot, {
    maxDepth: 4,
    symlinks: "include",
    descend: ({ depth, name }) =>
      depth === 1
        ? name.toLowerCase() === "dist"
        : depth === 2
          ? name.toLowerCase() === "extensions"
          : depth === 3,
    include: ({ depth, name }) => depth === 4 && isInstallStageDirName(name),
  });
  const failure = failedDirs.find(({ error }) => !hasErrnoCode(error, "ENOENT"));
  if (failure) {
    throw failure.error;
  }
  return entries
    .map((entry) => normalizeRelativePath(entry.relativePath))
    .toSorted((left, right) => left.localeCompare(right));
}

async function assertNoLegacyPluginDependencyStagingDebris(packageRoot: string): Promise<void> {
  const debris = await collectLegacyPluginDependencyStagingDebrisPaths(packageRoot);
  if (debris.length === 0) {
    return;
  }
  throw new Error(
    `unexpected legacy plugin dependency staging debris in package dist: ${debris.join(", ")}`,
  );
}

async function writePackageDistInventoryFile(
  packageRoot: string,
  entries: string[],
): Promise<string[]> {
  const files = entries.filter((entry) => entry !== PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH);
  const content = await collectPackageDistContentInventory(packageRoot, files);
  await writeJson(path.join(packageRoot, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH), content, {
    mode: 0o644,
    trailingNewline: true,
  });
  const inventory = sortUniqueStrings([...files, PACKAGE_DIST_CONTENT_INVENTORY_RELATIVE_PATH]);
  const inventoryPath = path.join(packageRoot, PACKAGE_DIST_INVENTORY_RELATIVE_PATH);
  await writeJson(inventoryPath, inventory, { mode: 0o644, trailingNewline: true });
  return inventory;
}

async function writeBundledContentInventory(packageRoot: string): Promise<void> {
  const inventoryPath = path.join(packageRoot, PACKAGE_BUNDLED_CONTENT_INVENTORY_RELATIVE_PATH);
  let manifest: unknown;
  try {
    manifest = JSON.parse(await fs.readFile(path.join(packageRoot, "package.json"), "utf8"));
  } catch (error) {
    if (!hasErrnoCode(error, "ENOENT")) {
      throw error;
    }
  }
  const files: { path: string; sha256: string; bytes: Buffer; mode: number }[] = [];
  const repairPath = path.join(packageRoot, PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH);
  for (const name of listBundleDependencies(manifest)) {
    const relativeRoot = `node_modules/${name}`;
    let packageDir: string;
    try {
      packageDir = await fs.realpath(path.join(packageRoot, relativeRoot));
    } catch (error) {
      if (hasErrnoCode(error, "ENOENT")) {
        continue;
      }
      throw error;
    }
    const entries = await listDirectoryTreeStrict(packageDir, {
      skipDirectory: (entry) => entry.dirent.name === "node_modules",
    });
    for (const { relativePath, dirent } of entries) {
      if (dirent.isFile() && !BUNDLED_DEVELOPMENT_FILE_PATTERN.test(relativePath)) {
        const source = path.join(packageDir, relativePath);
        const [bytes, stat] = await Promise.all([fs.readFile(source), fs.stat(source)]);
        files.push({
          path: `${relativeRoot}/${normalizeRelativePath(relativePath)}`,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          bytes,
          mode: stat.mode & 0o777,
        });
      }
    }
  }
  await fs.rm(path.join(packageRoot, LEGACY_PACKAGE_BUNDLED_CONTENT_REPAIR_RELATIVE_PATH), {
    force: true,
  });
  if (files.length === 0) {
    await fs.rm(inventoryPath, { force: true });
    await fs.rm(repairPath, { force: true });
    return;
  }
  await fs.mkdir(path.dirname(inventoryPath), { recursive: true });
  const orderedFiles = files.toSorted((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  await writeJson(
    inventoryPath,
    orderedFiles.map(({ path: filePath, sha256 }) => ({ path: filePath, sha256 })),
    {
      mode: 0o644,
      trailingNewline: true,
    },
  );
  const repair = Buffer.concat(
    orderedFiles.flatMap(({ bytes, mode }) => {
      const header = Buffer.alloc(BUNDLED_REPAIR_HEADER_BYTES);
      header.writeUInt32LE(bytes.length);
      header.writeUInt16LE(mode, 4);
      return [header, bytes];
    }),
  );
  if (repair.length > BUNDLED_REPAIR_MAX_BYTES) {
    throw new Error("Bundled repair payload exceeds the updater's decompression limit");
  }
  await fs.writeFile(
    repairPath,
    zstdCompressSync(repair, {
      params: {
        [constants.ZSTD_c_compressionLevel]: 19,
        [constants.ZSTD_c_windowLog]: 25,
        [constants.ZSTD_c_checksumFlag]: 1,
      },
    }),
  );
}

export async function writePackageDistInventory(packageRoot: string): Promise<string[]> {
  await assertNoLegacyPluginDependencyStagingDebris(packageRoot);
  await writeBundledContentInventory(packageRoot);
  return writePackageDistInventoryFile(packageRoot, await collectPackageDistInventory(packageRoot));
}

async function writePackageLifecyclePendingMarker(packageRoot: string): Promise<void> {
  const markerPath = path.join(packageRoot, PACKAGE_LIFECYCLE_PENDING_RELATIVE_PATH);
  await fs.mkdir(path.dirname(markerPath), { recursive: true });
  await fs.writeFile(markerPath, "pending\n", "utf8");
}

export async function writePackageDistInventoryForPublish(packageRoot: string): Promise<string[]> {
  const inventory = await writePackageDistInventory(packageRoot);
  await writePackageLifecyclePendingMarker(packageRoot);
  return inventory;
}
