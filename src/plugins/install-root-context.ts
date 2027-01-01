import { AsyncLocalStorage } from "node:async_hooks";
import os from "node:os";
import path from "node:path";
import { resolveConfigPath } from "../config/paths.js";
import { resolveStateDir } from "../config/state-dir.js";
import { resolveConfigDir } from "../infra/config-dir.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

const PLUGIN_INSTALL_ROOT_CONTEXT_KEY = Symbol.for("openclaw.pluginInstallRootContext");

export type PluginInstallRoots = ReturnType<typeof resolvePluginInstallRoots>;

export type PluginInstallStateRoot = {
  databasePath: string;
  env: NodeJS.ProcessEnv;
  installRoots: PluginInstallRoots;
};

const pluginInstallRootContext = resolveGlobalSingleton<AsyncLocalStorage<PluginInstallRoots>>(
  PLUGIN_INSTALL_ROOT_CONTEXT_KEY,
  () => new AsyncLocalStorage(),
);

export function resolvePluginInstallRoots(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
) {
  const configDir = resolveConfigDir(env, homedir);
  const stateDir = resolveStateDir(env, homedir);
  return Object.freeze({
    configPath: resolveConfigPath(env, stateDir, homedir),
    extensionsDir: path.join(configDir, "extensions"),
    gitDir: path.join(configDir, "git"),
    npmDir: path.join(configDir, "npm"),
    stateDir,
  });
}

export function resolveActivePluginInstallRoots(
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): PluginInstallRoots {
  return pluginInstallRootContext.getStore() ?? resolvePluginInstallRoots(env, homedir);
}

export function resolveActivePluginInstallDir(
  kind: "extensions" | "git" | "npm",
  env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  const roots = pluginInstallRootContext.getStore();
  return roots ? roots[`${kind}Dir`] : path.join(resolveConfigDir(env, homedir), kind);
}

export function hasActivePluginInstallRoots(): boolean {
  return pluginInstallRootContext.getStore() !== undefined;
}

export function withPluginInstallRoots<T>(roots: PluginInstallRoots, run: () => T): T {
  return pluginInstallRootContext.run(roots, run);
}
