import fs from "node:fs";
import path from "node:path";
import { isPathInside } from "../infra/path-guards.js";
import { isTypeScriptPackageEntry } from "./package-entrypoints.js";
import {
  capturePluginGenerationArtifact,
  type PluginGenerationArtifact,
} from "./plugin-generation-artifact.js";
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
    fs.readdirSync(directory, { withFileTypes: true }),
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

export function captureBundledPluginStateOperationModules(params: {
  rootDir: string;
  source: string;
  devSourceRoot?: string | null;
  pluginSdkResolution?: PluginSdkResolutionPreference;
  preparedArtifact?: { artifact: PluginGenerationArtifact; hostRoot?: string };
}) {
  const capture = params.preparedArtifact
    ? undefined
    : resolveBundledPluginStateOperationCapture(params);
  const hostRoot =
    !params.preparedArtifact?.hostRoot && (capture || params.preparedArtifact)
      ? preparePluginLoaderAliases({
          modulePath: params.source,
          moduleUrl: import.meta.url,
          devSourceRoot: params.devSourceRoot,
          pluginSdkResolution: params.pluginSdkResolution,
        }).packageRoot
      : undefined;
  const artifact =
    params.preparedArtifact?.artifact ??
    (capture &&
      capturePluginGenerationArtifact(
        capture.rootDir,
        capture.source,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        hostRoot ? { root: hostRoot } : undefined,
      ));
  if (!artifact) {
    return undefined;
  }
  try {
    if (params.preparedArtifact && hostRoot) {
      artifact.linkHost(hostRoot);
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
