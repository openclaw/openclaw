export const PLUGIN_LIFECYCLE_LEASE_IDENTITY = {
  scope: "core:plugin-lifecycle",
  key: "global",
};

export const pluginIndexWriteLeaseOptions = {
  prepareCommand: "plugins.metadata.index.refresh",
} as const;
