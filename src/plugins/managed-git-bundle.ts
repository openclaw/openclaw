import path from "node:path";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import {
  resolveGitReleasePrefix,
  resolveServingGitReleasePrefix,
} from "../infra/git-release-paths.js";
import {
  PACKAGE_RELEASES_DIR,
  packageReleaseGlobalRoot,
} from "../infra/package-release-slot-path.js";
import { realpathViaExistingPrefixSync } from "../infra/path-containment.js";
import { parseLegacyBundledPluginPath } from "./bundled-load-path-aliases.js";
import type { BundledPluginSource } from "./bundled-sources.js";
import { isPluginNpmProjectDir, resolveDefaultPluginNpmDir } from "./install-paths.js";
import { resolveRetainedManagedNpmInstallPackageInfo } from "./managed-npm-retention.js";

export function managedGitBundle(source: BundledPluginSource, env: NodeJS.ProcessEnv) {
  const current = parseLegacyBundledPluginPath(source.localPath);
  if (!current || path.basename(current.bundledLeaf) !== current.bundledLeaf) {
    return;
  }
  const root = realpathViaExistingPrefixSync(current.packageRoot);
  if (!root) {
    return;
  }
  const prefix = resolveServingGitReleasePrefix(root);
  const configured = resolveGitReleasePrefix(env);
  if (!prefix || prefix !== realpathViaExistingPrefixSync(configured)) {
    return;
  }

  const releases = path.join(prefix, PACKAGE_RELEASES_DIR);
  const alias = path.join(configured, PACKAGE_RELEASES_DIR);
  const leaf = current.bundledLeaf;
  function matches(candidate: string) {
    if (!path.isAbsolute(candidate)) {
      return false;
    }
    const base = candidate.startsWith(alias + path.sep) ? alias : releases;
    const relative = path.relative(base, candidate);
    const release = relative.split(path.sep)[0];
    if (!release || release.startsWith(".") || candidate !== path.join(base, relative)) {
      return false;
    }
    const expected = path.join(releases, relative);
    const dir = path.join(releases, release);
    return (
      (expected === path.join(dir, "openclaw", "extensions", leaf) ||
        expected === path.join(packageReleaseGlobalRoot(dir), "openclaw", "extensions", leaf)) &&
      realpathViaExistingPrefixSync(candidate) === expected
    );
  }

  function owns(record: PluginInstallRecord) {
    if (!source.npmSpec || record.spec !== source.npmSpec) {
      return false;
    }
    if (record.source === "path") {
      return (
        typeof record.sourcePath === "string" &&
        record.sourcePath === record.installPath &&
        matches(record.sourcePath)
      );
    }
    if (record.source !== "npm" || !record.installPath) {
      return false;
    }
    const info = resolveRetainedManagedNpmInstallPackageInfo(record.installPath);
    return (
      info?.packageName === source.npmSpec &&
      isPluginNpmProjectDir({
        packageName: info.packageName,
        projectDir: info.projectRoot,
        npmDir: resolveDefaultPluginNpmDir(env),
      })
    );
  }
  function supersedes(previous: PluginInstallRecord, candidate: PluginInstallRecord) {
    return (
      previous.source === "path" &&
      owns(previous) &&
      candidate.source === "npm" &&
      candidate.resolvedName === source.npmSpec &&
      Boolean(candidate.installPath) &&
      owns({ ...candidate, spec: source.npmSpec })
    );
  }
  return { matches, owns, supersedes };
}
