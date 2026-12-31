import fs from "node:fs/promises";
import path from "node:path";
import type { ExtractedArchiveVerification } from "../infra/install-flow.js";
import {
  inspectBundlePluginArtifact,
  inspectNativePluginArtifact,
} from "./install-artifact-inspection.js";
import {
  scanAndLinkInstalledPackage,
  validatePackagePluginInstallSource,
} from "./install-installed-package.js";
import { encodePluginInstallDirName, validatePluginId } from "./install-paths.js";
import {
  defaultLogger,
  emitSuccessfulPluginInstallSecurityEvent,
  ensureOpenClawExtensions,
  installPluginDirectoryIntoExtensions,
  loadPluginInstallRuntime,
  readOptionalPackageManifest,
  resolvePreparedDirectoryInstallTarget,
  runInstallSourceScan,
  sourceFamilyForInstallPolicyKind,
  type PluginInstallRuntime,
  type PreparedInstallTarget,
} from "./install-shared.js";
import { copyPluginInstallTransactionRequest } from "./install-transaction.js";
import {
  PLUGIN_INSTALL_ERROR_CODE,
  type InstallPluginResult,
  type InternalPackageInstallCommonParams,
  type PackageInstallCommonParams,
  type PackageManifest,
  type PluginInstallPolicyRequest,
} from "./install-types.js";
import { validateOpenClawPackageInstallCompatibility } from "./package-compat.js";
import { buildManagedPluginDependencyStatus } from "./status-dependencies-core.js";

const PLUGIN_ARCHIVE_ROOT_MARKERS = [
  "package.json",
  "openclaw.plugin.json",
  ".codex-plugin/plugin.json",
  ".claude-plugin/plugin.json",
  ".cursor-plugin/plugin.json",
  "plugin.json",
];

const MACOS_ARCHIVE_METADATA_DIR = "__MACOSX";

const PLUGIN_ARCHIVE_SUFFIX =
  /\.(?:zip|tgz|tar\.gz|tar|tbz2|tbz|tar\.bz2|tzst|tar\.zst|tar\.zstd)$/iu;

async function resolvePluginArchiveRootDir(params: {
  runtime: PluginInstallRuntime;
  archivePath: string;
  extractDir: string;
}): Promise<string> {
  const { runtime, extractDir } = params;
  let packedRootDir: string | undefined;
  let layoutError: unknown;
  try {
    packedRootDir = await runtime.resolvePackedRootDir(extractDir, {
      rootMarkers: PLUGIN_ARCHIVE_ROOT_MARKERS,
    });
  } catch (err) {
    layoutError = err;
  }
  if (packedRootDir === extractDir) {
    return packedRootDir;
  }
  if (packedRootDir && (await claimsPluginArchiveRoot(runtime, packedRootDir))) {
    return packedRootDir;
  }
  if (runtime.detectBundleManifestFormat(extractDir) === "claude") {
    return await stageFlatBundleRootUnderArchiveName(params);
  }
  packedRootDir ??= await resolveWrapperBesideMacOSMetadata(extractDir);
  if (packedRootDir) {
    return packedRootDir;
  }
  throw layoutError;
}

async function resolveWrapperBesideMacOSMetadata(extractDir: string): Promise<string | undefined> {
  const entries = await fs.readdir(extractDir, { withFileTypes: true });
  const dirs = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const wrapper = dirs.find((name) => name !== MACOS_ARCHIVE_METADATA_DIR);
  if (dirs.length !== 2 || !wrapper || !dirs.includes(MACOS_ARCHIVE_METADATA_DIR)) {
    return undefined;
  }
  return path.join(extractDir, wrapper);
}

async function claimsPluginArchiveRoot(
  runtime: PluginInstallRuntime,
  dir: string,
): Promise<boolean> {
  for (const ownManifest of ["openclaw.plugin.json", "HOOK.md"]) {
    if (await runtime.fileExists(path.join(dir, ownManifest))) {
      return true;
    }
  }
  const packageManifest = await readOptionalPackageManifest({ runtime, packageDir: dir });
  if (!packageManifest.ok || packageManifest.manifest?.openclaw) {
    return true;
  }
  return runtime.detectBundleManifestFormat(dir) !== null;
}

