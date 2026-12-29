export type PluginHostCleanupFailure = {
  pluginId: string;
  hookId: string;
  retirement?: { version: string; state: "pending" | "failed" | "retired"; onSettled?: () => void };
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
