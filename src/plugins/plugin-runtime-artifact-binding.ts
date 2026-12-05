import path from "node:path";
import { resolveOpenClawPackageRootSync } from "../infra/openclaw-root.js";
import { isPathInside } from "../infra/path-guards.js";
import { isPluginInPackageBundledRoots } from "./bundled-dir.js";
import type { PluginRuntimeRecovery } from "./loader-types.js";
/** Binds selected artifacts and completed registration to their loaded runtime record. */
import type { OpenClawPackageManifest } from "./manifest.js";
import { pluginCacheRealpathSync } from "./plugin-cache-files.js";
import { getPluginInstance } from "./plugin-instance-scope.js";
import {
  resolvePluginRuntimeArtifactSelection,
  resolvePluginRuntimeExecutionArtifact,
  type PluginRuntimeArtifact,
} from "./plugin-runtime-artifact-selection.js";
import type { PluginRecord } from "./registry-types.js";

const RUNTIME_ARTIFACT_SELECTION = Symbol.for("openclaw.pluginRuntimeArtifactSelection");
type RuntimeArtifactSelection = {
  sourcePreferred: boolean;
  sourceExternal: boolean;
  runtimeEntry: PluginRuntimeArtifact;
  setupEntry?: PluginRuntimeArtifact;
  preferBuiltPluginArtifacts?: boolean;
  runtimeRegistrationComplete: boolean;
  canonicalDistribution: boolean;
};
type ArtifactBoundRecord = PluginRecord & {
  [RUNTIME_ARTIFACT_SELECTION]?: RuntimeArtifactSelection;
};

type RuntimeArtifactSelectionInput = {
  sourcePreferred?: boolean;
  setupSource?: string;
  packageManifest?: OpenClawPackageManifest;
  preferBuiltPluginArtifacts?: boolean;
  rootDir?: string;
  source?: string;
};

function isCanonicalDistribution(
  record: PluginRecord,
  params: RuntimeArtifactSelectionInput & { runtimeEntry: PluginRuntimeArtifact },
): boolean {
  if (
    record.origin !== "bundled" ||
    params.sourcePreferred ||
    params.packageManifest?.build?.bundledDist === false ||
    !params.rootDir ||
    !params.source
  ) {
    return false;
  }
  const resolvedPackageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  const packageRoot = resolvedPackageRoot && pluginCacheRealpathSync(resolvedPackageRoot, true);
  const expectedCompiledRoot = packageRoot && path.join(packageRoot, "dist", "extensions");
  const compiledRoot = expectedCompiledRoot && pluginCacheRealpathSync(expectedCompiledRoot, true);
  if (!compiledRoot || compiledRoot !== expectedCompiledRoot) {
    return false;
  }
  const original = resolvePluginRuntimeExecutionArtifact({
    rootDir: params.rootDir,
    source: params.source,
  });
  const originalRoot = pluginCacheRealpathSync(original.rootDir, true);
  const selectedRoot = pluginCacheRealpathSync(params.runtimeEntry.rootDir, true);
  const originalSource = pluginCacheRealpathSync(original.source, true);
  const selectedSource = pluginCacheRealpathSync(params.runtimeEntry.source, true);
  return Boolean(
    originalRoot &&
    selectedRoot &&
    originalSource &&
    selectedSource &&
    path.dirname(originalRoot) === compiledRoot &&
    originalRoot === selectedRoot &&
    originalSource === selectedSource &&
    isPathInside(selectedRoot, selectedSource),
  );
}

/** Preserve selection inputs on the loaded owner, outside status/protocol serialization. */
export function bindPluginRuntimeArtifactSelection(
  record: PluginRecord,
  params: RuntimeArtifactSelectionInput & {
    runtimeEntry: PluginRuntimeArtifact;
    setupEntry?: PluginRuntimeArtifact;
  },
): RuntimeArtifactSelection {
  const selection = {
    sourcePreferred: params.sourcePreferred === true,
    sourceExternal: params.packageManifest?.build?.bundledDist === false,
    runtimeEntry: params.runtimeEntry,
    setupEntry: params.setupEntry,
    preferBuiltPluginArtifacts: params.preferBuiltPluginArtifacts,
    runtimeRegistrationComplete: false,
    canonicalDistribution: isCanonicalDistribution(record, params),
  };
  Object.defineProperty(record, RUNTIME_ARTIFACT_SELECTION, { value: selection });
  return selection;
}

