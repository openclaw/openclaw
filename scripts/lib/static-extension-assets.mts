import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import {
  collectSourceCheckoutPluginBuildEntries,
  parseDockerSelectedPluginBuildIdFilter,
} from "./bundled-plugin-build-entries.mjs";
import { collectTrackedBundledPluginSourceCandidates } from "./bundled-plugin-source-utils.mts";
import { isRecord } from "./record-shared.mjs";

type StaticExtensionAsset = {
  pluginDir?: string;
  src: string;
  dest: string;
};

type StaticExtensionAssetParams = {
  rootDir?: string;
  fs?: typeof fs;
  env?: NodeJS.ProcessEnv;
  includeExternalPlugins?: boolean;
  assets?: StaticExtensionAsset[];
  warn?: (message: string) => void;
};

export function shouldCopyStaticExtensionAssets(
  params: Pick<StaticExtensionAssetParams, "env"> = {},
) {
  return (params.env ?? process.env).OPENCLAW_RUNTIME_POSTBUILD_STATIC_ASSETS !== "0";
}

function toPosixPath(value: unknown) {
  return (typeof value === "string" ? value : "").replaceAll("\\", "/");
}

function readJsonFile(filePath: string, fsImpl: typeof fs) {
  const value: unknown = JSON.parse(fsImpl.readFileSync(filePath, "utf8"));
  return isRecord(value) ? value : {};
}

function readPackageSection(pkg: Record<string, unknown>, section: "assetScripts" | "build") {
  const openclaw = isRecord(pkg.openclaw) ? pkg.openclaw : {};
  const value = openclaw[section];
  return isRecord(value) ? value : {};
}

function normalizePackageRelativePath(value: unknown) {
  const normalized = toPosixPath(value)
    .trim()
    .replace(/^\.\/+/u, "");
  if (
    !normalized ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(normalized) ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return "";
  }
  return normalized;
}

function listTrackedExtensionPackageDirs(rootDir: string, fsImpl: typeof fs) {
  if (fsImpl !== fs) {
    return null;
  }
  return collectTrackedBundledPluginSourceCandidates(rootDir)?.flatMap(
    ({ dirName, pluginDir, packageJsonPath }) =>
      packageJsonPath
        ? [{ dirName, hasPackageJson: true, packageDir: pluginDir, packageJsonPath }]
        : [],
  );
}

function listFilesystemExtensionPackageDirs(rootDir: string, fsImpl: typeof fs, dist = false) {
  const extensionsRoot = path.join(rootDir, dist ? "dist/extensions" : "extensions");
  if (!fsImpl.existsSync(extensionsRoot)) {
    return [];
  }
  return fsImpl
    .readdirSync(extensionsRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && (!dist || entry.name !== "node_modules"))
    .map((entry) => ({
      dirName: entry.name,
      hasPackageJson: undefined,
      packageDir: path.join(extensionsRoot, entry.name),
      packageJsonPath: path.join(extensionsRoot, entry.name, "package.json"),
    }))
    .toSorted((left, right) => left.dirName.localeCompare(right.dirName));
}

function listExtensionPackageDirs(rootDir: string, fsImpl: typeof fs) {
  return (
    listTrackedExtensionPackageDirs(rootDir, fsImpl) ??
    listFilesystemExtensionPackageDirs(rootDir, fsImpl)
  );
}

function readPackageStaticAssetEntries(packageJson: Record<string, unknown>) {
  const entries = readPackageSection(packageJson, "build").staticAssets;
  return Array.isArray(entries) ? entries.filter(isRecord) : [];
}

export function resolvePackageStaticAssetEntries(packageJson: Record<string, unknown>) {
  return readPackageStaticAssetEntries(packageJson).flatMap((entry) => {
    const source = normalizePackageRelativePath(entry.source);
    const output = normalizePackageRelativePath(entry.output);
    return source && output ? [{ source, output }] : [];
  });
}

