import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveBundledPluginsDir } from "../plugins/bundled-dir.js";
import { shouldRejectHardlinkedPluginFiles } from "../plugins/hardlink-policy.js";
import {
  getPluginCacheRoot,
  getPluginCacheSource,
  resetPluginCache,
} from "../plugins/plugin-cache.js";
import { getPluginInstance, getPluginValueInstance } from "../plugins/plugin-instance-scope.js";
import {
  getCachedPluginModuleLoader,
  loadPluginPublicSurfaceModuleSync,
} from "../plugins/plugin-module-loader-cache.js";
import { getPluginRegistryForContext } from "../plugins/runtime/gateway-request-scope.js";
import { resolveLoaderPackageRoot } from "../plugins/sdk-alias.js";
import {
  createFacadeResolutionKey,
  resolveBundledFacadeModuleLocation,
  resolveRuntimeFacadeModuleLocation,
  type BundledPluginPublicSurfaceParams,
  type FacadeModuleLocationLike,
} from "./facade-resolution-shared.js";

export class MissingPublicSurfaceError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "MissingPublicSurfaceError";
  }
}

const CURRENT_MODULE_PATH = fileURLToPath(import.meta.url);

const loadedFacadePluginIds = new Set<string>();
function getOpenClawPackageRoot() {
  return (
    resolveLoaderPackageRoot({
      modulePath: fileURLToPath(import.meta.url),
      moduleUrl: import.meta.url,
    }) ?? fileURLToPath(new URL("../..", import.meta.url))
  );
}

export function resolveBundledPublicSurfaceLocation(
  params: BundledPluginPublicSurfaceParams & { preferSource?: boolean },
): FacadeModuleLocation | null {
  const runtime = resolveRuntimeFacadeModuleLocation(params);
  if (runtime !== undefined) {
    return runtime;
  }
  const bundledPluginsDir = resolveBundledPluginsDir(params.env ?? process.env);
  const key = `facade:${params.preferSource ?? "auto"}:${createFacadeResolutionKey({ ...params, bundledPluginsDir })}`;
  const artifacts = getPluginCacheRoot(getOpenClawPackageRoot()).artifacts;
  const cached = artifacts.get(key);
  if (cached !== undefined) {
    return cached;
  }
  const location = resolveBundledFacadeModuleLocation({
    ...params,
    currentModulePath: CURRENT_MODULE_PATH,
    packageRoot: getOpenClawPackageRoot(),
    bundledPluginsDir,
  });
  artifacts.set(key, location);
  return location;
}

export function createLazyFacadeObjectValue<T extends object>(load: () => T): T {
  let resolvedValue: T | undefined;
  let managedPluginId: string | undefined;
  const resolve = () => {
    if (managedPluginId) {
      const current = getPluginRegistryForContext()?.plugins.find(
        (entry) => entry.id === managedPluginId,
      );
      if (current?.status !== "loaded" || !getPluginInstance(current)) {
        throw new Error(
          `Plugin ${managedPluginId} was disabled or uninstalled; its facade is unavailable.`,
        );
      }
    }
    const value = resolvedValue ?? load();
    managedPluginId ??= getPluginValueInstance(value)?.pluginId;
    if (!managedPluginId) {
      resolvedValue = value;
    }
    return value;
  };
  const target = {};
  const mirrorPropertyDescriptor = (property: PropertyKey) => {
    const descriptor = Reflect.getOwnPropertyDescriptor(resolve(), property);
    if (descriptor) {
      if (managedPluginId) {
        descriptor.configurable = true;
      }
      Object.defineProperty(target, property, descriptor);
    } else {
      Reflect.deleteProperty(target, property);
    }
    return descriptor;
  };
  const syncTarget = () => {
    const original = resolve();
    const descriptors = Object.getOwnPropertyDescriptors(original);
    if (managedPluginId) {
      for (const property of Reflect.ownKeys(descriptors)) {
        Reflect.set(Reflect.get(descriptors, property), "configurable", true);
      }
    }
    for (const property of Reflect.ownKeys(target)) {
      if (!Object.hasOwn(descriptors, property)) {
        Reflect.deleteProperty(target, property);
      }
    }
    Object.defineProperties(target, descriptors);
    Reflect.setPrototypeOf(target, Reflect.getPrototypeOf(original));
    if (!Reflect.isExtensible(original)) {
      Reflect.preventExtensions(target);
    }
  };
  return new Proxy(target, {
    defineProperty(_target, property, descriptor) {
      const original = resolve();
      if (
        managedPluginId &&
        (descriptor.configurable === false ||
          (descriptor.configurable !== true && !Object.hasOwn(original, property)))
      ) {
        return false;
      }
      const defined = Reflect.defineProperty(original, property, descriptor);
      if (defined) {
        mirrorPropertyDescriptor(property);
      }
      return defined;
    },
    deleteProperty(_target, property) {
      return (
        Reflect.deleteProperty(resolve(), property) && Reflect.deleteProperty(target, property)
      );
    },
    get(_target, property, receiver) {
      return Reflect.get(resolve(), property, receiver);
    },
    getOwnPropertyDescriptor(_target, property) {
      return mirrorPropertyDescriptor(property);
    },
    getPrototypeOf() {
      return Reflect.getPrototypeOf(resolve());
    },
    has(_target, property) {
      const present = Reflect.has(resolve(), property);
      if (!present) {
        Reflect.deleteProperty(target, property);
      }
      return present;
    },
    isExtensible() {
      const extensible = Reflect.isExtensible(resolve());
      if (!extensible) {
        syncTarget();
      }
      return extensible;
    },
    ownKeys() {
      syncTarget();
      return Reflect.ownKeys(resolve());
    },
    preventExtensions() {
      const original = resolve();
      if (managedPluginId || !Reflect.preventExtensions(original)) {
        return false;
      }
      syncTarget();
      return true;
    },
    set(_target, property, value, receiver) {
      return Reflect.set(resolve(), property, value, receiver);
    },
    setPrototypeOf(_target, prototype) {
      return (
        Reflect.setPrototypeOf(resolve(), prototype) && Reflect.setPrototypeOf(target, prototype)
      );
    },
  }) as T;
}

