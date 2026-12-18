export const TUNNEL_EXIT_UNAVAILABLE = 78;
export const TUNNEL_EXIT_KEY_REFUSED = 77;
export const TUNNEL_EXIT_KEY_MISSING = 76;
export const TUNNEL_EXIT_KEY_MISMATCH = 75;

export const TUNNEL_STAGE_ARG = "--stage";

export type TunnelStageMessage =
  | { type: "stage"; keyPath: string }
  | { type: "discard"; keyPath: string; keep: string };

type TunnelStagedMessage = { type: "staged"; endpointKey: string | null };

export type TunnelStartMessage = {
  type: "start";
  relayUrl: string;
  relayUrls?: string[];
  keyPath: string;
  expectedEndpointKey?: string;
  bindAddr?: string;
  ingress: { socketPath: string; proxyToken: string };
  forwardedProto: "http" | "https";
};

type TunnelMembershipMessage = { type: "membership"; seq: number; admitted: string[] };

type TunnelPingMessage = { type: "ping"; id: number };

export type GatewayToTunnelMessage =
  | TunnelStartMessage
  | TunnelMembershipMessage
  | TunnelPingMessage;

export type TunnelReadyMessage = {
  type: "ready";
  endpointKey: string;
  relayUrl: string;
  directAddrs: string[];
  keyCreated: boolean;
};

type TunnelPongMessage = { type: "pong"; id: number; rssBytes: number };

type TunnelStateMessage = {
  type: "state";
  relayOnline: boolean;
  relayUrl?: string;
  connections: number;
  relayDenied?: string | null;
  relayError?: string | null;
};

export type TunnelToGatewayMessage =
  | TunnelReadyMessage
  | TunnelPongMessage
  | TunnelStateMessage
  | TunnelStagedMessage;

export function parseTunnelToGatewayMessage(value: unknown): TunnelToGatewayMessage | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  // SAFETY: checked above to be a non-null object; each field is validated by the switch below.
  const message = value as Record<string, unknown>;
  switch (message.type) {
    case "ready":
      return typeof message.endpointKey === "string" && typeof message.relayUrl === "string"
        ? {
            type: "ready",
            endpointKey: message.endpointKey,
            relayUrl: message.relayUrl,
            directAddrs: Array.isArray(message.directAddrs)
              ? message.directAddrs.filter((addr): addr is string => typeof addr === "string")
              : [],
            keyCreated: message.keyCreated === true,
          }
        : undefined;
    case "staged":
      return typeof message.endpointKey === "string" || message.endpointKey === null
        ? { type: "staged", endpointKey: message.endpointKey }
        : undefined;
    case "pong":
      return typeof message.id === "number" && typeof message.rssBytes === "number"
        ? { type: "pong", id: message.id, rssBytes: message.rssBytes }
        : undefined;
    case "state":
      return typeof message.relayOnline === "boolean" && typeof message.connections === "number"
        ? {
            type: "state",
            relayOnline: message.relayOnline,
            ...(typeof message.relayUrl === "string" ? { relayUrl: message.relayUrl } : {}),
            connections: message.connections,
            relayDenied: typeof message.relayDenied === "string" ? message.relayDenied : null,
            relayError: typeof message.relayError === "string" ? message.relayError : null,
          }
        : undefined;
    default:
      return undefined;
  }
}
