// Copies bundled plugin metadata into generated runtime locations.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { openRootFileSync, readFileDescriptorBoundedSync } from "@openclaw/fs-safe/advanced";
import { SESSION_ICON_SVG_MAX_BYTES } from "../packages/gateway-protocol/src/session-agent-status.ts";
import { MAX_THEME_DEFINITION_BYTES } from "../packages/gateway-protocol/src/theme.ts";
import { loadPluginControlUiDeclaration } from "../src/plugins/control-ui-build-manifest.ts";
import { createPluginCache, withPluginCache } from "../src/plugins/plugin-cache.ts";
import {
  isPluginActivityToolName,
  MAX_PLUGIN_ACTIVITY_TOOL_ICONS,
  PLUGIN_ACTIVITY_ICON_PATH,
  PLUGIN_ACTIVITY_ICON_MAX_BYTES,
  PLUGIN_TOOL_ACTIVITY_ICON_DIR,
  PORTABLE_PLUGIN_ICON_PATH,
} from "../src/plugins/portable-icon-paths.ts";
import {
  collectSourceCheckoutPluginBuildEntries,
  mapPluginCatalogEntries,
} from "./lib/bundled-plugin-build-entries.mjs";
import { linkSourcePluginDependencies } from "./lib/bundled-plugin-dependency-links.mjs";
import { ensureOpenClawExtensionAlias } from "./lib/bundled-plugin-sdk-alias.mjs";
import { assertRealOutputRoot } from "./lib/output-root-guard.mjs";
import {
  mergeGeneratedChannelConfigs,
  readGeneratedBundledChannelConfigs,
  resolvePluginRuntimeChannelMetadata,
} from "./lib/plugin-npm-package-manifest.mts";
import { collectPluginThemeAssetPaths } from "./lib/plugin-theme-assets.mts";
import { isRecord } from "./lib/record-shared.mjs";
import {
  removeFileIfExists,
  removePathIfExists,
  writeTextFileIfChanged,
} from "./runtime-postbuild-shared.mjs";

const GENERATED_BUNDLED_SKILLS_DIR = "bundled-skills";
const TRANSIENT_COPY_ERROR_CODES = new Set(["EEXIST", "ENOENT", "ENOTEMPTY", "EBUSY"]);
const COPY_RETRY_DELAYS_MS = [10, 25, 50];

type CopyMetadataParams = {
  cwd?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  /** Additive preparation: leave every unselected distribution untouched. */
  pluginIds?: ReadonlySet<string>;
};
type SkillPathParams = {
  distPluginDir: string;
  manifest: Record<string, unknown>;
  pluginDir: string;
  repoRoot: string;
};

function rewritePackageExtensions(entries: unknown, extension: string): string[] | undefined {
  if (!Array.isArray(entries)) {
    return undefined;
  }

  return entries
    .map((entry) => rewritePackageEntry(entry, extension))
    .filter((entry) => entry !== undefined);
}

function rewritePackageEntry(entry: unknown, extension: string): string | undefined {
  if (typeof entry !== "string" || entry.trim().length === 0) {
    return undefined;
  }
  const normalized = entry.replace(/^\.\//, "");
  const rewritten = normalized.replace(/\.[^.]+$/u, extension);
  return `./${rewritten}`;
}

function rewritePackageExportTargets(value: unknown, extension: string, types = false): unknown {
  if (typeof value === "string") {
    return !types && /(?<!\.d)\.[cm]?tsx?$/u.test(value)
      ? rewritePackageEntry(value, extension)
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((target) => rewritePackageExportTargets(target, extension, types));
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([condition, target]) => [
        condition,
        rewritePackageExportTargets(
          target,
          extension,
          types || condition === "types" || condition.startsWith("types@"),
        ),
      ]),
    );
  }
  return value;
}

