import { resolveTimeoutMs } from "../config/timeout-defaults.js";
import { runInstallCommand } from "../infra/install-command.js";
import { resolveNpmCommand } from "../infra/npm-command.js";
import { syncManagedNpmRootPeerDependencies } from "../infra/npm-managed-root.js";
import { createSafeNpmInstallEnv } from "../infra/safe-package-install.js";
import { isNpmAliasOverrideCompatibilityError } from "./install-managed-npm-state.js";

const MANAGED_NPM_PEER_CLEANUP_ARGS = [
  "install",
  "--omit=dev",
  "--omit=peer",
  "--loglevel=error",
  "--legacy-peer-deps",
  "--ignore-scripts",
  "--no-audit",
  "--no-fund",
] as const;

export async function pruneManagedNpmPeerDependenciesAfterUninstall(params: {
  npmRoot: string;
  packageName: string;
  managedOverrides: Record<string, unknown>;
  runCommand?: typeof runInstallCommand;
  beforePersistentApply?: () => void;
}): Promise<string | undefined> {
  const command: typeof runInstallCommand = (...args) => {
    params.beforePersistentApply?.();
    return (params.runCommand ?? runInstallCommand)(...args);
  };
  const commandOptions = {
    cwd: params.npmRoot,
    timeoutMs: resolveTimeoutMs(
      "plugins.uninstall-managed-npm.prune-managed-npm-peer-dependencies-after-uninstall",
      300_000,
    ),
    env: createSafeNpmInstallEnv(process.env, {
      legacyPeerDeps: true,
      npmConfigCwd: params.npmRoot,
      packageLock: true,
      quiet: true,
    }),
  };
  let omitNpmAliasOverrides = false;
  const syncPeerDependencies = async () =>
    await syncManagedNpmRootPeerDependencies({
      npmRoot: params.npmRoot,
      managedOverrides: params.managedOverrides,
      omitNpmAliasOverrides,
      runCommand: command,
      beforePersistentApply: params.beforePersistentApply,
    });

  if (!(await syncPeerDependencies())) {
    return undefined;
  }

  let cleanup = await command(resolveNpmCommand(MANAGED_NPM_PEER_CLEANUP_ARGS), commandOptions);
  if (cleanup.code !== 0 && isNpmAliasOverrideCompatibilityError(cleanup)) {
    omitNpmAliasOverrides = true;
    await syncPeerDependencies();
    cleanup = await command(resolveNpmCommand(MANAGED_NPM_PEER_CLEANUP_ARGS), commandOptions);
  }

  if (cleanup.code === 0) {
    return undefined;
  }
  return `Failed to prune managed peer dependencies after uninstalling ${params.packageName}: ${
    cleanup.stderr.trim() || cleanup.stdout.trim() || `npm exited with code ${cleanup.code}`
  }`;
}
