import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";
import type { TunnelSupervisorStatus } from "./tunnel-supervisor.js";

export type OpenClawIdStatus =
  | { state: "off" }
  | { state: "unconfigured"; missing: Array<keyof GatewayOpenClawIdConfig> }
  | { state: "on"; tunnel: TunnelSupervisorStatus }
  | { state: "keys_refused"; key: "endpoint" | "gateway"; reason: BoundKeyRefusal }
  | { state: "failed"; reason: string }
  /** V2 only: another run holds this claw's registration, or this copy's state is older than Discovery's. */
  | { state: "standby"; reason: "held_elsewhere" | "stale" };

export function openClawIdTunnelStatus(tunnel: TunnelSupervisorStatus): OpenClawIdStatus {
  return tunnel.state === "key_refused"
    ? { state: "keys_refused", key: "endpoint", reason: tunnel.reason }
    : { state: "on", tunnel };
}
