import type { FindExtraGatewayServicesOptions } from "../../daemon/inspect.js";
import type { GatewayRestartIntent } from "../../infra/restart-intent.js";
import type { GatewayRpcOpts as SharedGatewayRpcOpts } from "../gateway-rpc.types.js";

export type GatewayRpcOpts = Omit<SharedGatewayRpcOpts, "expectFinal"> & {
  localPortOverride?: number;
};

export type DaemonStatusOptions = {
  rpc: GatewayRpcOpts;
  probe: boolean;
  requireRpc: boolean;
  json: boolean;
  runtimeIntentOnly?: boolean;
} & FindExtraGatewayServicesOptions;

export type DaemonInstallOptions = {
  port?: string | number;
  runtime?: string;
  runtimePath?: string;
  expectedRuntimePin?: string;
  restoreServiceCli?: string;
  stageOnly?: boolean;
  token?: string;
  wrapper?: string;
  allowUnconfigured?: boolean;
  force?: boolean;
  json?: boolean;
  shellExtraCaCerts?: string;
};

export type DaemonLifecycleOptions = {
  json?: boolean;
  force?: boolean;
  safe?: boolean;
  skipDeferral?: boolean;
  preserveDefinition?: boolean;
  wait?: string;
  disable?: boolean;
  keepEnvironment?: boolean;
};

export type ServiceLifecycleOptions = DaemonLifecycleOptions & {
  restartIntent?: GatewayRestartIntent;
};
