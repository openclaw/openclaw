/** Computes a bounded content identity for plugin-owned runtime artifacts. */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { sameFileIdentity } from "@openclaw/fs-safe/advanced";
import { getStandaloneRuntimeBuild, isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import { openRootFileSync } from "../infra/boundary-file-read.js";
import { formatErrorMessage } from "../infra/errors.js";
import { hashFileDescriptorSync } from "../infra/file-descriptor.js";
import { FsSafeError, walkDirectorySync } from "../infra/fs-safe.js";
import type { OpenClawPackageBuild } from "./manifest.js";
import { safeRealpathSync } from "./path-safety.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import {
  loadPluginRegistrySnapshot,
  type LoadPluginRegistryParams,
} from "./plugin-registry-snapshot.js";
import { resolvePluginRuntimeArtifact } from "./plugin-runtime-artifact-resolution.js";
import {
  prefersBuiltPluginArtifacts,
  resolvePluginRuntimeArtifactPreference,
} from "./plugin-runtime-artifact-selection.js";
import { isPluginSourceEntry } from "./plugin-source-file.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContextState } from "./runtime/load-context-state.js";

const MAX_RUNTIME_ARTIFACT_DEPTH = 64;
const MAX_RUNTIME_ARTIFACT_ENTRIES = 50_000;
const MAX_RUNTIME_ARTIFACT_FILE_BYTES = 256 * 1024 * 1024;
const MAX_RUNTIME_ARTIFACT_TOTAL_BYTES = 512 * 1024 * 1024;
const isRuntimeArtifactEntry = (name: string) =>
  isPluginSourceEntry(name) && name !== ".hg" && name !== ".svn";

export type PluginRuntimeArtifactIdentitySource = Readonly<{
  pluginId: string;
  origin: PluginOrigin;
  rootDir: string;
  source?: string;
  packageBuild?: OpenClawPackageBuild;
  sourcePreferred?: true;
}>;

export type BundledPluginRuntimeIdentity = Readonly<{
  root: string;
  digest?: string;
  warning?: string;
}>;

export function captureBundledPluginRuntimeIdentity(
  pluginId: string,
  rootDir: string,
): BundledPluginRuntimeIdentity {
  const root = safeRealpathSync(rootDir) ?? path.resolve(rootDir);
  try {
    return {
      root,
      digest: fingerprintPluginRuntimeArtifact({ pluginId, origin: "bundled", rootDir: root }),
    };
  } catch (error) {
    // Observability must not prevent an otherwise valid plugin from starting.
    return { root, warning: formatErrorMessage(error) };
  }
}

export function loadPluginRuntimeArtifactIdentitySources(
  params: Pick<LoadPluginRegistryParams, "config" | "workspaceDir" | "env">,
): PluginRuntimeArtifactIdentitySource[] {
  const registry = loadPluginRegistrySnapshot(params);
  const metadata = loadPluginMetadataSnapshot({ ...params, index: registry });
  return registry.plugins.map((record) => ({
    pluginId: record.pluginId,
    origin: record.origin,
    rootDir: record.rootDir,
    source: record.source,
    packageBuild: record.packageBuild,
    // Source overlays and explicit bundled paths are process-local selection facts.
    sourcePreferred: metadata.byPluginId.get(record.pluginId)?.sourcePreferred,
  }));
}

function normalizeRelativePath(filePath: string): string {
  return filePath.split(path.sep).join("/");
}

function listRuntimeArtifactFiles(rootDir: string): string[] {
  const scan = walkDirectorySync(rootDir, {
    maxDepth: MAX_RUNTIME_ARTIFACT_DEPTH,
    maxEntries: MAX_RUNTIME_ARTIFACT_ENTRIES,
    symlinks: "include",
    descend: (entry) => isRuntimeArtifactEntry(entry.name),
    include: (entry) => entry.kind !== "directory" && isRuntimeArtifactEntry(entry.name),
  });
  if (scan.truncated) {
    throw new Error("plugin runtime artifact exceeds the bounded file scan");
  }
  if ((scan.failedDirs?.length ?? 0) > 0) {
    throw new Error("plugin runtime artifact contains an unreadable directory");
  }
  return scan.entries
    .map((entry) => {
      if (entry.kind !== "file") {
        throw new Error(`plugin runtime artifact contains unsupported ${entry.kind} entry`);
      }
      return normalizeRelativePath(entry.relativePath);
    })
    .toSorted();
}