export function resolvePackageStaticAssetSource(
  packageDir: string,
  source: string,
  fsImpl: typeof fs = fs,
) {
  const parts = toPosixPath(source).split("/");
  if (parts[0] !== "node_modules") {
    return path.join(packageDir, source);
  }
  const packageEnd = parts[1]?.startsWith("@") ? 3 : 2;
  const dependency = parts.slice(1, packageEnd).join("/");
  const dependencyDir = createRequire(path.resolve(packageDir, "package.json"))
    .resolve.paths(`${dependency}/package.json`)
    ?.map((dir) => path.join(dir, dependency))
    .find((dir) => fsImpl.existsSync(path.join(dir, "package.json")));
  return dependencyDir
    ? path.join(dependencyDir, ...parts.slice(packageEnd))
    : path.join(packageDir, source);
}

function hasPackageAssetBuild(packageJson: Record<string, unknown>) {
  const command = readPackageSection(packageJson, "assetScripts").build;
  return typeof command === "string" && command.trim().length > 0;
}

function readPackageGeneratedAssetOutputEntries(packageJson: Record<string, unknown>) {
  const entries = readPackageSection(packageJson, "assetScripts").buildOutputs;
  return Array.isArray(entries) ? entries : [];
}

function isExternalDistPackage(packageJson: Record<string, unknown>) {
  return readPackageSection(packageJson, "build").bundledDist === false;
}

export function discoverStaticExtensionAssets(params: StaticExtensionAssetParams = {}) {
  const rootDir = params.rootDir ?? process.cwd();
  const fsImpl = params.fs ?? fs;
  const includeExternalPlugins = params.includeExternalPlugins ?? false;
  const dockerSelectedPluginIds = parseDockerSelectedPluginBuildIdFilter(params.env ?? process.env);
  const assets: StaticExtensionAsset[] = [];
  for (const { dirName, hasPackageJson, packageJsonPath } of listExtensionPackageDirs(
    rootDir,
    fsImpl,
  )) {
    if (!(hasPackageJson ?? fsImpl.existsSync(packageJsonPath))) {
      continue;
    }
    const packageJson = readJsonFile(packageJsonPath, fsImpl);
    if (
      !includeExternalPlugins &&
      isExternalDistPackage(packageJson) &&
      !dockerSelectedPluginIds?.has(dirName)
    ) {
      continue;
    }
    for (const { source, output } of resolvePackageStaticAssetEntries(packageJson)) {
      assets.push({
        pluginDir: dirName,
        src: toPosixPath(path.posix.join("extensions", dirName, source)),
        dest: toPosixPath(path.posix.join("dist", "extensions", dirName, output)),
      });
    }
  }
  return assets.toSorted((left, right) => left.dest.localeCompare(right.dest));
}

function discoverStaticExtensionRuntimeOverlayAssets(params: StaticExtensionAssetParams = {}) {
  const rootDir = params.rootDir ?? process.cwd();
  const fsImpl = params.fs ?? fs;
  const assetsByDest = new Map<string, StaticExtensionAsset>();
  for (const asset of params.assets ??
    discoverStaticExtensionAssets({ rootDir, fs: fsImpl, env: params.env })) {
    assetsByDest.set(asset.dest, asset);
  }
  for (const { dirName, packageJsonPath } of listFilesystemExtensionPackageDirs(
    rootDir,
    fsImpl,
    true,
  )) {
    if (!fsImpl.existsSync(packageJsonPath)) {
      continue;
    }
    const packageJson = readJsonFile(packageJsonPath, fsImpl);
    for (const entry of readPackageStaticAssetEntries(packageJson)) {
      const output = normalizePackageRelativePath(entry?.output);
      if (!output) {
        continue;
      }
      const dest = toPosixPath(path.posix.join("dist", "extensions", dirName, output));
      if (!assetsByDest.has(dest)) {
        assetsByDest.set(dest, { pluginDir: dirName, src: dest, dest });
      }
    }
  }
  return [...assetsByDest.values()].toSorted((left, right) => left.dest.localeCompare(right.dest));
}

