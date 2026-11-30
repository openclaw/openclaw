import { FoundryLocalError } from "./protocol.js";
import { resolveRuntimeArch, type RuntimeArch } from "./runtime-assets.js";
import {
  installFoundryRuntime,
  isRuntimeInstalled,
  resolveDataDir,
  resolveRuntimeDir,
  resolveSdkPrebuildDir,
  type RuntimeInstallProgress,
} from "./runtime-install.js";
import { FoundryWorkerClient } from "./worker-client.js";

export type FoundryLocalRuntime = {
  arch: RuntimeArch | undefined;
  client: FoundryWorkerClient;
  isInstalled: () => Promise<boolean>;
  /** Downloads the pinned runtime. Callers must have explicit user consent. */
  install: (params?: {
    signal?: AbortSignal;
    onProgress?: RuntimeInstallProgress;
  }) => Promise<void>;
};

export function createFoundryLocalRuntime(workerUrl: URL): FoundryLocalRuntime {
  const arch = resolveRuntimeArch();
  const runtimeDir = arch ? resolveRuntimeDir(arch) : "";
  let installed = false;
  const isInstalled = async () => {
    installed ||= Boolean(arch) && (await isRuntimeInstalled(runtimeDir, arch as RuntimeArch));
    return installed;
  };
  const client = new FoundryWorkerClient({
    workerUrl,
    config: { libraryPath: runtimeDir, dataDir: resolveDataDir() },
    preflight: async () => {
      if (!arch) {
        throw new FoundryLocalError("unsupported-platform");
      }
      if (!(await isInstalled())) {
        throw new FoundryLocalError("runtime-missing");
      }
    },
  });
  return {
    arch,
    client,
    isInstalled,
    install: async (params = {}) => {
      if (!arch) {
        throw new FoundryLocalError("unsupported-platform");
      }
      await installFoundryRuntime({
        arch,
        runtimeDir,
        sdkPrebuildDir: resolveSdkPrebuildDir(arch),
        ...params,
      });
      installed = true;
    },
  };
}
