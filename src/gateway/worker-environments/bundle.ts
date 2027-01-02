import { createHash, randomUUID } from "node:crypto";
import { createReadStream, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { compose } from "node:stream";
import { constants, createZstdDecompress } from "node:zlib";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import * as tar from "tar/raw";
import { resolveStateDir } from "../../config/paths.js";
import { sha256File } from "../../infra/directory-durability.js";
import { FsSafeError, root } from "../../infra/fs-safe.js";
import { isExactSemverVersion, resolveNpmJsonEntries } from "../../infra/npm-registry-spec.js";
import { resolveOpenClawPackageRootSync } from "../../infra/openclaw-root.js";
import { resolvePreferredOpenClawTmpDir } from "../../infra/tmp-openclaw-dir.js";
import { runCommandWithTimeout } from "../../process/exec.js";
import { createLazyPromise } from "../../shared/lazy-promise.js";
import {
  DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS,
  MAX_WORKER_BUNDLE_DECOMPRESSION_RATIO,
  readWorkerBundleArchiveManifest,
  readWorkerBundlePackageFiles,
} from "../../shared/worker-bundle-archive.js";
import {
  compareWorkerBundlePaths,
  hashWorkerBundleManifest,
  WORKER_BUNDLE_ARTIFACT_MODE,
  WORKER_BUNDLE_ARTIFACT_PATHS,
  WORKER_BUNDLE_CHUNK_PATH_PATTERN,
  WORKER_BUNDLE_ENTRY_PATH,
  WORKER_BUNDLE_PACKAGE_FILES_SUFFIX,
  type WorkerBundleHashEntry,
} from "../../shared/worker-bundle-hash.js";
import { WORKER_BUNDLE_ZSTD_WINDOW_LOG } from "../../shared/worker-bundle-limits.js";
import { runTasksWithConcurrency } from "../../utils/run-with-concurrency.js";
import { VERSION } from "../../version.js";
import type { ExpectedWorkerBuild } from "../../worker/worker-build-identity.js";
import type {
  WorkerBundleArtifact,
  WorkerBundleBuildOptions,
} from "./node-bootstrap-artifact-contract.js";
import { prepareNodeArtifactInWorker } from "./node-bootstrap-artifact-worker.js";

const OPENCLAW_NPM_REGISTRY = "https://registry.npmjs.org/";
const NPM_RELEASE_PROOF_TIMEOUT_MS = 60_000;
const NPM_SHA512_INTEGRITY_PATTERN = /^sha512-[A-Za-z0-9+/]{86}==$/u;
const BUNDLE_TARBALL_NAME_PATTERN = /^([a-f0-9]{64})\.tgz$/u;
const BUNDLE_STAGING_NAME_PATTERN = /^\.staging-[A-Za-z0-9_-]+$/u;
const BUNDLE_TEMP_NAME_PATTERN = /^[a-f0-9]{64}\.tgz\.[0-9]+\.[0-9a-f-]{36}\.tmp$/u;
const PACKAGED_BUNDLE_NAME_PATTERN = /^([a-f0-9]{64})\.tar\.(gz|zst)$/u;
const PACKAGED_BUNDLE_DIRECTORY = "dist/worker-artifacts";
export type WorkerNpmArtifact = ExpectedWorkerBuild & {
  install: "npm";
  packageIntegrity: string;
  packageSpec: string;
};

export type WorkerInstallationArtifact = WorkerBundleArtifact | WorkerNpmArtifact;

export type WorkerBundleProducer = {
  prepare: () => Promise<WorkerBundleArtifact>;
  prune: (
    readRetainedBundleHashes: () => readonly string[] | Promise<readonly string[]>,
  ) => Promise<void>;
};

type WorkerBundleProducerOptions = {
  packageRoot?: string;
  cacheDir?: string;
  openclawVersion?: string;
  protocolFeatures?: readonly string[];
  onCacheCleanupError?: (error: unknown) => void;
};

type WorkerNpmReleaseVerifier = (params: {
  bundleHash: string;
  version: string;
}) => Promise<string>;

function normalizeProtocolFeatures(features: readonly string[]): string[] {
  const normalized = features.map((feature) => feature.trim());
  if (normalized.some((feature) => feature.length === 0)) {
    throw new Error("Worker protocol features must be non-empty strings");
  }
  return [...new Set(normalized)].toSorted(compareWorkerBundlePaths);
}

function resolveBundleCacheDir(cacheDir: string | undefined): string {
  return cacheDir
    ? path.resolve(cacheDir)
    : path.join(resolveStateDir(), "cache", "worker-bundles");
}

function resolvePackageRoot(packageRoot: string | undefined): string {
  if (packageRoot) {
    return path.resolve(packageRoot);
  }
  const resolved = resolveOpenClawPackageRootSync({
    moduleUrl: import.meta.url,
    argv1: process.argv[1],
    cwd: process.cwd(),
  });
  if (!resolved) {
    throw new Error("Unable to locate the running OpenClaw package root for worker bundling");
  }
  return resolved;
}

type NpmPackageIdentity = {
  filename?: string;
  name: string;
  version: string;
  integrity: string;
};

function parseNpmPackageIdentity(value: unknown): NpmPackageIdentity | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const name = normalizeOptionalString(value.name);
  const version = normalizeOptionalString(value.version);
  const integrity =
    normalizeOptionalString(value.integrity) ?? normalizeOptionalString(value["dist.integrity"]);
  const filename = normalizeOptionalString(value.filename);
  return name && version && integrity ? { name, version, integrity, filename } : undefined;
}

