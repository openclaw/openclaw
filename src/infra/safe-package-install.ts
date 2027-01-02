import type { NpmConfigScope, NpmProjectInstallEnvOptions } from "./npm-install-env.js";
import { createNpmProjectInstallEnv, findExplicitNpmConfigKeys } from "./npm-install-env.js";

export function hasPackageRuntimeDependencies(
  manifest: {
    dependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  },
  ignoredPeerDependencies: readonly string[] = [],
): boolean {
  return (
    Object.keys(manifest.dependencies ?? {}).length > 0 ||
    Object.keys(manifest.optionalDependencies ?? {}).length > 0 ||
    Object.keys(manifest.peerDependencies ?? {}).some(
      (name) =>
        !ignoredPeerDependencies.includes(name) &&
        manifest.peerDependenciesMeta?.[name]?.optional !== true,
    )
  );
}

type SafeNpmInstallEnvOptions = NpmProjectInstallEnvOptions & {
  ignoreWorkspaces?: boolean;
  legacyPeerDeps?: boolean;
  packageLock?: boolean;
  quiet?: boolean;
};

type SafeNpmInstallArgsOptions = {
  ignoreWorkspaces?: boolean;
  legacyPeerDeps?: boolean;
  noAudit?: boolean;
  noFund?: boolean;
  omitPeer?: boolean;
};

export function createSafeNpmInstallEnv(
  env: NodeJS.ProcessEnv,
  options: SafeNpmInstallEnvOptions = {},
): NodeJS.ProcessEnv {
  const nextEnv: NodeJS.ProcessEnv = {
    ...createNpmProjectInstallEnv(env, options),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
    NPM_CONFIG_IGNORE_SCRIPTS: "true",
    npm_config_audit: "false",
    npm_config_fund: "false",
    npm_config_ignore_scripts: "true",
    npm_config_legacy_peer_deps: options.legacyPeerDeps ? "true" : "false",
    npm_config_package_lock: options.packageLock === true ? "true" : "false",
    npm_config_strict_peer_deps: "false",
    ...(options.packageLock === true ? { npm_config_save: "true" } : {}),
    ...(options.ignoreWorkspaces ? { npm_config_workspaces: "false" } : {}),
  };
  if (options.quiet) {
    Object.assign(nextEnv, {
      npm_config_loglevel: "error",
      npm_config_progress: "false",
      npm_config_yes: "true",
    });
  }
  applyNpmDependencySourceDefaults(nextEnv, options);
  return nextEnv;
}

export function applyNpmDependencySourceDefaults(
  env: NodeJS.ProcessEnv,
  scope: NpmConfigScope = {},
): void {
  const sourcePolicies = findExplicitNpmConfigKeys(env, ["allow-git", "allow-remote"], scope);
  if (!sourcePolicies.has("allow-git")) {
    env.npm_config_allow_git = "all";
  }
  if (!sourcePolicies.has("allow-remote")) {
    env.npm_config_allow_remote = "all";
  }
}

export function createSafeNpmInstallArgs(options: SafeNpmInstallArgsOptions = {}): string[] {
  return [
    "install",
    "--omit=dev",
    ...(options.omitPeer ? ["--omit=peer"] : []),
    ...(options.legacyPeerDeps ? ["--legacy-peer-deps"] : []),
    "--loglevel=error",
    "--ignore-scripts",
    ...(options.ignoreWorkspaces ? ["--workspaces=false"] : []),
    ...(options.noAudit ? ["--no-audit"] : []),
    ...(options.noFund ? ["--no-fund"] : []),
  ];
}
