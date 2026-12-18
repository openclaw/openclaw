import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { GatewayClient } from "./server-methods/types.js";

export type ControlPlaneActor = {
  actor: string;
  deviceId: string;
  clientIp: string;
  connId: string;
};

export function resolveControlPlaneActor(client: GatewayClient | null): ControlPlaneActor {
  return {
    actor: normalizeOptionalString(client?.connect?.client?.id) ?? "unknown-actor",
    deviceId: normalizeOptionalString(client?.connect?.device?.id) ?? "unknown-device",
    clientIp: normalizeOptionalString(client?.clientIp) ?? "unknown-ip",
    connId: normalizeOptionalString(client?.connId) ?? "unknown-conn",
  };
}

export function formatControlPlaneActor(actor: ControlPlaneActor): string {
  return `actor=${actor.actor} device=${actor.deviceId} ip=${actor.clientIp} conn=${actor.connId}`;
}

export function formatStopRequest(
  method: "chat.abort" | "sessions.abort",
  client: GatewayClient | null,
  params: Record<string, unknown>,
): string {
  const flags = ["discardPendingInput", "clearQueued"].filter((flag) => params[flag] === true);
  return (
    `${method} requested: ${formatControlPlaneActor(resolveControlPlaneActor(client))} ` +
    `session=${readStringValue(params.sessionKey ?? params.key) ?? "none"} ` +
    `runId=${readStringValue(params.runId) ?? "none"}` +
    flags.map((flag) => ` ${flag}`).join("")
  );
}

export function summarizeChangedPaths(paths: string[], maxPaths = 8): string {
  if (paths.length === 0) {
    return "<none>";
  }
  if (paths.length <= maxPaths) {
    return paths.join(",");
  }
  const head = paths.slice(0, maxPaths).join(",");
  return `${head},+${paths.length - maxPaths} more`;
}