function ensurePathInsideRoot(rootDir: string, rawPath: string): string {
  const resolved = path.resolve(rootDir, rawPath);
  const relative = path.relative(rootDir, resolved);
  if (
    relative === "" ||
    relative === "." ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  ) {
    return resolved;
  }
  throw new Error(`path escapes plugin root: ${rawPath}`);
}

function assertRealOutputParents(targetPath: string, rootDir: string): void {
  const stopAt = path.dirname(path.resolve(rootDir));
  let directory = path.dirname(path.resolve(targetPath));
  while (directory !== stopAt) {
    assertRealOutputRoot(directory);
    directory = path.dirname(directory);
  }
}

function normalizeManifestRelativePath(rawPath: string): string {
  return rawPath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function resolveDeclaredSkillSourcePath(params: {
  pluginDir: string;
  rawPath: string;
  repoRoot: string;
}): string {
  const normalized = normalizeManifestRelativePath(params.rawPath);
  const pluginLocalPath = ensurePathInsideRoot(params.pluginDir, normalized);
  if (fs.existsSync(pluginLocalPath)) {
    return pluginLocalPath;
  }
  if (!/^node_modules(?:\/|$)/u.test(normalized)) {
    return pluginLocalPath;
  }
  return ensurePathInsideRoot(params.repoRoot, normalized);
}

function resolveBundledSkillTarget(rawPath: string) {
  const normalized = normalizeManifestRelativePath(rawPath);
  if (/^node_modules(?:\/|$)/u.test(normalized)) {
    // Bundled dist/plugin roots must not publish nested node_modules trees. Relocate
    // dependency-backed skill assets into a dist-owned directory and rewrite the manifest.
    const trimmed = normalized.replace(/^node_modules\/?/u, "");
    if (!trimmed) {
      throw new Error(`node_modules skill path must point to a package: ${rawPath}`);
    }
    const bundledRelativePath = `${GENERATED_BUNDLED_SKILLS_DIR}/${trimmed}`;
    return {
      manifestPath: `./${bundledRelativePath}`,
      outputPath: bundledRelativePath,
    };
  }
  return {
    manifestPath: rawPath,
    outputPath: normalized,
  };
}

function isTransientCopyError(error: unknown): boolean {
  return (
    isRecord(error) && typeof error.code === "string" && TRANSIENT_COPY_ERROR_CODES.has(error.code)
  );
}

function sleepSync(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) {
    return;
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function copySkillPathWithRetry(params: {
  copyOptions: fs.CopySyncOptions;
  sourcePath: string;
  targetPath: string;
}): void {
  const maxAttempts = COPY_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      removePathIfExists(params.targetPath);
      fs.mkdirSync(path.dirname(params.targetPath), { recursive: true });
      fs.cpSync(params.sourcePath, params.targetPath, params.copyOptions);
      return;
    } catch (error) {
      if (!isTransientCopyError(error) || attempt === maxAttempts - 1) {
        throw error;
      }
      sleepSync(COPY_RETRY_DELAYS_MS[attempt] ?? 0);
    }
  }
}

