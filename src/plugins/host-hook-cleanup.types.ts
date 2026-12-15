export type PluginHostCleanupFailure = {
  pluginId: string;
  hookId: string;
  failedBuildVersion?: string;
  error: unknown;
};

export type PluginHostCleanupResult = {
  cleanupCount: number;
  failures: PluginHostCleanupFailure[];
  deferredPluginIds?: string[];
};

export type PluginHostRetirementOptions = { deferConsumers?: true };
export type PluginHostRegistryRetirement = (
  options?: PluginHostRetirementOptions,
) => Promise<PluginHostCleanupResult>;
