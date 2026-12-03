// Extracts stable actor identity and compact changed-path summaries for audit logs.
import {
  normalizeOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { GatewayClient } from "./server-methods/types.js";

/** Stable actor fields included in control-plane audit and rate-limit logs. */
export type ControlPlaneActor = {
  actor: string;
  deviceId: string;
  clientIp: string;
  connId: string;
  /** Present only when the client named its own process (local CLI and RPC clients). */
  process?: ControlPlaneActorProcess;
  /** Per-process id the client generated for this connection; ties calls to one writer. */
  instanceId?: string;
};

/** Process facts a local client reports about itself; each is optional by platform. */
export type ControlPlaneActorProcess = {
  pid?: number;
  uid?: number;
  tty?: string;
};

/** Extracts audit identity from a possibly missing or partially connected client. */
export function resolveControlPlaneActor(client: GatewayClient | null): ControlPlaneActor {
  // Process facts describe a process on this host, so they count only for a
  // direct-local connection; a remote client's own claim is not evidence.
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

/** Formats actor identity as compact key/value text for structured gateway logs. */
export function formatControlPlaneActor(actor: ControlPlaneActor): string {
  const identity = `actor=${actor.actor} device=${actor.deviceId} ip=${actor.clientIp} conn=${actor.connId}`;
  // Device-less local clients get process facts appended; remote actors keep the shorter line.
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

/** Keeps a reported path on one log line without letting it inject key/value pairs. */
function formatActorText(value: string): string {
  return value.replace(/\s+/gu, "_");
}

/** Run abort diagnostics record only the stop reason; this names who requested the stop. */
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

/** Summarizes changed config/state paths without letting audit logs grow unbounded. */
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