function copyDeclaredPluginSkillPaths(params: SkillPathParams): string[] {
  const skills = Array.isArray(params.manifest.skills) ? params.manifest.skills : [];
  const pluginId =
    typeof params.manifest.id === "string" ? params.manifest.id : path.basename(params.pluginDir);
  const copiedSkills: string[] = [];
  for (const raw of skills) {
    if (typeof raw !== "string" || raw.trim().length === 0) {
      continue;
    }
    const sourcePath = resolveDeclaredSkillSourcePath({
      rawPath: raw,
      pluginDir: params.pluginDir,
      repoRoot: params.repoRoot,
    });
    const target = resolveBundledSkillTarget(raw);
    if (!fs.existsSync(sourcePath)) {
      // Some Docker/lightweight builds intentionally omit optional plugin-local
      // dependencies. Only advertise skill paths that were actually bundled.
      console.warn(
        `[bundled-plugin-metadata] skipping missing skill path ${sourcePath} (plugin ${pluginId})`,
      );
      continue;
    }
    const targetPath = ensurePathInsideRoot(params.distPluginDir, target.outputPath);
    assertRealOutputParents(targetPath, params.distPluginDir);
    const shouldExcludeNestedNodeModules = /^node_modules(?:\/|$)/u.test(
      normalizeManifestRelativePath(raw),
    );
    if (shouldExcludeNestedNodeModules) {
      removePathIfExists(
        ensurePathInsideRoot(params.distPluginDir, normalizeManifestRelativePath(raw)),
      );
    }
    copySkillPathWithRetry({
      sourcePath,
      targetPath,
      copyOptions: {
        dereference: true,
        force: true,
        recursive: true,
        filter: (candidatePath: string) => {
          if (!shouldExcludeNestedNodeModules || candidatePath === sourcePath) {
            return true;
          }
          const relativeCandidate = path.relative(sourcePath, candidatePath).replaceAll("\\", "/");
          return !relativeCandidate.split("/").includes("node_modules");
        },
      },
    });
    copiedSkills.push(target.manifestPath);
  }
  return copiedSkills;
}

function copyPresentationAsset(
  pluginDir: string,
  distPluginDir: string,
  relativePath: string,
): void {
  const source = path.join(pluginDir, relativePath);
  const target = path.join(distPluginDir, relativePath);
  assertRealOutputParents(target, distPluginDir);
  let sourceIsFile = false;
  try {
    sourceIsFile = fs.lstatSync(source).isFile();
  } catch {
    // Missing or unreadable presentation assets must not invalidate the plugin package.
  }
  if (!sourceIsFile) {
    removePathIfExists(target);
    return;
  }
  removePathIfExists(target);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.copyFileSync(source, target);
}

function copyPluginIcons(pluginDir: string, distPluginDir: string): void {
  copyPresentationAsset(pluginDir, distPluginDir, PORTABLE_PLUGIN_ICON_PATH);
  copyPresentationAsset(pluginDir, distPluginDir, PLUGIN_ACTIVITY_ICON_PATH);
  const sourceDir = path.join(pluginDir, PLUGIN_TOOL_ACTIVITY_ICON_DIR);
  removePathIfExists(path.join(distPluginDir, PLUGIN_TOOL_ACTIVITY_ICON_DIR));
  let entries: fs.Dirent[];
  try {
    if (!fs.lstatSync(sourceDir).isDirectory()) {
      return;
    }
    entries = fs.readdirSync(sourceDir, { withFileTypes: true });
  } catch {
    return;
  }
  if (entries.length > MAX_PLUGIN_ACTIVITY_TOOL_ICONS) {
    return;
  }
  const toolIcons = entries
    .filter(
      (entry) =>
        entry.isFile() &&
        entry.name.endsWith(".svg") &&
        isPluginActivityToolName(entry.name.slice(0, -4)),
    )
    .map((entry) => entry.name)
    .toSorted();
  for (const fileName of toolIcons) {
    copyPresentationAsset(
      pluginDir,
      distPluginDir,
      path.join(PLUGIN_TOOL_ACTIVITY_ICON_DIR, fileName),
    );
  }
}

/**
 * Copies bundled plugin metadata and package extension files.
 */
export function copyBundledPluginMetadata(params: CopyMetadataParams = {}): void {
  // Publication observes completed build hooks, independently of an earlier inventory.
  withPluginCache(createPluginCache(), () => copyMetadata(params));
}