export function listPackagedStaticExtensionAssetOutputs(
  params: Pick<StaticExtensionAssetParams, "rootDir" | "fs"> = {},
) {
  const rootDir = params.rootDir ?? process.cwd();
  const fsImpl = params.fs ?? fs;
  return listFilesystemExtensionPackageDirs(rootDir, fsImpl, true)
    .flatMap(({ dirName, packageJsonPath }) => {
      if (!fsImpl.existsSync(packageJsonPath)) {
        return [];
      }
      const packageJson = readJsonFile(packageJsonPath, fsImpl);
      return readPackageStaticAssetEntries(packageJson).map((entry) => {
        const output = normalizePackageRelativePath(entry.output);
        if (!output) {
          throw new Error(
            `extension ${dirName} static asset output must be a package-relative path`,
          );
        }
        return toPosixPath(path.posix.join("dist", "extensions", dirName, output));
      });
    })
    .toSorted((left, right) => left.localeCompare(right));
}

export function listStaticExtensionAssetSources(params: StaticExtensionAssetParams = {}) {
  const assets = params.assets ?? discoverStaticExtensionAssets(params);
  return assets
    .map(({ src }) => src.replace(/\\/g, "/"))
    .toSorted((left, right) => left.localeCompare(right));
}

function listExtensionAssetBuildPaths(
  params: StaticExtensionAssetParams,
  includeStaticInputs: boolean,
) {
  const rootDir = params.rootDir ?? process.cwd();
  const fsImpl = params.fs ?? fs;
  const sources = new Set<string>();
  for (const { dirName, hasPackageJson, packageJsonPath } of listFilesystemExtensionPackageDirs(
    rootDir,
    fsImpl,
  )) {
    if (!(hasPackageJson ?? fsImpl.existsSync(packageJsonPath))) {
      continue;
    }
    const packageJson = readJsonFile(packageJsonPath, fsImpl);
    if (!hasPackageAssetBuild(packageJson)) {
      continue;
    }

    const packageSources = [
      ...(includeStaticInputs
        ? readPackageStaticAssetEntries(packageJson).map((entry) => entry.source)
        : []),
      ...readPackageGeneratedAssetOutputEntries(packageJson),
    ];
    for (const entry of packageSources) {
      const source = normalizePackageRelativePath(entry);
      if (source) {
        sources.add(toPosixPath(path.posix.join("extensions", dirName, source)));
      }
    }
  }
  return [...sources].toSorted((left, right) => left.localeCompare(right));
}

export function listGeneratedExtensionAssetSources(params: StaticExtensionAssetParams = {}) {
  return listExtensionAssetBuildPaths(params, true);
}

// Static inputs stay checkout-owned when transferring an asset hook's generated outputs.
export function listGeneratedExtensionAssetOutputs(params: StaticExtensionAssetParams = {}) {
  return listExtensionAssetBuildPaths(params, false);
}

export function resolveStaticExtensionAssetSource(
  rootDir: string,
  asset: StaticExtensionAsset,
  fsImpl: typeof fs,
) {
  const packageDir = asset.pluginDir ? path.join(rootDir, "extensions", asset.pluginDir) : rootDir;
  return resolvePackageStaticAssetSource(
    packageDir,
    path.relative(packageDir, path.join(rootDir, asset.src)),
    fsImpl,
  );
}