async function stageFlatBundleRootUnderArchiveName(params: {
  archivePath: string;
  extractDir: string;
}): Promise<string> {
  const stem = path.basename(params.archivePath).replace(PLUGIN_ARCHIVE_SUFFIX, "");
  if (!stem || stem === "." || stem === "..") {
    return params.extractDir;
  }
  const namedParentDir = path.join(path.dirname(params.extractDir), "flat-bundle");
  const namedRootDir = path.join(namedParentDir, stem);
  await fs.mkdir(namedParentDir);
  await fs.rename(params.extractDir, namedRootDir);
  return namedRootDir;
}

function installPolicyRequestForPath(
  params: PackageInstallCommonParams & { path: string },
  kind: PluginInstallPolicyRequest["kind"],
): PluginInstallPolicyRequest {
  const requestKind =
    params.installPolicyRequest?.kind === "plugin-git" && kind === "plugin-dir"
      ? "plugin-git"
      : kind;
  return {
    kind: requestKind,
    requestedSpecifier: params.installPolicyRequest?.requestedSpecifier ?? params.path,
    source: params.installPolicyRequest?.source ?? localPluginInstallPolicySource(requestKind),
  };
}

function localPluginInstallPolicySource(kind: PluginInstallPolicyRequest["kind"]) {
  if (kind === "plugin-archive") {
    return { kind: "archive", authority: "user", mutable: true, network: false } as const;
  }
  if (kind === "plugin-git") {
    return { kind: "git", authority: "third-party", mutable: true, network: true } as const;
  }
  return { kind: "local-path", authority: "user", mutable: true, network: false } as const;
}

async function installBundleFromSourceDir(
  params: {
    sourceDir: string;
  } & InternalPackageInstallCommonParams,
): Promise<InstallPluginResult | null> {
  const runtime = await loadPluginInstallRuntime();
  const bundleFormat = runtime.detectBundleManifestFormat(params.sourceDir);
  if (!bundleFormat) {
    return null;
  }

  const { logger, timeoutMs, workTimeoutMs, mode, dryRun } = runtime.resolveTimedInstallModeOptions(
    params,
    defaultLogger,
  );
  const manifestRes = runtime.loadBundleManifest({
    rootDir: params.sourceDir,
    bundleFormat,
    rejectHardlinks: true,
  });
  if (!manifestRes.ok) {
    return { ok: false, error: manifestRes.error };
  }

  const pluginId = manifestRes.manifest.id;
  const pluginIdError = validatePluginId(pluginId);
  if (pluginIdError) {
    return { ok: false, error: pluginIdError };
  }
  if (params.expectedPluginId && params.expectedPluginId !== pluginId) {
    return {
      ok: false,
      error: `plugin id mismatch: expected ${params.expectedPluginId}, got ${pluginId}`,
      code: PLUGIN_INSTALL_ERROR_CODE.PLUGIN_ID_MISMATCH,
    };
  }
  const packageManifestResult = await readOptionalPackageManifest({
    runtime,
    packageDir: params.sourceDir,
  });
  if (!packageManifestResult.ok) {
    return packageManifestResult;
  }
  const packageMetadata = packageManifestResult.manifest
    ? runtime.getPackageManifestMetadata(packageManifestResult.manifest)
    : undefined;
  const compatibilityError = validateOpenClawPackageInstallCompatibility({
    currentHostVersion: runtime.resolveCompatibilityHostVersion(),
    pluginId,
    packageMetadata,
  });
  if (compatibilityError) {
    return compatibilityError;
  }

  const targetResult = await resolvePreparedDirectoryInstallTarget({
    sourceDir: dryRun ? undefined : params.sourceDir,
    runtime,
    pluginId,
    extensionsDir: params.extensionsDir,
    requestedMode: mode,
  });
  if (!targetResult.ok) {
    return targetResult;
  }
  params.onEffectiveMode?.(targetResult.target.effectiveMode);

  const scanResult = await runInstallSourceScan({
    subject: `Bundle "${pluginId}"`,
    pluginId,
    mode: targetResult.target.effectiveMode,
    sourceFamily: sourceFamilyForInstallPolicyKind(params.installPolicyRequest?.kind, "archive"),
    scan: async () =>
      await runtime.scanBundleInstallSource({
        onInstallPolicyWarning: params.onInstallPolicyWarning,
        config: params.config,
        sourceDir: params.sourceDir,
        pluginId,
        logger,
        requestKind: params.installPolicyRequest?.kind,
        requestedSpecifier: params.installPolicyRequest?.requestedSpecifier,
        source: params.installPolicyRequest?.source,
        mode: targetResult.target.effectiveMode,
        version: manifestRes.manifest.version,
      }),
  });
  if (scanResult) {
    return scanResult;
  }

  const installed = await installPluginDirectoryIntoExtensions(
    copyPluginInstallTransactionRequest(params, {
      sourceDir: params.sourceDir,
      sourceArchivePath: params.sourceArchivePath,
      pluginId,
      manifestName: manifestRes.manifest.name,
      version: manifestRes.manifest.version,
      extensions: [],
      targetDir: targetResult.target.targetPath,
      extensionsDir: params.extensionsDir,
      logger,
      timeoutMs,
      workTimeoutMs,
      mode: targetResult.target.effectiveMode,
      dryRun,
      prepareOnly: params.prepareOnly,
      copyErrorPrefix: "failed to copy plugin bundle",
      hasDeps: false,
      depsLogMessage: "",
      onPluginArtifactInspect: params.onPluginArtifactInspect,
      onBeforePluginArtifactCommit: params.onBeforePluginArtifactCommit,
      beforePersistentApply: params.beforePersistentApply,
    }),
  );
  return installed.ok
    ? {
        ...installed,
        artifactInspection: inspectBundlePluginArtifact({
          format: manifestRes.manifest.bundleFormat,
          capabilities: manifestRes.manifest.capabilities,
        }),
      }
    : installed;
}

