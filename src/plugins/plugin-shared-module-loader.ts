import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { safeRealpathSync } from "@openclaw/fs-safe/path";
import { getStandaloneRuntimeBuild, isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import { formatErrorMessage } from "../infra/errors.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { toSafeImportPath } from "../shared/import-specifier.js";
import type { PluginModuleLoader } from "./plugin-cache-artifacts.js";
import { withPluginCache, type PluginCache } from "./plugin-cache.js";
import { getPluginInstanceOwner } from "./plugin-instance-scope.js";
import type {
  PluginModuleLoaderOwner,
  PluginModuleLoaderRecovery,
} from "./plugin-instance.types.js";
import {
  captureBundledPluginRuntimeIdentity,
  type BundledPluginRuntimeIdentity,
} from "./plugin-runtime-artifact-fingerprint.js";

type LoadedEntry = { digest: string | undefined; packageVersion: string | undefined };

const state = resolveGlobalSingleton(Symbol.for("openclaw.sharedPluginModuleIdentity"), () => ({
  sources: new WeakMap<object, Map<string, LoadedEntry>>(),
  warnings: new WeakMap<PluginModuleLoaderOwner, string>(),
}));
const log = createSubsystemLogger("plugins");

function hashBundledEntryContent(content: Buffer | null): string {
  const hash = crypto.createHash("sha256");
  hash.update("openclaw-bundled-entry-v1\0");
  if (content === null) {
    const imageBuild = getStandaloneRuntimeBuild();
    if (!imageBuild?.build) {
      throw new Error("plugin runtime image build is unavailable");
    }
    hash.update("embedded\0");
    hash.update(JSON.stringify([imageBuild.build.id, imageBuild.mode, imageBuild.build.flavor]));
  } else {
    hash.update(content);
  }
  return hash.digest("hex");
}

function captureBundledEntryIdentitySync(
  rootDir: string,
  sourcePath: string,
): BundledPluginRuntimeIdentity {
  const root = safeRealpathSync(rootDir) ?? path.resolve(rootDir);
  try {
    const content = isEmbeddedStandaloneModule(sourcePath) ? null : fs.readFileSync(sourcePath);
    return { root, digest: hashBundledEntryContent(content) };
  } catch (error) {
    return { root, warning: formatErrorMessage(error) };
  }
}

export async function captureBundledEntryIdentityAsync(
  rootDir: string,
  sourcePath: string,
): Promise<BundledPluginRuntimeIdentity> {
  const root = await fs.promises.realpath(rootDir).catch(() => path.resolve(rootDir));
  try {
    const content = isEmbeddedStandaloneModule(sourcePath)
      ? null
      : await fs.promises.readFile(sourcePath);
    return { root, digest: hashBundledEntryContent(content) };
  } catch (error) {
    return { root, warning: formatErrorMessage(error) };
  }
}

export function bindSharedPluginModuleLoader(params: {
  instance: PluginModuleLoaderOwner;
  rootDir: string;
  sourcePath: string;
  preparedIdentity?: BundledPluginRuntimeIdentity;
  cache: PluginCache;
  loader: PluginModuleLoader;
  source?: {
    bind(instance: PluginModuleLoaderOwner): void;
    capture(): PluginModuleLoaderRecovery;
  };
}): void {
  const { instance, cache, loader } = params;
  const { root, digest, warning } =
    params.preparedIdentity ??
    (params.source && !isEmbeddedStandaloneModule(params.sourcePath)
      ? captureBundledPluginRuntimeIdentity(instance.pluginId, params.rootDir)
      : captureBundledEntryIdentitySync(params.rootDir, params.sourcePath));
  if (warning !== undefined) {
    log.warn(`Bundled plugin ${instance.pluginId} identity unavailable: ${warning}`);
  }
  createSharedModuleBinding(
    cache,
    loader,
    root,
    digest,
    params.sourcePath,
    params.source,
  )(instance);
}

export function createBundledModuleRecovery(params: {
  bind: (instance: PluginModuleLoaderOwner) => void;
  release: () => Promise<void> | undefined;
  consumedMessage: string;
}): PluginModuleLoaderRecovery {
  let available = true;
  let disposal: Promise<void> | undefined;
  return {
    bind(instance) {
      if (!available) {
        throw new Error(params.consumedMessage);
      }
      available = false;
      params.bind(instance);
    },
    async dispose() {
      if (available) {
        available = false;
        disposal = params.release();
      }
      await disposal;
    },
  };
}

function createSharedModuleBinding(
  cache: PluginCache,
  loader: PluginModuleLoader,
  root: string,
  currentIdentity: string | undefined,
  entryPath: string,
  sourceCustody?: Parameters<typeof bindSharedPluginModuleLoader>[0]["source"],
) {
  const load = (source: string) => withPluginCache(cache, () => loader(toSafeImportPath(source)));
  const bind = (target: PluginModuleLoaderOwner, recovery?: PluginModuleLoaderRecovery) => {
    target.bindModuleLoader((source) => {
      const value = load(source);
      if ((typeof value !== "object" || value === null) && typeof value !== "function") {
        return value;
      }
      const exported: unknown = Reflect.get(value, "default");
      const identity =
        exported && (typeof exported === "object" || typeof exported === "function")
          ? exported
          : value;
      const identities = state.sources.get(identity) ?? new Map<string, LoadedEntry>();
      state.sources.set(identity, identities);
      const owner = getPluginInstanceOwner(target);
      const loaded = identities.get(root);
      if (!loaded) {
        identities.set(root, {
          digest: currentIdentity,
          packageVersion: owner?.record.packageVersion,
        });
      } else {
        if (owner && source === entryPath && loaded.packageVersion) {
          owner.loadedPackageVersion = loaded.packageVersion;
        }
        const loadedIdentity = loaded.digest;
        if (!loadedIdentity || !currentIdentity || loadedIdentity !== currentIdentity) {
          state.warnings.set(
            target,
            !loadedIdentity || !currentIdentity
              ? "Bundled plugin code remains loaded and its files could not be verified. Restart the Gateway to load edited code."
              : "Bundled plugin code remains loaded. Restart the Gateway to load edited code.",
          );
        }
      }
      return value;
    });
    if (recovery) {
      recovery.bind(target);
    } else {
      sourceCustody?.bind(target);
    }
    target.bindModuleLoaderRecovery(captureRecovery);
  };
  const captureRecovery = (): PluginModuleLoaderRecovery => {
    const recovery = sourceCustody?.capture();
    return createBundledModuleRecovery({
      bind: (target) => bind(target, recovery),
      release: () => recovery?.dispose(),
      consumedMessage: "Plugin module recovery has already been consumed or released",
    });
  };
  return bind;
}

export function getSharedPluginCodeReloadWarning(
  instance: PluginModuleLoaderOwner,
): string | undefined {
  return state.warnings.get(instance);
}
