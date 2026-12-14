/** Computes a bounded content identity for plugin-owned runtime artifacts. */
import path from "node:path";
import { getStandaloneRuntimeBuild, isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import type { OpenClawPackageBuild } from "./manifest.js";
import { safeRealpathSync } from "./path-safety.js";
import { loadPluginMetadataSnapshot } from "./plugin-metadata-snapshot.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import {
  loadPluginRegistrySnapshot,
  type LoadPluginRegistryParams,
} from "./plugin-registry-snapshot.js";
import {
  fingerprintPluginRuntimeArtifactFiles,
  resolvePluginRuntimeArtifactRoot,
} from "./plugin-runtime-artifact-fingerprint.js";
import { resolvePluginRuntimeArtifact } from "./plugin-runtime-artifact-resolution.js";
import {
  prefersBuiltPluginArtifacts,
  resolvePluginRuntimeArtifactPreference,
} from "./plugin-runtime-artifact-selection.js";
import { getPluginRegistryForContext } from "./runtime/gateway-request-scope.js";
import { getPluginRuntimeLoadContextState } from "./runtime/load-context-state.js";

export type PluginRuntimeArtifactIdentitySource = Readonly<{
  pluginId: string;
  origin: PluginOrigin;
  rootDir: string;
  source?: string;
  packageBuild?: OpenClawPackageBuild;
  sourcePreferred?: true;
}>;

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
  const rootRealPath = resolvePluginRuntimeArtifactRoot(record.pluginId, runtimeArtifact.rootDir);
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
  return fingerprintPluginRuntimeArtifactFiles({
    pluginId: record.pluginId,
    rootRealPath,
    sourceRelativePath,
    // Embedded code belongs to the executing image, not its pruned disk alias.
    embeddedImage: imageBuild?.build
      ? JSON.stringify([imageBuild.build.id, imageBuild.mode, imageBuild.build.flavor])
      : undefined,
  });
}