export function hasCompletedPluginRuntimeRegistration(record: ArtifactBoundRecord): boolean {
  return (
    record.status === "loaded" &&
    record[RUNTIME_ARTIFACT_SELECTION]?.runtimeRegistrationComplete === true
  );
}

export function getPluginRuntimeEntrySource(record: ArtifactBoundRecord): string | undefined {
  return record[RUNTIME_ARTIFACT_SELECTION]?.runtimeEntry.source;
}

/** Sidecars share the selected setup/runtime artifact, not the discovery source tree. */
export function getPluginLoadedEntry(
  record: ArtifactBoundRecord,
): PluginRuntimeArtifact | undefined {
  const selection = record[RUNTIME_ARTIFACT_SELECTION];
  return selection?.runtimeRegistrationComplete
    ? selection.runtimeEntry
    : (selection?.setupEntry ?? selection?.runtimeEntry);
}

/** A bundled origin label alone is not proof of the executable's physical owner. */
export function hasHostDistributedToolEntry(record: PluginRecord): boolean {
  const entry = getPluginLoadedEntry(record);
  const instance = getPluginInstance(record);
  if (!entry || !instance || instance.hasModuleSource(entry.source) === false) {
    return false;
  }
  const rootDir = pluginCacheRealpathSync(entry.rootDir, true);
  const source = pluginCacheRealpathSync(entry.source, true);
  const packageRoot = resolveOpenClawPackageRootSync({ moduleUrl: import.meta.url });
  return Boolean(
    rootDir &&
    source &&
    packageRoot &&
    isPathInside(rootDir, source) &&
    isPluginInPackageBundledRoots({ rootDir, packageRoot, directChild: true }),
  );
}

/** Only the loaded runtime owner can authorize the matching UI-origin distribution. */
export function hasCanonicalPluginDistribution(record: ArtifactBoundRecord): boolean {
  return (
    hasCompletedPluginRuntimeRegistration(record) &&
    record[RUNTIME_ARTIFACT_SELECTION]?.canonicalDistribution === true
  );
}

/** Acquire recovery custody before shutdown revokes the previous runtime's module loader. */
export async function capturePluginRuntimeRecovery(
  record: ArtifactBoundRecord,
): Promise<PluginRuntimeRecovery | undefined> {
  const instance = getPluginInstance(record);
  const selection = record[RUNTIME_ARTIFACT_SELECTION];
  if (!instance || !selection) {
    return undefined;
  }
  return {
    module: await instance.captureModuleLoaderRecovery(),
    runtimeEntry: { ...selection.runtimeEntry },
    ...(selection.setupEntry ? { setupEntry: { ...selection.setupEntry } } : {}),
  };
}

export function matchesPluginRuntimeArtifactSelection(
  record: ArtifactBoundRecord,
  params: RuntimeArtifactSelectionInput & { rootDir: string; source: string },
  preferBuiltPluginArtifacts?: boolean,
): boolean {
  const loaded = record[RUNTIME_ARTIFACT_SELECTION];
  if (
    (loaded?.sourcePreferred === true) !== (params.sourcePreferred === true) ||
    (loaded?.sourceExternal === true) !== (params.packageManifest?.build?.bundledDist === false) ||
    // Bounded reuse keeps an unspecified policy; exact loads compare the full loader key.
    (preferBuiltPluginArtifacts !== undefined &&
      loaded?.preferBuiltPluginArtifacts !== preferBuiltPluginArtifacts)
  ) {
    return false;
  }
  if (!loaded) {
    // Bundle-format records are metadata-only and never select executable artifacts.
    return (
      record.format === "bundle" &&
      record.rootDir === params.rootDir &&
      record.source === params.source
    );
  }
  // Source/build names alone do not prove shared execution. Compare the loader's
  // selected artifacts while retaining the policy that produced this owner.
  const matchesEntry = (
    entry: PluginRuntimeArtifact,
    source: string,
    entryKind: "runtime" | "setup",
  ): boolean => {
    const selected = resolvePluginRuntimeExecutionArtifact(
      resolvePluginRuntimeArtifactSelection({
        ...params,
        source,
        entryKind,
        origin: record.origin,
        preferBuiltPluginArtifacts: loaded.preferBuiltPluginArtifacts === true,
      }),
    );
    return entry.rootDir === selected.rootDir && entry.source === selected.source;
  };
  return (
    matchesEntry(loaded.runtimeEntry, params.source, "runtime") &&
    (!loaded.setupEntry ||
      (params.setupSource !== undefined &&
        matchesEntry(loaded.setupEntry, params.setupSource, "setup")))
  );
}
