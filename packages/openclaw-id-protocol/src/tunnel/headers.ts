import { bytesToHex, utf8 } from "../bytes.js";
import { sha256 } from "../crypto.js";
import type { IrohEndpointKey } from "../keys.js";
import { SYNTHETIC_PEER_PREFIX } from "./constants.js";
import type { HeaderPair } from "./types.js";

export const HOP_BY_HOP_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-authenticate",
  "proxy-authorization",
  "host",
] as const;

export const CLIENT_IDENTITY_HEADERS = [
  "x-forwarded-user",
  "x-forwarded-email",
  "x-forwarded-groups",
  "x-forwarded-preferred-username",
  "x-openclaw-scopes",
  "remote-user",
  "x-remote-user",
  "x-real-ip",
] as const;

export const STRIPPED_HEADER_PREFIXES = [
  "x-forwarded-",
  "x-openclaw-id-",
  "x-tcid-",
  "cf-access-",
  "tailscale-",
] as const;

export const WS_HANDSHAKE_HEADERS = [
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
] as const;

export const INGRESS_HEADERS = {
  peerKey: "x-openclaw-id-peer-key",
  proxyToken: "x-openclaw-id-proxy-token",
  forwardedFor: "x-forwarded-for",
  forwardedProto: "x-forwarded-proto",
  forwardedHost: "x-forwarded-host",
} as const;

export function isStrippedRequestHeader(
  name: string,
  kind: "http" | "ws",
  connectionTokens: ReadonlySet<string> = new Set(),
): boolean {
  const lower = name.toLowerCase();
  const listed = (headers: readonly string[]) => headers.includes(lower);
  return (
    listed(HOP_BY_HOP_HEADERS) ||
    listed(CLIENT_IDENTITY_HEADERS) ||
    connectionTokens.has(lower) ||
    lower === "content-length" ||
    lower === "forwarded" ||
    STRIPPED_HEADER_PREFIXES.some((prefix) => lower.startsWith(prefix)) ||
    (kind === "ws" && listed(WS_HANDSHAKE_HEADERS))
  );
}

export function stripClientHeaders(headers: HeaderPair[], kind: "http" | "ws"): HeaderPair[] {
  const tokens = new Set<string>();
  for (const [name, value] of headers) {
    if (name.toLowerCase() === "connection") {
      for (const token of value.split(",")) {
        tokens.add(token.trim().toLowerCase());
      }
    }
  }
  return headers.filter(([name]) => !isStrippedRequestHeader(name, kind, tokens));
}

export async function syntheticPeerAddress(peerKey: IrohEndpointKey): Promise<string> {
  const digest = bytesToHex(await sha256(utf8(peerKey.slice("iroh:".length))));
  const groups: string[] = [];
  for (let i = 0; i < 20; i += 4) {
    groups.push(Number.parseInt(digest.slice(i, i + 4), 16).toString(16));
  }
  return `${SYNTHETIC_PEER_PREFIX}:${groups.join(":")}`;
}
