import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../config/state-dir.js";
import type { GatewayScheduler } from "../infra/gateway-scheduler.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import {
  createPluginExecutionFrame,
  getPluginExecutionFrame,
  runWithPluginExecutionFrame,
} from "./plugin-instance-invocation.js";
import type { PluginSourceCaptureStorage } from "./plugin-instance-invocation.types.js";

export const pluginSourceCaptureDirectory = new AsyncLocalStorage<{
  directory: string;
  managedRoot?: string;
}>();

export const pluginRecoveryDirectWrites = new AsyncLocalStorage<true | undefined>();

export const pluginSourceCaptureOwnedRoots = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSourceCaptureOwnedRoots"),
  () => new Set<string>(),
);

export function retainPluginSourceCaptureRoot(directory: string): () => void {
  const root = fs.realpathSync(directory);
  if (pluginSourceCaptureOwnedRoots.has(root)) {
    throw new Error(`Plugin source capture root is already owned: ${root}`);
  }
  pluginSourceCaptureOwnedRoots.add(root);
  let released = false;
  return () => {
    if (!released) {
      released = true;
      pluginSourceCaptureOwnedRoots.delete(root);
    }
  };
}

export function getPluginSourceCaptureStorage(): PluginSourceCaptureStorage | undefined {
  return getPluginExecutionFrame()?.sourceCaptureStorage;
}

export function resolvePluginSourceCaptureStorage(
  stateDir?: string,
  placement?: PluginSourceCaptureStorage["placement"],
): PluginSourceCaptureStorage {
  const inherited = stateDir === undefined ? getPluginSourceCaptureStorage() : undefined;
  return Object.freeze({
    stateDir: path.resolve(stateDir ?? inherited?.stateDir ?? resolveStateDir()),
    placement: placement ?? inherited?.placement ?? "state",
  });
}

export function withPluginSourceCaptureStorage<T>(
  storage: PluginSourceCaptureStorage,
  run: () => T,
): T {
  const current = getPluginExecutionFrame();
  return runWithPluginExecutionFrame(
    createPluginExecutionFrame(
      {
        ...current,
        sourceCaptureStorage: resolvePluginSourceCaptureStorage(
          storage.stateDir,
          storage.placement,
        ),
      },
      current,
    ),
    run,
  );
}

export const pluginSourceCaptureMaintenance = resolveGlobalSingleton(
  Symbol.for("openclaw.pluginSourceCaptureMaintenance"),
  () =>
    new AsyncLocalStorage<{
      scheduler: GatewayScheduler;
      run: (operation: () => Promise<void>) => Promise<void>;
    }>(),
);
