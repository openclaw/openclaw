import type {
  PluginBundleFormat,
  PluginDiagnostic,
  PluginFormat,
  PluginManifest,
} from "./manifest-types.js";
import type { OpenClawPackageManifest, PackageManifest } from "./package-manifest.types.js";
import type { PluginOrigin } from "./plugin-origin.types.js";
import type { PluginDependencySpecMap } from "./status-dependencies.types.js";

export type PluginCandidate = {
  idHint: string;
  effectivePluginId?: string;
  diagnosticIdHint?: string;
  source: string;
  setupSource?: string;
  rootDir: string;
  origin: PluginOrigin;
  configSelected?: true;
  sourcePreferred?: true;
  format?: PluginFormat;
  bundleFormat?: PluginBundleFormat;
  workspaceDir?: string;
  packageName?: string;
  packageVersion?: string;
  packageDescription?: string;
  packageDir?: string;
  packageManifest?: OpenClawPackageManifest;
  packageDependencies?: PluginDependencySpecMap;
  packageOptionalDependencies?: PluginDependencySpecMap;
  bundledManifestId?: string;
  bundledManifest?: PluginManifest;
  bundledManifestPath?: string;
  requiredPluginIds?: string[];
  requiredPluginSource?: string;
  rawPackageManifest?: PackageManifest;
};

export type PluginDiscoveryResult = {
  candidates: PluginCandidate[];
  diagnostics: PluginDiagnostic[];
};

export type PluginDirectoryDiscoveryParams = {
  dir: string;
  rootRealPath: string | undefined;
  origin: PluginOrigin;
  workspaceDir?: string;
  installOwner?: string;
  installOwnerAmbiguous?: true;
  requireBuiltRuntimeEntry?: boolean;
  managedPluginDirs?: Set<string>;
};

export type ConfiguredPluginDiscoveryParams = {
  loadPaths: readonly string[];
  inspectingPreviousArtifact?: boolean;
  deduplicate?: boolean;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
};
