/** Loads bundled channel plugin runtime entries and setup metadata. */
import path from "node:path";
import { isVitestRuntimeEnv } from "../infra/env.js";
import {
  resolveBundledPluginGeneratedPath,
  type BundledPluginPathPair,
} from "./bundled-plugin-scan.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import type { OpenClawPackageManifest } from "./manifest.js";
import { pluginCacheExistsSync } from "./plugin-cache-files.js";
import { resolvePluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";

export { resolveBundledPluginGeneratedPath as resolveBundledChannelGeneratedPath };

/** Bundled channel plugin metadata used by generators and runtime path resolvers. */
export type BundledChannelPluginMetadata = {
  dirName: string;
  source: BundledPluginPathPair;
  setupSource?: BundledPluginPathPair;
  manifest: {
    id: string;
    channels?: readonly string[];
  };
  packageManifest?: OpenClawPackageManifest;
  rootDir: string;
};

function hasBundledRuntime(record: PluginManifestRecord): boolean {
  return record.origin === "bundled" && Boolean(record.source);
}

function toBundledChannelPluginMetadata(
  record: PluginManifestRecord,
): BundledChannelPluginMetadata {
  return {
    dirName: path.basename(record.rootDir),
    source: { source: record.source, built: record.source },
    ...(record.setupSource
      ? { setupSource: { source: record.setupSource, built: record.setupSource } }
      : {}),
    manifest: {
      id: record.id,
      channels: record.channels,
    },
    ...(record.packageManifest ? { packageManifest: record.packageManifest } : {}),
    rootDir: record.rootDir,
  };
}

type BundledChannelMetadataRoots = {
  rootDir?: string;
  scanDir?: string;
};

function readBundledPluginRecords(params?: BundledChannelMetadataRoots) {
  const rootDir = params?.rootDir;
  const overrideDir = params?.scanDir
    ? path.resolve(params.scanDir)
    : rootDir
      ? ["extensions", "dist-runtime/extensions", "dist/extensions"]
          .map((relative) => path.join(rootDir, relative))
          .find((candidate) => pluginCacheExistsSync(candidate))
      : undefined;
  if (overrideDir ? !pluginCacheExistsSync(overrideDir) : rootDir) {
    return [];
  }
  return resolvePluginMetadataSnapshot({
    env: overrideDir
      ? {
          ...process.env,
          OPENCLAW_BUNDLED_PLUGINS_DIR: overrideDir,
          ...(isVitestRuntimeEnv() ? { OPENCLAW_TEST_TRUST_BUNDLED_PLUGINS_DIR: "1" } : {}),
        }
      : undefined,
  }).plugins;
}

/** Lists bundled channel plugin metadata from default or caller-provided scan roots. */
export function listBundledChannelPluginMetadata(
  params?: BundledChannelMetadataRoots,
): readonly BundledChannelPluginMetadata[] {
  return readBundledPluginRecords(params)
    .filter(hasBundledRuntime)
    .map(toBundledChannelPluginMetadata);
}

/** Select the last matching channel manifest before projecting its runtime metadata. */
export function findBundledChannelPluginMetadata(
  id: string,
  params?: BundledChannelMetadataRoots,
): BundledChannelPluginMetadata | undefined {
  const match = readBundledPluginRecords(params).findLast(
    (record) =>
      record.channels.length > 0 &&
      (record.id === id || record.channels.includes(id)) &&
      hasBundledRuntime(record),
  );
  return match ? toBundledChannelPluginMetadata(match) : undefined;
}
