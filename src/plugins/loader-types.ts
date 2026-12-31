import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PluginInstallRecord } from "../config/types.plugins.js";
import type { GatewayRequestHandler } from "../gateway/server-methods/types.js";
import type { DeferredPluginMigration } from "../infra/deferred-plugin-migrations.contract.js";
import type { PluginCapabilityCatalogHostContext } from "./capability-catalog-context.types.js";
import type { PluginCapabilityCatalog } from "./capability-catalog.types.js";
import type { PluginDiscoveryResult } from "./discovery.js";
import type { PluginManifestRegistry } from "./manifest-registry.js";
import type { PreparedPluginGenerationArtifact } from "./plugin-generation-worker.js";
import type { PluginModuleLoaderRecovery } from "./plugin-instance.types.js";
import type { PluginMetadataSnapshot } from "./plugin-metadata-snapshot.types.js";
import type { PluginRuntimeArtifact } from "./plugin-runtime-artifact-selection.js";
import type { PluginRecord, PluginRegistry, PluginRegistryParams } from "./registry-types.js";
import type { CreatePluginRuntimeOptions } from "./runtime/types.js";
import type { PluginSdkResolutionPreference } from "./sdk-alias.js";
import type { PluginLogger } from "./types.js";

export type PluginRuntimeSubagentMode = "default" | "explicit" | "gateway-bindable";
export type ChannelPluginLoadIntent = "full" | "setup";

export type PluginRuntimeRecovery = {
  module: PluginModuleLoaderRecovery;
  runtimeEntry: PluginRuntimeArtifact;
  setupEntry?: PluginRuntimeArtifact;
};

export type PluginLoadOptions = {
  config?: OpenClawConfig;
  registrationConfigOrigin?: OpenClawConfig;
  activationSourceConfig?: OpenClawConfig;
  autoEnabledReasons?: Readonly<Record<string, string[]>>;
  workspaceDir?: string;
  installRecords?: Record<string, PluginInstallRecord>;
  pendingStateMigrations?: readonly DeferredPluginMigration[];
  env?: NodeJS.ProcessEnv;
  resolveRawConfigEnvVars?: boolean;
  logger?: PluginLogger;
  coreGatewayHandlers?: Record<string, GatewayRequestHandler>;
  coreGatewayMethodNames?: readonly string[];
  allowProcessHomeSessionCatalogs?: boolean;
  hostServices?: PluginRegistryParams["hostServices"];
  runtimeOptions?: CreatePluginRuntimeOptions;
  startupTrace?: {
    detail: (name: string, metrics: ReadonlyArray<readonly [string, number | string]>) => void;
    run?: <T>(name: string, run: () => T) => T;
  };
  pluginSdkResolution?: PluginSdkResolutionPreference;
  cache?: boolean;
  mode?: "full" | "validate" | "cli-metadata";
  onlyPluginIds?: readonly string[];
  includeSetupOnlyChannelPlugins?: boolean;
  forceSetupOnlyChannelPlugins?: boolean;
  channelPluginLoadIntent?: ChannelPluginLoadIntent;
  preferBuiltPluginArtifacts?: boolean;
  toolDiscovery?: boolean;
  capabilityCatalogContext?: PluginCapabilityCatalogHostContext;
  capabilityCatalog?: {
    family: keyof PluginCapabilityCatalog;
    context: PluginCapabilityCatalogHostContext;
  };
  activate?: boolean;
  runtimeSideEffects?: boolean;
  previousRegistry?: PluginRegistry;
  borrowRegistry?: PluginRegistry;
  replacePluginIds?: readonly string[];
  bundledCodeReloadPluginIds?: readonly string[];
  moduleRecoveries?: ReadonlyMap<string, PluginRuntimeRecovery>;
  prepareRegistrationFailureCleanup?: (registry: PluginRegistry, record: PluginRecord) => void;
  expectedSourceDigests?: Readonly<Record<string, string>>;
  loadModules?: boolean;
  stagedArtifacts?: {
    capturing: boolean;
    entries: Map<string, PreparedPluginGenerationArtifact>;
    sources: Map<string, string>;
  };
  throwOnLoadError?: boolean;
  metadataSnapshot?: PluginMetadataSnapshot;
  manifestRegistry?: PluginManifestRegistry;
  discovery?: PluginDiscoveryResult;
};
