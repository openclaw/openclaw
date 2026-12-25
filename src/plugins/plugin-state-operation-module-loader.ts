import fs from "node:fs";
import path from "node:path";
import { isEmbeddedStandaloneModule } from "../../cli-invocation.mjs";
import { isPathInside } from "../infra/path-guards.js";
import { isTypeScriptPackageEntry } from "./package-entrypoints.js";
import {
  capturePluginGenerationArtifact,
  type PluginGenerationArtifact,
} from "./plugin-generation-artifact.js";
import { acquirePluginSource } from "./plugin-instance-error.js";
import type {
  PluginModuleLoaderOwner,
  PluginModuleLoaderRecovery,
} from "./plugin-instance.types.js";
import { getSharedPluginCodeReloadWarning } from "./plugin-shared-module-loader.js";
import { bindPluginStateOperationModuleSource } from "./plugin-state-operation-source.js";
import {
  preparePluginLoaderAliases,
  resolveLoaderPackageRoot,
  type PluginSdkResolutionPreference,
} from "./sdk-alias.js";

type OperationCaptureSource = {
  rootDir: string;
  source: string;
};

function resolveOperationDirectory({ rootDir, source }: OperationCaptureSource) {
  return isTypeScriptPackageEntry(source) ? rootDir : path.dirname(source);
}

function selectBundledPluginStateOperationCapture(
  params: OperationCaptureSource,
  operationDirectory: string,
  directoryEntries: fs.Dirent[],
) {
  const sourceFamily = isTypeScriptPackageEntry(params.source);
  const entries = directoryEntries
    .filter(
      (entry) =>
        entry.isFile() &&
        /-operation-api\.[cm]?[jt]s$/u.test(entry.name) &&
        isTypeScriptPackageEntry(entry.name) === sourceFamily,
    )
    .map((entry) => path.join(operationDirectory, entry.name))
    .toSorted();
  if (entries.length === 0) {
    return undefined;
  }
  const hostRoot = !sourceFamily && resolveLoaderPackageRoot({ modulePath: params.source });
  const buildRoot =
    hostRoot &&
    ["dist", "dist-runtime"]
      .map((directory) => path.join(hostRoot, directory))
      .find((directory) => isPathInside(path.join(directory, "extensions"), operationDirectory));
  return {
    rootDir: buildRoot || params.rootDir,
    source: entries,
    standalone: true as const,
    independentOperationSource: true as const,
  };
}

export function resolveBundledPluginStateOperationCapture(params: OperationCaptureSource) {
  const directory = resolveOperationDirectory(params);
  return selectBundledPluginStateOperationCapture(
    params,
    directory,
    acquirePluginSource(() => fs.readdirSync(directory, { withFileTypes: true })),
  );
}

export async function resolveBundledPluginStateOperationCaptureAsync(
  params: OperationCaptureSource,
) {
  const directory = resolveOperationDirectory(params);
  return selectBundledPluginStateOperationCapture(
    params,
    directory,
    await fs.promises.readdir(directory, { withFileTypes: true }),
  );
}

function bindBundledPluginStateOperationModules(
  params: OperationCaptureSource,
  instance: PluginModuleLoaderOwner,
  artifact: Parameters<typeof bindPluginStateOperationModuleSource>[0]["artifact"],
) {
  bindPluginStateOperationModuleSource({
    instance,
    rootDir: params.rootDir,
    source: params.source,
    origin: "bundled",
    artifact,
    assertCodeCurrent: () => {
      if (getSharedPluginCodeReloadWarning(instance)) {
        throw new Error(
          "Bundled plugin code changed; restart the Gateway before using state operations",
        );
      }
    },
  });
}

function embeddedPluginStateOperationModules(params: OperationCaptureSource) {
  const bind = (instance: PluginModuleLoaderOwner) =>
    bindBundledPluginStateOperationModules(params, instance, {
      rootDir: params.rootDir,
      hasSource: isEmbeddedStandaloneModule,
      resolve: (filename) => filename,
      prepareModule: () => [],
    });
  return { bind, capture: (): PluginModuleLoaderRecovery => ({ bind, async dispose() {} }) };
}

export function captureBundledPluginStateOperationModules(params: {
  rootDir: string;
  source: string;
  devSourceRoot?: string | null;
  pluginSdkResolution?: PluginSdkResolutionPreference;
  preparedArtifact?: { artifact: PluginGenerationArtifact; hostRoot?: string };
}) {
  if (isEmbeddedStandaloneModule(params.source)) {
    return embeddedPluginStateOperationModules(params);
  }
  const capture = params.preparedArtifact
    ? undefined
    : resolveBundledPluginStateOperationCapture(params);
  const artifact =
    params.preparedArtifact?.artifact ??
    (capture && capturePluginGenerationArtifact(capture.rootDir, capture.source));
  if (!artifact) {
    return undefined;
  }
  try {
    if (!params.preparedArtifact?.hostRoot) {
      const { packageRoot } = preparePluginLoaderAliases({
        modulePath: params.source,
        moduleUrl: import.meta.url,
        devSourceRoot: params.devSourceRoot,
        pluginSdkResolution: params.pluginSdkResolution,
      });
      if (packageRoot) {
        artifact.linkHost(packageRoot);
      }
    }
  } catch (error) {
    artifact.dispose();
    throw error;
  }
  let references = 0;
  let disposed = false;
  const retain = () => {
    if (disposed) {
      throw new Error("Plugin state operation source is no longer available");
    }
    references++;
  };
  const release = () => {
    if (--references === 0) {
      disposed = true;
      return artifact.disposeAsync();
    }
    return undefined;
  };
  const bind = (instance: PluginModuleLoaderOwner) => {
    instance.onModuleDispose(release);
    bindBundledPluginStateOperationModules(params, instance, artifact);
  };
  return {
    bind(instance: PluginModuleLoaderOwner) {
      retain();
      bind(instance);
    },
    capture(): PluginModuleLoaderRecovery {
      retain();
      let available = true;
      let disposal: Promise<void> | undefined;
      return {
        bind(instance) {
          if (!available) {
            throw new Error("Plugin operation module recovery was already consumed or released");
          }
          available = false;
          bind(instance);
        },
        async dispose() {
          if (available) {
            available = false;
            disposal = release();
          }
          await disposal;
        },
      };
    },
  };
}