async function runNpmProofCommand(params: {
  argv: string[];
  cwd: string;
  failureMessage: string;
}): Promise<unknown> {
  try {
    const result = await runCommandWithTimeout(params.argv, {
      cwd: params.cwd,
      timeoutMs: NPM_RELEASE_PROOF_TIMEOUT_MS,
      env: {
        COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
        NPM_CONFIG_IGNORE_SCRIPTS: "true",
      },
    });
    if (result.code !== 0 || result.stdoutTruncatedBytes) {
      throw new Error(params.failureMessage);
    }
    return JSON.parse(result.stdout.trim()) as unknown;
  } catch {
    throw new Error(params.failureMessage);
  }
}

async function hashNpmTarballIntegrity(tarballPath: string): Promise<string> {
  const hash = createHash("sha512");
  for await (const chunk of createReadStream(tarballPath)) {
    hash.update(chunk);
  }
  return `sha512-${hash.digest("base64")}`;
}

async function verifyPublishedNpmRelease(params: {
  bundleHash: string;
  version: string;
}): Promise<string> {
  const temporaryRoot = await fs.mkdtemp(
    path.join(resolvePreferredOpenClawTmpDir(), "openclaw-worker-npm-proof-"),
  );
  try {
    const published = parseNpmPackageIdentity(
      resolveNpmJsonEntries(
        await runNpmProofCommand({
          argv: [
            "npm",
            "view",
            `openclaw@${params.version}`,
            "name",
            "version",
            "dist.integrity",
            "--json",
            `--registry=${OPENCLAW_NPM_REGISTRY}`,
          ],
          cwd: temporaryRoot,
          failureMessage: `OpenClaw ${params.version} is not published; use the worker bundle install`,
        }),
      )[0],
    );
    if (
      published?.name !== "openclaw" ||
      published.version !== params.version ||
      !NPM_SHA512_INTEGRITY_PATTERN.test(published.integrity)
    ) {
      throw new Error(
        `Cannot verify exact public npm release openclaw@${params.version}; use the worker bundle install`,
      );
    }
    const packedValue = await runNpmProofCommand({
      argv: [
        "npm",
        "pack",
        `openclaw@${params.version}`,
        "--pack-destination",
        temporaryRoot,
        "--ignore-scripts",
        "--json",
        `--registry=${OPENCLAW_NPM_REGISTRY}`,
      ],
      cwd: temporaryRoot,
      failureMessage:
        "Unable to verify the installed OpenClaw package; use the worker bundle install",
    });
    const packed = parseNpmPackageIdentity(resolveNpmJsonEntries(packedValue)[0]);
    if (!packed?.filename || path.basename(packed.filename) !== packed.filename) {
      throw new Error("npm pack returned incomplete worker package metadata");
    }
    const packedTarballPath = path.join(temporaryRoot, packed.filename);
    let packedTarballIntegrity: string;
    try {
      packedTarballIntegrity = await hashNpmTarballIntegrity(packedTarballPath);
    } catch {
      throw new Error(
        "Unable to verify the installed OpenClaw package; use the worker bundle install",
      );
    }
    if (
      packed.name !== published.name ||
      packed.version !== published.version ||
      packed.integrity !== published.integrity ||
      packedTarballIntegrity !== published.integrity
    ) {
      throw new Error(
        `Installed OpenClaw ${params.version} does not match the published package; use the worker bundle install`,
      );
    }
    const extractedRoot = path.join(temporaryRoot, "package");
    await fs.mkdir(extractedRoot);
    await tar.extract({
      cwd: extractedRoot,
      file: packedTarballPath,
      preservePaths: false,
      strict: true,
      strip: 1,
    });
    const packedBundle = await prepareNodeArtifactInWorker("bundle", {
      packageRoot: extractedRoot,
      cacheDir: path.join(temporaryRoot, "bundle-cache"),
      openclawVersion: params.version,
      protocolFeatures: [],
    });
    if (packedBundle.bundleHash !== params.bundleHash) {
      throw new Error(
        `Published OpenClaw ${params.version} does not match the prepared worker bundle; use the worker bundle install`,
      );
    }
    return published.integrity;
  } finally {
    const { nativeWorktreeFilesystem } =
      await import("../../agents/worktrees/filesystem-native.js");
    await nativeWorktreeFilesystem.remove(temporaryRoot, { commitGuard: () => {} });
  }
}

