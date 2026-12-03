import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { GatewayClient } from "./server-methods/types.js";
import { formatPeerFieldForLog } from "./ws-log.js";

export type ControlPlaneActor = {
  actor: string;
  deviceId: string;
  clientIp: string;
  connId: string;
  process?: ControlPlaneActorProcess;
  instanceId?: string;
};

export type ControlPlaneActorProcess = {
  pid?: number;
  uid?: number;
  tty?: string;
};

export function resolveControlPlaneActor(client: GatewayClient | null): ControlPlaneActor {
  const clientProcess = client?.internal?.isLocalClient
    ? client.connect?.client?.process
    : undefined;
  const instanceId = clientProcess
    ? normalizeOptionalString(client?.connect?.client?.instanceId)
    : undefined;
  return {
    actor: normalizeOptionalString(client?.connect?.client?.id) ?? "unknown-actor",
    deviceId: normalizeOptionalString(client?.connect?.device?.id) ?? "unknown-device",
    clientIp: normalizeOptionalString(client?.clientIp) ?? "unknown-ip",
    connId: normalizeOptionalString(client?.connId) ?? "unknown-conn",
    ...(clientProcess ? { process: clientProcess } : {}),
    ...(instanceId ? { instanceId } : {}),
  };
}

export function formatControlPlaneActor(actor: ControlPlaneActor): string {
  const identity = `actor=${actor.actor} device=${actor.deviceId} ip=${actor.clientIp} conn=${actor.connId}`;
  if (!actor.process) {
    return identity;
  }
  const processText = formatActorProcess(actor.process);
  const instanceText = actor.instanceId
    ? `instance=${formatActorText(actor.instanceId)}`
    : undefined;
  return [identity, processText, instanceText].filter(Boolean).join(" ");
}

function formatActorProcess(actorProcess: ControlPlaneActorProcess | undefined): string {
  if (!actorProcess) {
    return "";
  }
  return [
    actorProcess.pid === undefined ? undefined : `pid=${actorProcess.pid}`,
    actorProcess.uid === undefined ? undefined : `uid=${actorProcess.uid}`,
    actorProcess.tty ? `tty=${formatActorText(actorProcess.tty)}` : undefined,
  ]
    .filter(Boolean)
    .join(" ");
}

function formatActorText(value: string): string {
  return formatPeerFieldForLog(value);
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
