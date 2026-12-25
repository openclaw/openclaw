export type GatewayHotReloadStatus = "active" | "disabled";

type GatewayHotReloadApplicationStatus = "applied" | "applied-restart-required";

export type GatewayHotReloadApplication =
  | GatewayHotReloadApplicationStatus
  | {
      status: GatewayHotReloadApplicationStatus;
      runtime: import("../plugins/lifecycle.js").PluginRuntimeApplication;
    };

export type GatewayDeferredChannelReload = {
  channel: string;
  publicationPending: boolean;
};

export type GatewayConfigReloader = {
  ready: Promise<void>;
  isReady: () => boolean;
  stop: () => Promise<void>;
  hotReloadStatus: () => GatewayHotReloadStatus | undefined;
  applyPluginLifecycleChange: import("../plugins/lifecycle.js").PluginLifecycleRuntimeApply;
  isReloading: () => boolean;
  /** Reads the config file again and accepts it even when nothing changed. */
  reconcile: () => void;
};