async function isCachedTarball(filePath: string): Promise<boolean> {
  try {
    const stats = await fs.lstat(filePath);
    if (stats.isSymbolicLink() || !stats.isFile()) {
      throw new Error(`Unsafe worker bundle cache path: ${filePath}`);
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

async function cachedTarballMatches(tarballPath: string, bundleHash: string): Promise<boolean> {
  if (!(await isCachedTarball(tarballPath))) {
    return false;
  }
  try {
    await using handle = await fs.open(tarballPath, "r");
    const header = Buffer.alloc(2);
    await handle.read(header);
    return (
      header.readUInt16BE() === 0x1f8b &&
      hashWorkerBundleManifest(
        await readWorkerBundleArchiveManifest(tarballPath, DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS),
      ) === bundleHash
    );
  } catch {
    return false;
  }
}

async function writeTarball(
  params: { tarballPath: string; bundleHash: string } & (
    | { entries: readonly (WorkerBundleHashEntry & { buffer: Buffer })[] }
    | { zstdPath: string; packageFiles: readonly (WorkerBundleHashEntry & { buffer: Buffer })[] }
  ),
): Promise<void> {
  const temporaryPath = `${params.tarballPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    if ("zstdPath" in params) {
      const source = createReadStream(params.zstdPath, { highWaterMark: 16 * 1024 * 1024 });
      const decoded = compose(
        source,
        createZstdDecompress({
          params: { [constants.ZSTD_d_windowLogMax]: WORKER_BUNDLE_ZSTD_WINDOW_LOG },
        }),
        async function* boundedTar(chunks: AsyncIterable<Buffer>) {
          let bytes = 0;
          for await (const chunk of chunks) {
            bytes += chunk.length;
            if (bytes > source.bytesRead * MAX_WORKER_BUNDLE_DECOMPRESSION_RATIO) {
              throw new Error("Worker bundle archive exceeds its decompression ratio limit");
            }
            if (bytes > DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS.maxExpandedBytes) {
              throw new Error("Worker bundle archive exceeds its expanded byte limit");
            }
            yield chunk;
          }
        },
      );
      try {
        await tar.create(
          {
            file: temporaryPath,
            gzip: true,
            noDirRecurse: true,
            noMtime: true,
            portable: true,
            strict: true,
          },
          [
            tar.entries(decoded, { strict: true }),
            ...params.packageFiles.map(
              ({ path: archivePath, mode, buffer }) =>
                new tar.WriteEntry({ path: archivePath, mode }, buffer),
            ),
          ],
        );
      } finally {
        decoded.destroy();
      }
      await verifyPackagedWorkerArchive(temporaryPath, params.bundleHash);
    } else {
      await tar.create(
        {
          file: temporaryPath,
          gzip: true,
          noDirRecurse: true,
          noMtime: true,
          portable: true,
          strict: true,
        },
        params.entries.map(
          ({ path: archivePath, mode, buffer }) =>
            new tar.WriteEntry({ path: archivePath, mode }, buffer),
        ),
      );
    }
    try {
      await fs.rename(temporaryPath, params.tarballPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (!(await cachedTarballMatches(params.tarballPath, params.bundleHash))) {
        await fs.rm(params.tarballPath, { force: true });
        try {
          await fs.rename(temporaryPath, params.tarballPath);
        } catch (publishError) {
          if (
            (publishError as NodeJS.ErrnoException).code !== "EEXIST" ||
            !(await cachedTarballMatches(params.tarballPath, params.bundleHash))
          ) {
            throw publishError;
          }
        }
      }
    }
  } finally {
    await fs.rm(temporaryPath, { force: true });
  }
}

async function pruneWorkerBundleCache(params: {
  cacheDir: string;
  currentBundleHash: string;
  readRetainedBundleHashes: () => readonly string[] | Promise<readonly string[]>;
  onError?: (error: unknown) => void;
}): Promise<void> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(params.cacheDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      params.onError?.(error);
    }
    return;
  }
  const candidates = entries
    .map(({ name }) => ({
      name,
      bundleHash: BUNDLE_TARBALL_NAME_PATTERN.exec(name)?.[1],
      staging: BUNDLE_STAGING_NAME_PATTERN.test(name),
    }))
    .filter(
      ({ name, bundleHash, staging }) =>
        (bundleHash !== undefined && bundleHash !== params.currentBundleHash) ||
        staging ||
        BUNDLE_TEMP_NAME_PATTERN.test(name),
    );
  if (candidates.length === 0) {
    return;
  }
  const retained = new Set(
    [params.currentBundleHash, ...(await params.readRetainedBundleHashes())].filter((hash) =>
      /^[a-f0-9]{64}$/u.test(hash),
    ),
  );
  for (const entry of candidates.toSorted((left, right) =>
    compareWorkerBundlePaths(left.name, right.name),
  )) {
    if (entry.bundleHash !== undefined && retained.has(entry.bundleHash)) {
      continue;
    }
    const target = path.join(params.cacheDir, entry.name);
    try {
      const stats = await fs.lstat(target);
      if (stats.isSymbolicLink()) {
        continue;
      }
      if (entry.staging ? !stats.isDirectory() : !stats.isFile()) {
        continue;
      }
      if (entry.staging) {
        const { nativeWorktreeFilesystem } =
          await import("../../agents/worktrees/filesystem-native.js");
        await nativeWorktreeFilesystem.remove(target, { commitGuard: () => {} });
      } else {
        await fs.rm(target, { force: true });
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        params.onError?.(error);
      }
    }
  }
}

export async function prepareWorkerBundle(
  options: WorkerBundleBuildOptions,
): Promise<WorkerBundleArtifact> {
  const { packageRoot, cacheDir, openclawVersion, protocolFeatures } = options;
  const packaged = await resolvePackagedWorkerBundle({
    packageRoot,
    cacheDir,
    openclawVersion,
    protocolFeatures,
  });
  if (packaged) {
    return packaged;
  }
  await fs.mkdir(cacheDir, { recursive: true });
  const [source, artifacts] = await Promise.all([
    root(packageRoot, { maxBytes: Infinity }),
    fs.readdir(path.join(packageRoot, "dist/worker")),
  ]).catch((error: unknown) => {
    throw new Error(
      `OpenClaw worker deploy artifact is missing; build the running package at ${packageRoot}`,
      { cause: error },
    );
  });
  const chunks = artifacts.filter((name) => WORKER_BUNDLE_CHUNK_PATH_PATTERN.test(name));
  const { results, hasError, firstError } = await runTasksWithConcurrency({
    tasks: [...WORKER_BUNDLE_ARTIFACT_PATHS, ...chunks].map((artifactPath) => async () => {
      const relativeSourcePath = `dist/worker/${artifactPath}`;
      const { buffer } = await source
        .read(relativeSourcePath, { symlinks: "reject", hardlinks: "allow" })
        .catch((error: unknown) => {
          if (error instanceof FsSafeError && error.category === "policy") {
            throw new Error(`Unsafe worker deploy artifact: ${relativeSourcePath}`, {
              cause: error,
            });
          }
          throw new Error(
            `OpenClaw worker deploy artifact is missing; build the running package at ${packageRoot}`,
            { cause: error },
          );
        });
      return {
        path: artifactPath,
        mode: WORKER_BUNDLE_ARTIFACT_MODE,
        size: buffer.byteLength,
        sha256: createHash("sha256").update(buffer).digest("hex"),
        buffer,
      };
    }),
    limit: 16,
    errorMode: "stop",
  });
  if (hasError) {
    throw firstError;
  }
  const manifest = results.toSorted((left, right) =>
    compareWorkerBundlePaths(left.path, right.path),
  );
  const bundleHash = hashWorkerBundleManifest(manifest);
  const tarballPath = path.join(cacheDir, `${bundleHash}.tgz`);
  if (!(await cachedTarballMatches(tarballPath, bundleHash))) {
    await writeTarball({ entries: manifest, tarballPath, bundleHash });
  }
  await using handle = await fs.open(tarballPath, "r");
  return {
    install: "bundle",
    bundleHash,
    openclawVersion,
    protocolFeatures,
    tarballBytes: (await fs.stat(tarballPath)).size,
    tarballSha256: (await sha256File(handle)).digest,
    tarballPath,
  };
}

async function verifyPackagedWorkerArchive(
  archivePath: string,
  expectedHash: string,
  packageFiles: readonly WorkerBundleHashEntry[] = [],
): Promise<void> {
  const manifest = [
    ...(await readWorkerBundleArchiveManifest(archivePath, DEFAULT_WORKER_BUNDLE_ARCHIVE_LIMITS)),
    ...packageFiles,
  ].toSorted((left, right) => compareWorkerBundlePaths(left.path, right.path));
  const paths = new Set(manifest.map((entry) => entry.path));
  const requiredPaths = new Set<string>(WORKER_BUNDLE_ARTIFACT_PATHS);
  if (
    WORKER_BUNDLE_ARTIFACT_PATHS.some((artifactPath) => !paths.has(artifactPath)) ||
    manifest.some(
      (entry) =>
        !requiredPaths.has(entry.path) && !WORKER_BUNDLE_CHUNK_PATH_PATTERN.test(entry.path),
    )
  ) {
    throw new Error("Packaged worker bundle archive does not match the worker artifact contract");
  }
  const bundleHash = hashWorkerBundleManifest(manifest);
  if (bundleHash !== expectedHash) {
    throw new Error("Packaged worker bundle archive name does not match its manifest hash");
  }
}

async function resolvePackagedWorkerBundle(params: {
  packageRoot: string;
  cacheDir: string;
  openclawVersion: string;
  protocolFeatures: string[];
}): Promise<WorkerBundleArtifact | null> {
  try {
    await fs.access(path.join(params.packageRoot, "dist/worker", WORKER_BUNDLE_ENTRY_PATH));
    return null;
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") {
      throw error;
    }
  }

  const archiveDirectory = path.join(params.packageRoot, PACKAGED_BUNDLE_DIRECTORY);
  let entries: Dirent[];
  try {
    entries = await fs.readdir(archiveDirectory, { withFileTypes: true });
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  const archive = entries.find((entry) => PACKAGED_BUNDLE_NAME_PATTERN.test(entry.name));
  const match = archive && PACKAGED_BUNDLE_NAME_PATTERN.exec(archive.name);
  const packageFileList = `${match?.[1]}${WORKER_BUNDLE_PACKAGE_FILES_SUFFIX}`;
  if (
    !match ||
    !archive.isFile() ||
    entries.some((entry) => entry !== archive && entry.name !== packageFileList)
  ) {
    throw new Error("Packaged worker bundle must contain exactly one regular archive");
  }
  const archivePath = path.join(archiveDirectory, archive.name);
  const bundleHash = match[1]!;
  const tarballPath =
    match[2] === "zst" ? path.join(params.cacheDir, `${bundleHash}.tgz`) : archivePath;
  const packageFiles = await readWorkerBundlePackageFiles({
    packageRoot: params.packageRoot,
    listPath: path.join(archiveDirectory, packageFileList),
  });
  if (match[2] === "zst" && !(await cachedTarballMatches(tarballPath, bundleHash))) {
    await fs.mkdir(params.cacheDir, { recursive: true });
    await writeTarball({ bundleHash, tarballPath, zstdPath: archivePath, packageFiles });
  } else {
    await verifyPackagedWorkerArchive(archivePath, bundleHash, packageFiles);
  }
  await using handle = await fs.open(tarballPath, "r");
  return {
    install: "bundle",
    bundleHash,
    openclawVersion: params.openclawVersion,
    protocolFeatures: params.protocolFeatures,
    tarballBytes: (await handle.stat()).size,
    tarballSha256: (await sha256File(handle)).digest,
    tarballPath,
  };
}

export function createWorkerBundleProducer(
  options: WorkerBundleProducerOptions = {},
): WorkerBundleProducer {
  let currentArtifact: WorkerBundleArtifact | undefined;
  let pruning = Promise.resolve();
  return {
    prepare: createLazyPromise(async () => {
      const openclawVersion = (options.openclawVersion ?? VERSION).trim();
      if (!openclawVersion) {
        throw new Error("Worker bundle requires a non-empty OpenClaw version");
      }
      currentArtifact = await prepareNodeArtifactInWorker("bundle", {
        packageRoot: resolvePackageRoot(options.packageRoot),
        cacheDir: resolveBundleCacheDir(options.cacheDir),
        openclawVersion,
        protocolFeatures: normalizeProtocolFeatures(options.protocolFeatures ?? []),
      });
      return currentArtifact;
    }),
    async prune(readRetainedBundleHashes) {
      const artifact = currentArtifact;
      if (!artifact) {
        return;
      }
      const operation = pruning.then(async () => {
        await pruneWorkerBundleCache({
          cacheDir: resolveBundleCacheDir(options.cacheDir),
          currentBundleHash: artifact.bundleHash,
          readRetainedBundleHashes,
          onError: options.onCacheCleanupError,
        });
      });
      pruning = operation.catch(() => undefined);
      await operation;
    },
  };
}

export async function resolveWorkerNpmInstallationArtifact(params: {
  bundle: WorkerBundleArtifact;
  packageRoot?: string;
  verifyRelease?: WorkerNpmReleaseVerifier;
}): Promise<WorkerNpmArtifact> {
  const version = params.bundle.openclawVersion.trim();
  if (!isExactSemverVersion(version)) {
    throw new Error(
      `Worker npm install requires the exact published gateway version; expected ${version}`,
    );
  }
  const packageRoot = resolvePackageRoot(params.packageRoot);
  const entries = await fs.readdir(packageRoot);
  if (
    [".git", "pnpm-lock.yaml", "bun.lock", "bun.lockb"].some((marker) => entries.includes(marker))
  ) {
    throw new Error(
      "Worker npm install requires the gateway to run from a packaged release install",
    );
  }
  const packageIntegrity = await (params.verifyRelease ?? verifyPublishedNpmRelease)({
    bundleHash: params.bundle.bundleHash,
    version,
  });
  return {
    install: "npm",
    bundleHash: params.bundle.bundleHash,
    openclawVersion: version,
    packageIntegrity,
    protocolFeatures: params.bundle.protocolFeatures,
    packageSpec: `openclaw@${version}`,
  };
}
