import { isSharedArrayBuffer, isUint8Array } from "node:util/types";
import type { Bytes } from "../../../packages/openclaw-id-protocol/src/bytes.js";
import {
  isIrohEndpointKey,
  type IrohEndpointKey,
} from "../../../packages/openclaw-id-protocol/src/keys.js";

export const TUNNEL_CHANNEL_ID_HEADER = "x-openclaw-id-channel-id";
export const CHANNEL_BYTES = { hello: 32, challenge: 4659, response: 4691, receipt: 4627 } as const;

type ChannelHello = {
  id: number;
  clientKey: IrohEndpointKey;
  serverKey: IrohEndpointKey;
  channelBinding: Bytes;
  hello: Bytes;
};

export type AnswerBrowserChannel = (input: ChannelHello & { signal: AbortSignal }) => Promise<{
  challenge: Bytes;
  finish(response: Bytes): Promise<Bytes>;
}>;

export type TunnelChannelRequest =
  | ({ type: "channel-hello" } & ChannelHello)
  | { type: "channel-response"; id: number; response: Bytes }
  | { type: "channel-cancel"; id: number };

export type TunnelChannelReply =
  | { type: "channel-challenge"; id: number; challenge: Bytes }
  | { type: "channel-accepted"; id: number; receipt: Bytes }
  | { type: "channel-refused"; id: number };

export function isChannelBytes(value: unknown, length: number): value is Bytes {
  return isUint8Array(value) && value.byteLength === length && !isSharedArrayBuffer(value.buffer);
}

export const TUNNEL_EXIT_UNAVAILABLE = 78;
export const TUNNEL_EXIT_KEY_REFUSED = 77;
export const TUNNEL_EXIT_KEY_MISSING = 76;
export const TUNNEL_EXIT_KEY_MISMATCH = 75;

export const TUNNEL_STAGE_ARG = "--stage";
export const TUNNEL_CHECK_ARG = "--check";

export type TunnelStageMessage =
  | { type: "stage"; keyPath: string }
  | { type: "discard"; keyPath: string; keep: string };

type TunnelStagedMessage = { type: "staged"; endpointKey: string | null };

export type TunnelStartMessage = {
  type: "start";
  browserChannel?: true;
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
  | TunnelChannelReply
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
  | TunnelChannelRequest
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
    case "channel-hello":
    case "channel-response":
    case "channel-cancel": {
      const { id, clientKey, serverKey, channelBinding, hello, response } = message;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1) {
        return undefined;
      }
      if (message.type === "channel-cancel") {
        return { type: message.type, id };
      }
      if (message.type === "channel-response") {
        return isChannelBytes(response, CHANNEL_BYTES.response)
          ? { type: message.type, id, response }
          : undefined;
      }
      return isIrohEndpointKey(clientKey) &&
        isIrohEndpointKey(serverKey) &&
        clientKey !== serverKey &&
        isChannelBytes(channelBinding, 32) &&
        isChannelBytes(hello, CHANNEL_BYTES.hello)
        ? { type: message.type, id, clientKey, serverKey, channelBinding, hello }
        : undefined;
    }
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
