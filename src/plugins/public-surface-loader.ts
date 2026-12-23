import {
  MissingPublicSurfaceError,
  loadFacadeModuleAtLocationSync,
  resolveBundledPublicSurfaceLocation,
  type FacadeModuleLocation,
} from "../plugin-sdk/facade-loader.js";
import { shouldRejectHardlinkedPluginFiles } from "./hardlink-policy.js";
import type { PluginManifestRecord } from "./manifest-registry.js";
import {
  getCachedPluginModuleLoader,
  loadPluginPublicSurfaceModuleSync,
} from "./plugin-module-loader-cache.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import {
  resolvePluginRootPublicSurfaceLocation,
  resolveRetainedDoctorPath,
} from "./public-surface-runtime.js";

export function loadValidatedPublicSurfaceModule(params: {
  modulePath: string;
  boundaryRoot: string;
  surfaceLabel: string;
  origin: PluginOrigin;
  pluginId?: string;
  capturedSource?: true;
  useRuntimeRecord?: boolean;
}): object {
  const boundary = {
    boundaryLabel: "plugin root",
    rejectHardlinks: shouldRejectHardlinkedPluginFiles({
      origin: params.origin,
      rootDir: params.boundaryRoot,
    }),
  };
  if (params.capturedSource) {
    return loadPluginPublicSurfaceModuleSync({
      ...params,
      ...boundary,
      loadModule: (modulePath) =>
        getCachedPluginModuleLoader({
          modulePath,
          importerUrl: import.meta.url,
          preferBuiltDist: true,
          loaderFilename: import.meta.url,
        })(modulePath),
    });
  }
  return loadFacadeModuleAtLocationSync({
    location: params,
    surfaceLabel: params.surfaceLabel,
    pluginId: params.pluginId,
    boundary,
  });
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Dynamic public artifact loaders use caller-supplied module surface types.
export function loadBundledPluginPublicArtifactModuleSync<T extends object>(params: {
  dirName: string;
  artifactBasename: string;
}): T {
  const loaded = loadBundledPluginPublicArtifactModuleFromCandidatesSync<T>({
    ...params,
    artifactCandidates: [params.artifactBasename],
  });
  if (!loaded) {
    throw new MissingPublicSurfaceError(
      `Unable to resolve bundled plugin public surface ${params.dirName}/${params.artifactBasename}`,
    );
  }
  return loaded;
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Dynamic public artifact loaders use caller-supplied module surface types.
export function loadPluginPublicArtifactModuleSync<T extends object>(params: {
  pluginRoot: string;
  artifactBasename: string;
  origin?: "bundled" | "global";
}): T {
  const location = resolvePluginRootPublicSurfaceLocation(params);
  if (!location) {
    throw new MissingPublicSurfaceError(
      `Unable to resolve plugin public surface ${params.pluginRoot}/${params.artifactBasename}`,
    );
  }
  return loadValidatedPublicSurfaceModule({
    ...location,
    surfaceLabel: `plugin public surface ${params.artifactBasename}`,
    origin: params.origin ?? "global",
  }) as T;
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Dynamic public artifact loaders use caller-supplied module surface types.
export function loadBundledPluginPublicArtifactModuleFromCandidatesSync<T extends object>(params: {
  dirName: string;
  artifactCandidates: readonly string[];
  env?: NodeJS.ProcessEnv;
  owner?: Pick<PluginManifestRecord, "id" | "rootDir" | "source" | "origin">;
  retainedAt?: string;
  independent?: boolean;
}): T | null {
  for (const artifactBasename of params.artifactCandidates) {
    let location: FacadeModuleLocation | null;
    if (params.retainedAt) {
      const modulePath = resolveRetainedDoctorPath({
        rootDir: params.retainedAt,
        dirName: params.dirName,
        artifactBasename,
      });
      location = modulePath
        ? { modulePath, boundaryRoot: params.retainedAt, origin: "bundled" }
        : null;
    } else if (params.owner) {
      const resolved = resolvePluginRootPublicSurfaceLocation({
        pluginRoot: params.owner.rootDir,
        pluginId: params.owner.id,
        entrySource: params.owner.source,
        artifactBasename,
        origin: params.owner.origin,
        ...(params.independent ? { useRuntimeRecord: false } : {}),
      });
      location = resolved
        ? {
            ...resolved,
            pluginId: params.owner.id,
            origin: params.owner.origin,
            ...(params.independent ? { useRuntimeRecord: false } : {}),
          }
        : null;
    } else {
      location = resolveBundledPublicSurfaceLocation({
        dirName: params.dirName,
        artifactBasename,
        env: params.env,
        preferSource: false,
      });
    }
    if (location) {
      return loadValidatedPublicSurfaceModule({
        ...location,
        surfaceLabel: `bundled plugin public surface ${params.dirName}/${artifactBasename}`,
        origin: location.origin ?? "bundled",
      }) as T;
    }
  }
  return null;
}
