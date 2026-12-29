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

export type AcceptedGatewaySource = {
  path: string;
  hash: string | null;
  config: import("../config/types.openclaw.js").OpenClawConfig;
};

export type GatewayConfigReloader = {
  getAcceptedSource: () => AcceptedGatewaySource | null;
  getProfile: () => { readonly target: string } | undefined;
  ready: Promise<void>;
  isReady: () => boolean;
  stop: () => Promise<void>;
  hotReloadStatus: () => GatewayHotReloadStatus | undefined;
  applyPluginLifecycleChange: import("../plugins/lifecycle.js").PluginLifecycleRuntimeApply;
  isReloading: () => boolean;
};
