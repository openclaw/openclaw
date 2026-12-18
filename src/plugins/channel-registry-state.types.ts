export type ActiveChannelPluginRuntimeShape =
  import("../channels/plugins/types.plugin.js").AnyChannelPlugin & {
    meta: NonNullable<import("../channels/plugins/types.plugin.js").ChannelPlugin["meta"]>;
  };

export type ActivePluginChannelRegistration = {
  plugin: ActiveChannelPluginRuntimeShape;
  pluginId?: string | null;
  origin?: import("./plugin-origin.types.js").PluginOrigin | null;
  captureReadAuthority?: () => (() => boolean) | undefined;
  resolveChannelRuntime?: () => import("./runtime/types-channel.js").PluginRuntimeChannel;
};

export type ActivePluginChannelRegistry = {
  channels: ActivePluginChannelRegistration[];
};
