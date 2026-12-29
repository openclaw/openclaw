import { lstat, readFile, realpath } from "node:fs/promises";
import path from "node:path";
import { resolveStateDir } from "../config/paths.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import { hasErrnoCode } from "../infra/errno.js";
import { templatePluginArchiveSource } from "../templates/plugin-archive.js";
import { PLUGIN_ARTIFACT_IMPORT_DIR, resolvePluginInstallDir } from "./install-paths.js";
import type { PackageInstallCommonParams } from "./install-types.js";
import { loadPluginManifest } from "./manifest.js";
import { userPathsEqual } from "./update-config.js";
import type { UpdateInstalledPluginsParams } from "./update-source.js";

export type LocalPluginUpdate = {
  path: string;
  integrity?: string;
  installPolicyRequest?: PackageInstallCommonParams["installPolicyRequest"];
  reviewIntegrity?: (
    review: UpdateInstalledPluginsParams["onIntegrityDrift"],
    dryRun: boolean,
  ) => Promise<void>;
};

export async function prepareLocalPluginUpdate(params: {
  pluginId: string;
  record: PluginInstallRecord;
  installPath: string;
  currentVersion?: string;
  specOverride?: string;
  resources: AsyncDisposableStack;
}): Promise<LocalPluginUpdate | { skip: string }> {
  const { pluginId, record, installPath, currentVersion } = params;
  const source = record.sourcePath;
  const template =
    record.source === "archive" && /^sha256:[a-f0-9]{64}$/u.test(record.integrity ?? "");
  if (
    !source ||
    !path.isAbsolute(source) ||
    !record.installPath ||
    !userPathsEqual(installPath, resolvePluginInstallDir(pluginId)) ||
    userPathsEqual(
      path.dirname(source),
      path.join(resolveStateDir(), PLUGIN_ARTIFACT_IMPORT_DIR),
    ) ||
    (record.integrity && !template) ||
    record.spec ||
    params.specOverride
  ) {
    return { skip: `Review the recorded source and pins for "${pluginId}" before replacing it.` };
  }
  const stat = await lstat(source).catch((err: unknown) => {
    if (hasErrnoCode(err, "ENOENT")) {
      return undefined;
    }
    throw err;
  });
  if (!stat) {
    return { skip: `Skipping "${pluginId}" (local source is missing).` };
  }
  const manifest = loadPluginManifest(installPath);
  if (
    !(await lstat(installPath)).isDirectory() ||
    !manifest.ok ||
    manifest.manifest.id !== pluginId ||
    !currentVersion ||
    (record.version && record.version !== currentVersion) ||
    (record.source === "path" || template ? !stat.isDirectory() : !stat.isFile()) ||
    (await realpath(source)) === (await realpath(installPath))
  ) {
    return {
      skip: `Expected an existing managed copy of "${pluginId}" and its original ${record.source} source. Review the installation.`,
    };
  }
  if (!template || !record.integrity) {
    return { path: source };
  }
  const { snapshotTemplateDependencyDirectory, materializeTemplateDependencyDirectory } =
    await import("../templates/dependency-directory.js");
  const { digestTemplateBytes } = await import("../templates/digest.js");
  const selection = { rootDir: path.dirname(source), path: path.basename(source) };
  const snapshot = await snapshotTemplateDependencyDirectory(selection);
  const prepared = params.resources.use(
    await materializeTemplateDependencyDirectory({ ...selection, snapshot }),
  );
  const archive = await prepared.createArchive();
  const integrity = digestTemplateBytes(await readFile(archive));
  const expectedIntegrity = record.integrity;
  return {
    path: archive,
    integrity,
    installPolicyRequest: {
      kind: "plugin-archive",
      source: templatePluginArchiveSource,
      requestedSpecifier: source,
    },
    reviewIntegrity: async (review, dryRun) => {
      if (integrity === expectedIntegrity) {
        return;
      }
      const approved = await review?.({
        pluginId,
        spec: source,
        expectedIntegrity,
        actualIntegrity: integrity,
        dryRun,
      });
      if (!dryRun && !approved) {
        throw new Error(
          `Owner approval required for the changed Template plugin archive for "${pluginId}".`,
        );
      }
    },
  };
}