export async function installPluginFromSourceDir<
  TFailure extends { ok: false; error: string; code?: string } = never,
>(
  params: {
    sourceDir: string;
    verifyNativePackage?: ((manifest: PackageManifest | undefined) => TFailure | null) | null;
  } & InternalPackageInstallCommonParams,
): Promise<InstallPluginResult | NoInfer<TFailure>> {
  const nativePackageManifest = await detectNativePackageInstallSource(params.sourceDir);
  const packageRejection = params.verifyNativePackage?.(nativePackageManifest);
  if (packageRejection) {
    return packageRejection;
  }
  if (!nativePackageManifest && !params.repairDependencies) {
    const bundleResult = await installBundleFromSourceDir(params);
    if (bundleResult) {
      return bundleResult;
    }
  }
  const result = await installPluginFromPackageDir({
    ...params,
    packageDir: params.sourceDir,
    packageManifest: nativePackageManifest,
  });
  return result.ok ? { ...result, artifactInspection: inspectNativePluginArtifact() } : result;
}

async function detectNativePackageInstallSource(
  packageDir: string,
): Promise<PackageManifest | undefined> {
  const runtime = await loadPluginInstallRuntime();
  const result = await readOptionalPackageManifest({ runtime, packageDir });
  const manifest = result.ok ? result.manifest : undefined;
  return manifest && ensureOpenClawExtensions({ manifest }).ok ? manifest : undefined;
}