export type FacadeModuleLocation = FacadeModuleLocationLike;

function trackFacadeModule(modulePath: string, pluginId: string | (() => string)): void {
  const source = getPluginCacheSource(modulePath);
  if (source.facadeTracked) {
    return;
  }
  source.facadeTracked = true;
  try {
    loadedFacadePluginIds.add(typeof pluginId === "function" ? pluginId() : pluginId);
  } catch (error) {
    delete source.facadeTracked;
    throw error;
  }
}

function isPathAtOrInside(target: string, root: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(resolvedRoot + path.sep);
}

function resolveFacadeBoundaryOpenParams(boundaryRoot: string): {
  boundaryLabel: string;
  rejectHardlinks: boolean;
} {
  const checked = getPluginCacheRoot(boundaryRoot).publicSurfaceBoundary;
  if (checked) {
    return checked;
  }
  if (isPathAtOrInside(boundaryRoot, getOpenClawPackageRoot())) {
    return { boundaryLabel: "OpenClaw package root", rejectHardlinks: false };
  }
  const bundledDir = resolveBundledPluginsDir();
  if (bundledDir && isPathAtOrInside(boundaryRoot, bundledDir)) {
    return { boundaryLabel: "bundled plugin directory", rejectHardlinks: false };
  }
  return {
    boundaryLabel: "plugin root",
    rejectHardlinks: shouldRejectHardlinkedPluginFiles({ origin: "global", rootDir: boundaryRoot }),
  };
}

export function loadFacadeModuleAtLocationSync<T extends object>(params: {
  location: FacadeModuleLocation;
  trackedPluginId?: string | (() => string);
  boundary?: { boundaryLabel: string; rejectHardlinks: boolean };
  surfaceLabel?: string;
  pluginId?: string;
  loadModule?: (modulePath: string) => T;
}): T {
  const location = params.location;
  const loaded = loadPluginPublicSurfaceModuleSync({
    ...location,
    ...(params.boundary ?? resolveFacadeBoundaryOpenParams(location.boundaryRoot)),
    surfaceLabel: params.surfaceLabel ?? `bundled plugin public surface ${location.modulePath}`,
    pluginId: params.pluginId ?? location.pluginId,
    loadModule:
      params.loadModule ??
      ((modulePath) =>
        getCachedPluginModuleLoader({
          modulePath,
          importerUrl: import.meta.url,
          preferBuiltDist: true,
          loaderFilename: import.meta.url,
        })(modulePath)),
  });
  if (params.trackedPluginId !== undefined) {
    trackFacadeModule(location.modulePath, params.trackedPluginId);
  }
  return loaded as T;
}

// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Dynamic facade loaders use caller-supplied module surface types.
export function loadBundledPluginPublicSurfaceModuleSyncCore<T extends object>(
  params: BundledPluginPublicSurfaceParams & { trackedPluginId?: string | (() => string) },
): T {
  const location = resolveBundledPublicSurfaceLocation(params);
  if (!location) {
    throw new MissingPublicSurfaceError(
      `Unable to resolve bundled plugin public surface ${params.dirName}/${params.artifactBasename}`,
    );
  }
  return loadFacadeModuleAtLocationSync({
    location,
    trackedPluginId: params.trackedPluginId ?? params.dirName,
  });
}

export function listImportedBundledPluginFacadeIds(): string[] {
  return [...loadedFacadePluginIds].toSorted((left, right) => left.localeCompare(right));
}

export function resetFacadeLoaderStateForTest(): void {
  resetPluginCache();
  loadedFacadePluginIds.clear();
}
