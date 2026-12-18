import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";
import type { TunnelSupervisorStatus } from "./tunnel-supervisor.js";

export type OpenClawIdStatus =
  | { state: "off" }
  | { state: "unconfigured"; missing: Array<keyof GatewayOpenClawIdConfig> }
  | { state: "on"; tunnel: TunnelSupervisorStatus }
  | { state: "keys_refused"; key: "endpoint" | "gateway"; reason: BoundKeyRefusal }
  | { state: "failed"; reason: string };

export function openClawIdTunnelStatus(tunnel: TunnelSupervisorStatus): OpenClawIdStatus {
  return tunnel.state === "key_refused"
    ? { state: "keys_refused", key: "endpoint", reason: tunnel.reason }
    : { state: "on", tunnel };
}