function sameOpenedFileMetadata(before: fs.Stats, after: fs.Stats): boolean {
  return (
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

function hashRuntimeArtifactFile(params: {
  rootDir: string;
  rootRealPath: string;
  relativePath: string;
}): { hash: string; size: number; mode: number } {
  const absolutePath = path.join(params.rootDir, params.relativePath);
  const opened = openRootFileSync({
    absolutePath,
    rootPath: params.rootDir,
    rootRealPath: params.rootRealPath,
    boundaryLabel: "plugin runtime artifact",
    maxBytes: MAX_RUNTIME_ARTIFACT_FILE_BYTES,
    rejectHardlinks: false,
  });
  if (!opened.ok) {
    throw new Error(`plugin runtime artifact file is not readable: ${params.relativePath}`);
  }
  const changedMessage = `plugin runtime artifact file changed while reading: ${params.relativePath}`;
  try {
    const hashed = hashFileDescriptorSync(opened.fd, opened.stat.size);
    const after = fs.fstatSync(opened.fd);
    const identity = fs.fstatSync(opened.fd, { bigint: true });
    if (
      hashed.sizeBytes !== opened.stat.size ||
      !sameFileIdentity(opened.exactIdentity, identity) ||
      !sameOpenedFileMetadata(opened.stat, after)
    ) {
      throw new Error(changedMessage);
    }
    return { hash: hashed.sha256, size: opened.stat.size, mode: opened.stat.mode };
  } catch (error) {
    if (error instanceof FsSafeError && error.code === "too-large") {
      throw new Error(changedMessage, { cause: error });
    }
    throw error;
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * Hashes plugin-owned files only. Dependency stores and VCS metadata are
 * separate runtime owners; plugin installs/updates must replace this digest.
 */
export function fingerprintPluginRuntimeArtifact(
  record: PluginRuntimeArtifactIdentitySource,
): string {
  const runtimeArtifact = record.source
    ? resolvePluginRuntimeArtifact({
        pluginId: record.pluginId,
        entryKind: "runtime",
        source: record.source,
        rootDir: record.rootDir,
        origin: record.origin,
        // Identity must choose the same source/build policy as runtime registration.
        preferBuiltPluginArtifacts: prefersBuiltPluginArtifacts(
          resolvePluginRuntimeArtifactPreference(
            getPluginRuntimeLoadContextState(getPluginRegistryForContext() ?? undefined)
              ?.preferBuiltPluginArtifacts,
          ),
          record.origin,
        ),
        sourcePreferred: record.sourcePreferred,
        ...(record.packageBuild ? { packageManifest: { build: record.packageBuild } } : {}),
      })
    : { rootDir: record.rootDir, source: undefined };
  const rootDir = path.resolve(runtimeArtifact.rootDir);
  const rootRealPath = safeRealpathSync(rootDir);
  if (!rootRealPath) {
    throw new Error(`plugin runtime root is unavailable: ${record.pluginId}`);
  }
  const source = runtimeArtifact.source
    ? path.isAbsolute(runtimeArtifact.source)
      ? runtimeArtifact.source
      : path.resolve(rootRealPath, runtimeArtifact.source)
    : null;
  const sourceRelativePath = source
    ? path.relative(rootRealPath, safeRealpathSync(source) ?? source)
    : null;
  if (
    sourceRelativePath !== null &&
    (sourceRelativePath === ".." ||
      sourceRelativePath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(sourceRelativePath))
  ) {
    throw new Error(`plugin runtime entry escapes its root: ${record.pluginId}`);
  }

  const embedded =
    record.origin === "bundled" && source !== null && isEmbeddedStandaloneModule(source);
  const imageBuild = embedded ? getStandaloneRuntimeBuild() : undefined;
  if (embedded && !imageBuild?.build) {
    throw new Error(`plugin runtime image build is unavailable: ${record.pluginId}`);
  }
  const beforeFiles = listRuntimeArtifactFiles(rootRealPath);
  if (
    !embedded &&
    sourceRelativePath !== null &&
    !beforeFiles.includes(normalizeRelativePath(sourceRelativePath))
  ) {
    throw new Error(`plugin runtime entry is unavailable: ${record.pluginId}`);
  }
  const hash = crypto.createHash("sha256");
  hash.update("openclaw-plugin-runtime-artifact-v1\0");
  hash.update(sourceRelativePath ? normalizeRelativePath(sourceRelativePath) : "<no-source>");
  hash.update("\0");
  if (imageBuild?.build) {
    // Embedded code belongs to the executing image, not its pruned disk alias.
    hash.update(JSON.stringify([imageBuild.build.id, imageBuild.mode, imageBuild.build.flavor]));
    hash.update("\0");
  }
  let totalBytes = 0;
  for (const relativePath of beforeFiles) {
    const file = hashRuntimeArtifactFile({ rootDir: rootRealPath, rootRealPath, relativePath });
    totalBytes += file.size;
    if (totalBytes > MAX_RUNTIME_ARTIFACT_TOTAL_BYTES) {
      throw new Error("plugin runtime artifact exceeds the bounded content scan");
    }
    hash.update(relativePath);
    hash.update("\0");
    hash.update(String(file.mode));
    hash.update("\0");
    hash.update(String(file.size));
    hash.update("\0");
    hash.update(file.hash);
    hash.update("\0");
  }
  const afterFiles = listRuntimeArtifactFiles(rootRealPath);
  if (
    beforeFiles.length !== afterFiles.length ||
    beforeFiles.some((file, i) => file !== afterFiles[i])
  ) {
    throw new Error("plugin runtime artifact changed while reading");
  }
  return hash.digest("hex");
}