function copyMetadata(params: CopyMetadataParams): void {
  const repoRoot = params.cwd ?? params.repoRoot ?? process.cwd();
  const env = params.env ?? process.env;
  const extensionsRoot = path.join(repoRoot, "extensions");
  const distExtensionsRoot = path.join(repoRoot, "dist", "extensions");
  if (!fs.existsSync(extensionsRoot)) {
    return;
  }
  // Fail closed before any dist/extensions removal: a symlinked dist root
  // would redirect recursive deletes into the link target.
  assertRealOutputRoot(path.join(repoRoot, "dist"));
  assertRealOutputRoot(distExtensionsRoot);
  ensureOpenClawExtensionAlias({ repoRoot, distExtensionsRoot });

  const buildEntries = new Map(
    collectSourceCheckoutPluginBuildEntries({ cwd: repoRoot, env }).map((entry) => [
      entry.id,
      entry,
    ]),
  );
  const generatedChannelConfigsByPlugin = readGeneratedBundledChannelConfigs(repoRoot);
  const sourcePluginDirs = new Set<string>(["node_modules"]);
  for (const dirent of fs.readdirSync(extensionsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory() || (params.pluginIds && !params.pluginIds.has(dirent.name))) {
      continue;
    }

    const pluginDir = path.join(extensionsRoot, dirent.name);
    const manifestPath = path.join(pluginDir, "openclaw.plugin.json");
    const distPluginDir = path.join(distExtensionsRoot, dirent.name);
    assertRealOutputRoot(distPluginDir);
    const packageJsonPath = path.join(pluginDir, "package.json");
    const parsedPackageJson: unknown = fs.existsSync(packageJsonPath)
      ? JSON.parse(fs.readFileSync(packageJsonPath, "utf8"))
      : undefined;
    const packageJson = isRecord(parsedPackageJson) ? parsedPackageJson : undefined;
    const buildEntry = buildEntries.get(dirent.name);
    if (!buildEntry) {
      removePathIfExists(distPluginDir);
      continue;
    }
    const distNodeModules = path.join(distPluginDir, "node_modules");
    // Remove only dist-owned entries, including an old directory link itself,
    // before skill cleanup or an isolated/unified profile transition.
    fs.rmSync(distNodeModules, { recursive: true, force: true });

    sourcePluginDirs.add(dirent.name);
    copyPresentationAsset(pluginDir, distPluginDir, "README.md");

    const distManifestPath = path.join(distPluginDir, "openclaw.plugin.json");
    const distPackageJsonPath = path.join(distPluginDir, "package.json");
    assertRealOutputRoot(distManifestPath);
    assertRealOutputRoot(distPackageJsonPath);

    if (fs.existsSync(manifestPath)) {
      const manifest: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      if (!isRecord(manifest)) {
        throw new Error(`invalid plugin manifest: ${manifestPath}`);
      }
      const pluginId = typeof manifest.id === "string" ? manifest.id : undefined;
      const controlUi = loadPluginControlUiDeclaration({
        rootDir: pluginDir,
        controlUi: manifest.controlUi,
        channels: manifest.channels,
        pluginId,
        rejectHardlinks: false,
      });
      if (!controlUi.ok) {
        throw new Error(`${manifestPath}: ${controlUi.error}`);
      }
      const mergedManifest = mergeGeneratedChannelConfigs(
        mapPluginCatalogEntries(
          { ...manifest, ...(controlUi.value ? { controlUi: controlUi.value } : {}) },
          (entry: string) => rewritePackageEntry(entry, buildEntry.runtimeExtension),
        ),
        pluginId ? generatedChannelConfigsByPlugin.get(pluginId) : undefined,
      );
      // Generated skill assets live under a dedicated dist-owned directory.
      removePathIfExists(path.join(distPluginDir, GENERATED_BUNDLED_SKILLS_DIR));
      const copiedSkills = copyDeclaredPluginSkillPaths({
        manifest: mergedManifest,
        pluginDir,
        distPluginDir,
        repoRoot,
      });
      const bundledManifest = Array.isArray(mergedManifest.skills)
        ? { ...mergedManifest, skills: copiedSkills }
        : mergedManifest;
      writeTextFileIfChanged(distManifestPath, `${JSON.stringify(bundledManifest, null, 2)}\n`);
      copyPluginIcons(pluginDir, distPluginDir);
      const pluginRoot = fs.realpathSync(pluginDir);
      const presentationAssets = new Set(collectPluginThemeAssetPaths(bundledManifest));
      const controlUiIcons = new Set(
        [controlUi.value?.panelIcon, controlUi.value?.navigationIcon].filter(
          (icon): icon is string => Boolean(icon),
        ),
      );
      for (const icon of controlUiIcons) {
        presentationAssets.add(icon);
      }
      for (const relativePath of presentationAssets) {
        const maxBytes = controlUiIcons.has(relativePath)
          ? SESSION_ICON_SVG_MAX_BYTES
          : relativePath.toLowerCase().endsWith(".svg")
            ? PLUGIN_ACTIVITY_ICON_MAX_BYTES
            : MAX_THEME_DEFINITION_BYTES * 4;
        const file = openRootFileSync({
          absolutePath: path.resolve(pluginRoot, relativePath),
          rootPath: pluginRoot,
          rootRealPath: pluginRoot,
          boundaryLabel: "plugin root",
          rejectHardlinks: false,
          maxBytes,
        });
        let contents: Buffer | undefined;
        if (file.ok) {
          try {
            contents = readFileDescriptorBoundedSync(file.fd, maxBytes);
          } catch {
            // Unreadable presentation assets must not invalidate the plugin package.
          } finally {
            fs.closeSync(file.fd);
          }
        }
        const target = path.join(distPluginDir, relativePath);
        // Declared paths are relative; reject generated directory links as well.
        assertRealOutputParents(target, distPluginDir);
        removePathIfExists(target);
        if (contents) {
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, contents);
        }
      }
    } else {
      removeFileIfExists(distManifestPath);
      assertRealOutputParents(path.join(distPluginDir, PORTABLE_PLUGIN_ICON_PATH), distPluginDir);
      removeFileIfExists(path.join(distPluginDir, PORTABLE_PLUGIN_ICON_PATH));
      removePathIfExists(path.join(distPluginDir, PLUGIN_ACTIVITY_ICON_PATH));
      removePathIfExists(path.join(distPluginDir, PLUGIN_TOOL_ACTIVITY_ICON_DIR));
    }

    if (!fs.existsSync(packageJsonPath)) {
      removeFileIfExists(distPackageJsonPath);
      continue;
    }
    if (packageJson && isRecord(packageJson.openclaw)) {
      const extension = buildEntry.runtimeExtension;
      const channel = resolvePluginRuntimeChannelMetadata(packageJson.openclaw.channel, {
        pluginDir: dirent.name,
        runtimeBuildOutputs: rewritePackageExtensions(buildEntry.sourceEntries, extension) ?? [],
        runtimeRoot: ".",
      });
      packageJson.openclaw = {
        ...packageJson.openclaw,
        ...(channel ? { channel } : {}),
        extensions: rewritePackageExtensions(packageJson.openclaw.extensions, extension),
        ...(typeof packageJson.openclaw.setupEntry === "string"
          ? { setupEntry: rewritePackageEntry(packageJson.openclaw.setupEntry, extension) }
          : {}),
      };
    }

    if (packageJson && packageJson.exports !== undefined) {
      packageJson.exports = rewritePackageExportTargets(
        packageJson.exports,
        buildEntry.runtimeExtension,
      );
    }
    writeTextFileIfChanged(distPackageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`);
    if (buildEntry.isolated) {
      linkSourcePluginDependencies(pluginDir, distNodeModules);
    }
  }

  if (params.pluginIds || !fs.existsSync(distExtensionsRoot)) {
    return;
  }

  for (const dirent of fs.readdirSync(distExtensionsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory() || sourcePluginDirs.has(dirent.name)) {
      continue;
    }
    const distPluginDir = path.join(distExtensionsRoot, dirent.name);
    removePathIfExists(distPluginDir);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  copyBundledPluginMetadata();
}