function copyStaticExtensionAssetFiles(
  params: StaticExtensionAssetParams,
  runtimeRoot?: string,
  finalRuntimeRoot = runtimeRoot,
) {
  const rootDir = params.rootDir ?? process.cwd();
  const fsImpl = params.fs ?? fs;
  if (runtimeRoot !== undefined && !fsImpl.existsSync(path.join(runtimeRoot, "extensions"))) {
    return;
  }
  const assets =
    runtimeRoot === undefined
      ? (params.assets ?? discoverStaticExtensionAssets({ rootDir, fs: fsImpl, env: params.env }))
      : discoverStaticExtensionRuntimeOverlayAssets({ ...params, rootDir, fs: fsImpl });
  const warn = params.warn ?? console.warn;
  const buildEntries = fsImpl.existsSync(path.join(rootDir, "extensions"))
    ? collectSourceCheckoutPluginBuildEntries({ cwd: rootDir, env: params.env })
    : [];
  const compiledSources = new Map<string, string>(
    buildEntries.flatMap(({ id, sourceEntries, runtimeExtension }) =>
      sourceEntries.map(
        (entry: string) =>
          [
            path.resolve(rootDir, "extensions", id, entry),
            path.resolve(
              rootDir,
              "dist/extensions",
              id,
              entry.replace(/\.[^.]+$/u, runtimeExtension),
            ),
          ] as const,
      ),
    ),
  );
  for (const asset of assets) {
    const { src, dest } = asset;
    const normalizedDest = toPosixPath(dest);
    if (runtimeRoot !== undefined && !normalizedDest.startsWith("dist/extensions/")) {
      continue;
    }
    const srcPath = resolveStaticExtensionAssetSource(rootDir, asset, fsImpl);
    // Compilation owns executable entries, even when also declared as static assets.
    // Never replace them with source imports.
    const compiledPath = compiledSources.get(path.resolve(srcPath));
    if (
      runtimeRoot !== undefined &&
      compiledPath !== undefined &&
      fsImpl.existsSync(compiledPath)
    ) {
      // Emitted bytes import sibling chunks relative to dist/extensions/<id>/, which the
      // overlay does not mirror. Link to the compiled output so Node loads it by its real path.
      const overlayPath = normalizedDest.slice("dist/".length);
      const destPath = path.join(runtimeRoot, overlayPath);
      const finalDestPath = path.join(finalRuntimeRoot ?? runtimeRoot, overlayPath);
      const target = path.relative(path.dirname(finalDestPath), compiledPath);
      fsImpl.mkdirSync(path.dirname(destPath), { recursive: true });
      const existing = fsImpl.lstatSync(destPath, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink() && fsImpl.readlinkSync(destPath) === target) {
        continue;
      }
      if (existing) {
        fsImpl.rmSync(destPath, { force: true });
      }
      fsImpl.symlinkSync(target, destPath);
      continue;
    }
    const copySourcePath =
      compiledPath ??
      (runtimeRoot !== undefined && !fsImpl.existsSync(srcPath)
        ? path.join(rootDir, dest)
        : srcPath);
    const destPath =
      runtimeRoot === undefined
        ? path.join(rootDir, dest)
        : path.join(runtimeRoot, normalizedDest.slice("dist/".length));
    if (path.resolve(copySourcePath) === path.resolve(destPath)) {
      continue;
    }
    if (fsImpl.existsSync(copySourcePath)) {
      fsImpl.mkdirSync(path.dirname(destPath), { recursive: true });
      if (
        runtimeRoot !== undefined &&
        fsImpl.lstatSync(destPath, { throwIfNoEntry: false })?.isSymbolicLink()
      ) {
        fsImpl.unlinkSync(destPath);
      }
      fsImpl.copyFileSync(copySourcePath, destPath);
    } else {
      warn(`[runtime-postbuild] static asset not found, skipping: ${src}`);
    }
  }
}

export function copyStaticExtensionAssets(params: StaticExtensionAssetParams = {}) {
  copyStaticExtensionAssetFiles(params);
}

export function copyStaticExtensionAssetsToRuntimeOverlay(
  params: StaticExtensionAssetParams & { runtimeRoot?: string; finalRuntimeRoot?: string } = {},
) {
  const runtimeRoot =
    params.runtimeRoot ?? path.join(params.rootDir ?? process.cwd(), "dist-runtime");
  copyStaticExtensionAssetFiles(params, runtimeRoot, params.finalRuntimeRoot ?? runtimeRoot);
}
