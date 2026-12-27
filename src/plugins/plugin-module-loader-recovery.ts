import type { BundledPluginReloadSource } from "./plugin-bundled-reload.js";
import type { InspectionNativeEsmRetention, PluginModuleLoader } from "./plugin-cache-artifacts.js";
import type {
  capturePluginGenerationArtifact,
  PluginGenerationArtifact,
} from "./plugin-generation-artifact.js";
import type { PluginRecoverySource } from "./plugin-generation-source-lookup.js";
import { drainPluginGenerationSteps } from "./plugin-generation-steps.js";
import type {
  PluginModuleLoaderOwner,
  PluginModuleLoaderRecovery,
} from "./plugin-instance.types.js";
import type { PluginNativeRecovery } from "./plugin-native-admission.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import type { BundledPluginRuntimeIdentity } from "./plugin-runtime-artifact-fingerprint.js";
import type { PluginSdkResolutionPreference } from "./sdk-alias.js";

export type PluginInstanceModuleLoaderParams = {
  instance: PluginModuleLoaderOwner;
  origin: PluginOrigin;
  source: string;
  rootDir: string;
  devSourceRoot?: string | null;
  standalone?: boolean;
  reloadBundledCode?: boolean;
  bundledReloadSource?: BundledPluginReloadSource;
  pluginSdkResolution?: PluginSdkResolutionPreference;
  expectedSourceDigest?: string;
  createHostModuleLoader?: () => PluginModuleLoader;
  recoverySourceMap?: (source: string) => string;
  nativeRecovery?: PluginNativeRecovery;
  inspectionSourceIdentity?: string;
  inspectionRetention?: InspectionNativeEsmRetention;
  stateOperations?: false;
  preparedBundledIdentity?: BundledPluginRuntimeIdentity;
  preparedArtifact?: {
    artifact: PluginGenerationArtifact;
    attachModuleSource: (resolve: (filename: string) => string) => void;
    hostRoot?: string;
  };
};

type RecoveryLoadFacts = Pick<
  PluginInstanceModuleLoaderParams,
  "origin" | "source" | "devSourceRoot" | "standalone" | "pluginSdkResolution" | "recoverySourceMap"
> & { sourceDigest?: string; bundledReloadSource?: BundledPluginReloadSource };

function createRecoverySourceMap(
  resolve: PluginRecoverySource["resolve"],
  previous: RecoveryLoadFacts["recoverySourceMap"],
) {
  return (source: string) => resolve(previous?.(source) ?? source);
}

type BindInstanceSteps = (
  params: PluginInstanceModuleLoaderParams,
) => Generator<undefined, void, void>;

function createSourceModuleRecovery(
  facts: RecoveryLoadFacts,
  recovery: PluginRecoverySource,
  bindInstance: BindInstanceSteps,
): PluginModuleLoaderRecovery {
  let state: "available" | "bound" | "disposed" = "available";
  let disposal: Promise<void> | undefined;
  function* bindSteps(instance: PluginModuleLoaderOwner) {
    if (state !== "available") {
      throw new Error("Plugin module recovery has already been consumed or released");
    }
    instance.onModuleDispose(recovery.disposeAsync);
    state = "bound";
    yield* bindInstance({
      instance,
      origin: facts.origin,
      source: recovery.resolve(facts.source),
      rootDir: recovery.rootDir,
      devSourceRoot: facts.devSourceRoot,
      standalone: facts.standalone,
      pluginSdkResolution: facts.pluginSdkResolution,
      recoverySourceMap: createRecoverySourceMap(recovery.resolve, facts.recoverySourceMap),
      nativeRecovery: recovery.native,
      reloadBundledCode: Boolean(facts.bundledReloadSource),
      bundledReloadSource: facts.bundledReloadSource,
    });
    instance.sourceDigest = facts.sourceDigest;
  }
  return {
    bindSteps,
    bind(instance) {
      drainPluginGenerationSteps(bindSteps(instance));
    },
    async dispose() {
      if (state === "available") {
        state = "disposed";
        disposal = recovery.disposeAsync();
      }
      await disposal;
    },
  };
}

export function preparePluginModuleLoaderRecovery(
  params: PluginInstanceModuleLoaderParams,
  artifact: Pick<
    ReturnType<typeof capturePluginGenerationArtifact>,
    "captureRecoverySource" | "captureRecoverySourceAsync"
  >,
  bindInstance: BindInstanceSteps,
): PluginModuleLoaderOwner["bindModuleLoader"] {
  const facts: RecoveryLoadFacts = {
    origin: params.origin,
    source: params.source,
    devSourceRoot: params.devSourceRoot,
    standalone: params.standalone,
    pluginSdkResolution: params.pluginSdkResolution,
    recoverySourceMap: params.recoverySourceMap,
    bundledReloadSource: params.bundledReloadSource,
  };
  params.instance.bindModuleLoaderRecovery(async () =>
    createSourceModuleRecovery(
      { ...facts, sourceDigest: params.instance.sourceDigest },
      await (artifact.captureRecoverySourceAsync?.() ?? artifact.captureRecoverySource()),
      bindInstance,
    ),
  );
  return (load, hasSource, resolveSource) => {
    const recoverSource = params.recoverySourceMap;
    const mapSource = recoverSource
      ? (source: string) => (hasSource?.(source) ? source : recoverSource(source))
      : undefined;
    params.instance.bindModuleLoader(
      mapSource ? (source) => load(mapSource(source)) : load,
      mapSource && hasSource
        ? (source) => {
            let mapped: string;
            try {
              mapped = mapSource(source);
            } catch {
              return false;
            }
            return hasSource(mapped);
          }
        : hasSource,
      mapSource && resolveSource
        ? (source) => {
            let mapped: string;
            try {
              mapped = mapSource(source);
            } catch {
              return undefined;
            }
            return resolveSource(mapped);
          }
        : resolveSource,
    );
  };
}
