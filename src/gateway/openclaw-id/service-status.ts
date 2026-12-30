import type { GatewayOpenClawIdConfig } from "../../config/types.gateway.js";
import type { BoundKeyRefusal } from "./tunnel-child/keyfile.js";
import type { TunnelSupervisorStatus } from "./tunnel-supervisor.js";

export type OpenClawIdStatus =
  | { state: "off" }
  | { state: "unconfigured"; missing: Array<keyof GatewayOpenClawIdConfig> }
  | { state: "on"; tunnel: TunnelSupervisorStatus }
  | { state: "keys_refused"; key: "endpoint" | "gateway"; reason: BoundKeyRefusal }
  | {
      state: "failed";
      reason: string;
      /** The unlink ended access. The claw's record stays until stopping its work is confirmed. */
      unlinkPending?: true;
    }
  /**
   * V2 only: remote access waits for this claw's registration. `held_elsewhere`: another copy holds it.
   * `stale`: this copy is older than Discovery's state. `unreachable`: Discovery did not answer.
   * `checking`: the first answer is pending.
   */
  | {
      state: "standby";
      reason: "held_elsewhere" | "stale" | "unreachable" | "checking";
      hostname?: string;
    };

export function openClawIdTunnelStatus(tunnel: TunnelSupervisorStatus): OpenClawIdStatus {
  return tunnel.state === "key_refused"
    ? { state: "keys_refused", key: "endpoint", reason: tunnel.reason }
    : { state: "on", tunnel };
}
