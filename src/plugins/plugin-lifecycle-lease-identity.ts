export const PLUGIN_LIFECYCLE_LEASE_IDENTITY = {
  scope: "core:plugin-lifecycle",
  key: "global",
};

/** Declare the worker handler at the outer acquisition for a planned index publication. */
export const pluginIndexWriteLeaseOptions = {
  prepareCommand: "plugins.metadata.index.refresh",
} as const;