async function installPluginFromPackageDir(
  params: {
    packageDir: string;
    packageManifest?: PackageManifest;
  } & InternalPackageInstallCommonParams,
): Promise<InstallPluginResult> {
  const runtime = await loadPluginInstallRuntime();
  const { logger, timeoutMs, workTimeoutMs, mode, dryRun } = runtime.resolveTimedInstallModeOptions(
    params,
    defaultLogger,
  );
  let preparedTarget: PreparedInstallTarget | undefined;
  const validated = await validatePackagePluginInstallSource({
    runtime,
    packageDir: params.packageDir,
    manifest: params.packageManifest,
    expectedPluginId: params.expectedPluginId,
    requirePluginManifest: params.requirePluginManifest,
    allowSourceTypeScriptEntries: params.allowSourceTypeScriptEntries,
    onInstallPolicyWarning: params.onInstallPolicyWarning,
    trustedSourceLinkedOfficialInstall: params.trustedSourceLinkedOfficialInstall,
    config: params.config,
    installPolicyRequest: params.installPolicyRequest,
    logger,
    mode,
    resolveEffectiveMode: async (pluginId) => {
      const result = await resolvePreparedDirectoryInstallTarget({
        sourceDir: dryRun ? undefined : params.packageDir,
        runtime,
        pluginId,
        extensionsDir: params.extensionsDir,
        requestedMode: mode,
        nameEncoder: encodePluginInstallDirName,
      });
      if (!result.ok) {
        return result;
      }
      preparedTarget = result.target;
      return preparedTarget.effectiveMode;
    },
  });
  if (!validated.ok) {
    return validated;
  }
  const { plugin } = validated;

  if (!preparedTarget) {
    return { ok: false, error: "Plugin install target was not resolved" };
  }
  const effectiveMode = preparedTarget.effectiveMode;
  params.onEffectiveMode?.(effectiveMode);
  const shouldInstallRuntimeDeps =
    plugin.hasRuntimeDependencies && params.installPolicyRequest?.kind === "plugin-archive";

  return await installPluginDirectoryIntoExtensions(
    copyPluginInstallTransactionRequest(params, {
      sourceDir: params.packageDir,
      sourceArchivePath: params.sourceArchivePath,
      pluginId: plugin.pluginId,
      manifestName: plugin.manifestName,
      version: plugin.version,
      extensions: plugin.extensions,
      setup: plugin.setup,
      targetDir: preparedTarget.targetPath,
      extensionsDir: params.extensionsDir,
      logger,
      timeoutMs,
      workTimeoutMs,
      mode: effectiveMode,
      dryRun,
      prepareOnly: params.prepareOnly,
      copyErrorPrefix: "failed to copy plugin",
      hasDeps: shouldInstallRuntimeDeps,
      publishDependenciesOnly: params.repairDependencies !== undefined,
      sourceHardlinks: shouldInstallRuntimeDeps ? "package-manager" : "reject",
      depsLogMessage: "Installing plugin dependencies…",
      nameEncoder: encodePluginInstallDirName,
      onPluginArtifactInspect: params.onPluginArtifactInspect,
      onPluginArtifactAccept: params.onPluginArtifactAccept,
      onBeforePluginArtifactCommit: params.onBeforePluginArtifactCommit,
      beforePersistentApply: params.beforePersistentApply,
      afterInstall: async (installedDir) => {
        const scanError = await scanAndLinkInstalledPackage({
          runtime,
          installedDir,
          pluginId: plugin.pluginId,
          peerDependencies: plugin.peerDependencies,
          onInstallPolicyWarning: params.onInstallPolicyWarning,
          trustedSourceLinkedOfficialInstall: params.trustedSourceLinkedOfficialInstall,
          config: params.config,
          mode: effectiveMode,
          ...(params.installPolicyRequest?.kind
            ? { requestKind: params.installPolicyRequest.kind }
            : {}),
          requestedSpecifier: params.installPolicyRequest?.requestedSpecifier,
          source: params.installPolicyRequest?.source,
          logger,
        });
        if (scanError || !params.repairDependencies) {
          return scanError;
        }
        const { missing } = buildManagedPluginDependencyStatus({
          rootDir: installedDir,
          dependencyRootDir: installedDir,
          dependencies: params.repairDependencies,
        });
        return missing.length
          ? {
              ok: false,
              error: `Missing required plugin dependencies after npm install: ${missing.join(", ")}`,
            }
          : null;
      },
    }),
  );
}

async function processPluginArchive<
  TFailure extends { ok: false; error: string; code?: string } = never,
>(
  params: {
    archivePath: string;
    verification?: ExtractedArchiveVerification<TFailure>;
    verifyNativePackage?: ((manifest: PackageManifest | undefined) => TFailure | null) | null;
  } & InternalPackageInstallCommonParams,
): Promise<InstallPluginResult | NoInfer<TFailure>> {
  const runtime = await loadPluginInstallRuntime();
  const { logger, timeoutMs, workTimeoutMs, mode } = runtime.resolveTimedInstallModeOptions(
    params,
    defaultLogger,
  );
  const installPolicyRequest = params.installPolicyRequest ?? {
    kind: "plugin-archive",
    requestedSpecifier: params.archivePath,
    source: localPluginInstallPolicySource("plugin-archive"),
  };
  const archivePathResult = await runtime.resolveArchiveSourcePath(params.archivePath);
  if (!archivePathResult.ok) {
    return archivePathResult;
  }
  const archivePath = archivePathResult.path;
  let effectiveMode = mode;

  const result = await runtime.withExtractedArchiveRoot({
    archivePath,
    tempDirPrefix: "openclaw-plugin-",
    timeoutMs,
    workTimeoutMs,
    logger,
    verification: params.verification,
    resolveRootDir: async (extractDir) =>
      await resolvePluginArchiveRootDir({ runtime, archivePath, extractDir }),
    onExtracted: async (sourceDir) =>
      await installPluginFromSourceDir<TFailure>(
        copyPluginInstallTransactionRequest(params, {
          sourceDir,
          sourceArchivePath: archivePath,
          verifyNativePackage: params.verifyNativePackage,
          onInstallPolicyWarning: params.onInstallPolicyWarning,
          extensionsDir: params.extensionsDir,
          timeoutMs,
          workTimeoutMs,
          logger,
          mode,
          dryRun: params.dryRun,
          prepareOnly: params.prepareOnly,
          repairDependencies: params.repairDependencies,
          config: params.config,
          expectedPluginId: params.expectedPluginId,
          trustedSourceLinkedOfficialInstall: params.trustedSourceLinkedOfficialInstall,
          requirePluginManifest: true,
          installPolicyRequest,
          onPluginArtifactInspect: params.onPluginArtifactInspect,
          onPluginArtifactAccept: params.onPluginArtifactAccept,
          onBeforePluginArtifactCommit: params.onBeforePluginArtifactCommit,
          beforePersistentApply: params.beforePersistentApply,
          onEffectiveMode: (resolvedMode) => {
            effectiveMode = resolvedMode;
          },
        }),
      ),
  });
  if (result.ok) {
    emitSuccessfulPluginInstallSecurityEvent(result, {
      dryRun: params.dryRun,
      mode: effectiveMode,
      sourceFamily: "archive",
      trustedSourceLinkedOfficialInstall: params.trustedSourceLinkedOfficialInstall,
    });
  }
  return result;
}

