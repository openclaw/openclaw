import type { AgentsListResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { SessionPlacementTarget } from "./session-placement-recovery.ts";

export async function readSessionPlacementPolicy(client: Pick<GatewayBrowserClient, "request">) {
  const result = await client.request<AgentsListResult>("agents.list", {
    includeSessionPlacement: true,
  });
  if (!result.sessionPlacement) {
    throw new Error("Session placement policy is unavailable");
  }
  return result.sessionPlacement;
}

export function sessionPlacementDispatchParams(params: {
  key: string;
  agentId: string;
  target: SessionPlacementTarget;
}) {
  return {
    key: params.key,
    agentId: params.agentId,
    ...(params.target.kind === "profile"
      ? {
          profileId: params.target.profileId,
          ...(params.target.os ? { os: params.target.os } : {}),
          ...(params.target.machineClass ? { machineClass: params.target.machineClass } : {}),
        }
      : params.target.kind === "device"
        ? { deviceId: params.target.deviceId }
        : { autoDevice: true }),
  };
}
