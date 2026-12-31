import path from "node:path";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import {
  resolveGitReleasePrefix,
  resolveServingGitReleasePrefix,
} from "../infra/git-release-paths.js";
import { parseLegacyBundledPluginPath } from "./bundled-load-path-aliases.js";
import type { BundledPluginSource } from "./bundled-sources.js";
import { isPluginNpmProjectDir, resolveDefaultPluginNpmDir } from "./install-paths.js";
import { resolveRetainedManagedNpmInstallPackageInfo } from "./managed-npm-retention.js";

// Only the serving slot establishes ownership. An arbitrary checkout can also have extensions/.
export function managedGitBundle(source: BundledPluginSource, env: NodeJS.ProcessEnv) {
  const current = parseLegacyBundledPluginPath(source.localPath);
  if (!current || path.basename(current.bundledLeaf) !== current.bundledLeaf) return;
  const prefix = resolveServingGitReleasePrefix(current.packageRoot);
  if (!prefix || prefix !== resolveGitReleasePrefix(env)) return;

  const releases = path.join(prefix, "releases");
  const leaf = current.bundledLeaf;
  function matches(candidate: string) {
    const release = path.relative(releases, candidate).split(path.sep)[0];
    return (
      !!release &&
      !release.startsWith(".") &&
      candidate === path.join(releases, release, "openclaw", "extensions", leaf)
    );
  }

  function owns(record: PluginInstallRecord) {
    if (!source.npmSpec || record.spec !== source.npmSpec) return false;
    if (record.source === "path") {
      return (
        !!record.sourcePath &&
        record.sourcePath === record.installPath &&
        matches(record.sourcePath)
      );
    }
    if (record.source !== "npm" || !record.installPath) return false;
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
  return { matches, owns };
}
