export type PluginRegistrySnapshotSource = "provided" | "persisted" | "derived";

export type PluginRegistryDifferenceFacet = "record" | "install" | "diagnostics";

export type PluginRegistryDifference = {
  pluginId: string;
  changed: readonly PluginRegistryDifferenceFacet[];
  persistedSource: string | null;
  derivedSource: string | null;
};

export type PluginRegistrySnapshotDiagnostic = {
  level: "info" | "warn";
  code:
    | "persisted-registry-missing"
    | "persisted-registry-stale-policy"
    | "persisted-registry-stale-source";
  message: string;
  differences?: readonly PluginRegistryDifference[];
};