async function processPluginPath(
  params: {
    path: string;
  } & InternalPackageInstallCommonParams,
): Promise<InstallPluginResult> {
  const runtime = await loadPluginInstallRuntime();
  const pathResult = await runtime.resolveExistingInstallPath(params.path);
  if (!pathResult.ok) {
    return pathResult;
  }
  const { resolvedPath: resolved, stat } = pathResult;
  if (stat.isDirectory()) {
    const installPolicyRequest = installPolicyRequestForPath(params, "plugin-dir");
    let effectiveMode = params.mode ?? "install";
    const result = await installPluginFromSourceDir({
      ...params,
      sourceDir: resolved,
      installPolicyRequest,
      onEffectiveMode: (resolvedMode) => {
        effectiveMode = resolvedMode;
      },
    });
    emitSuccessfulPluginInstallSecurityEvent(result, {
      dryRun: params.dryRun,
      mode: effectiveMode,
      sourceFamily: sourceFamilyForInstallPolicyKind(installPolicyRequest.kind, "directory"),
      trustedSourceLinkedOfficialInstall: params.trustedSourceLinkedOfficialInstall,
    });
    return result;
  }

  const archiveKind = runtime.resolveArchiveKind(resolved);
  if (archiveKind) {
    return await processPluginArchive({
      ...params,
      archivePath: resolved,
      installPolicyRequest: installPolicyRequestForPath(params, "plugin-archive"),
    });
  }

  return {
    ok: false,
    code: PLUGIN_INSTALL_ERROR_CODE.UNSUPPORTED_PLAIN_FILE_PLUGIN,
    error:
      "Plain file plugin installs are not supported. Install a plugin directory or archive that contains openclaw.plugin.json, or list standalone plugin files in plugins.load.paths.",
  };
}

export async function installPluginFromArchive<
  TFailure extends { ok: false; error: string; code?: string } = never,
>(
  params: {
    archivePath: string;
    verification?: ExtractedArchiveVerification<TFailure>;
    verifyNativePackage?: ((manifest: PackageManifest | undefined) => TFailure | null) | null;
  } & PackageInstallCommonParams &
    Pick<InternalPackageInstallCommonParams, "repairDependencies">,
): Promise<InstallPluginResult | NoInfer<TFailure>> {
  return await processPluginArchive(params);
}

export async function installPluginFromPath(
  params: { path: string } & PackageInstallCommonParams,
): Promise<InstallPluginResult> {
  return await processPluginPath(params);
}

export async function preparePluginFromPath(
  params: { path: string; extensionsDir: string } & Omit<
    PackageInstallCommonParams,
    "dryRun" | "mode" | "onBeforePluginArtifactCommit" | "beforePersistentApply"
  >,
): Promise<
  | (Omit<Extract<InstallPluginResult, { ok: true }>, "targetDir" | "outcome"> & {
      outcome: "prepared";
    })
  | Extract<InstallPluginResult, { ok: false }>
> {
  const result = await processPluginPath({ ...params, dryRun: false, prepareOnly: true });
  if (!result.ok) {
    return result;
  }
  const { targetDir: _targetDir, ...prepared } = result;
  return { ...prepared, outcome: "prepared" };
}
