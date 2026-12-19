import { isLoopbackHost } from "../gateway/net.js";

export function resolveDevicePairingJoinBaseUrl(payload: { url: string; urls?: string[] }): URL {
  for (const candidate of payload.urls ?? [payload.url]) {
    const parsed = new URL(candidate);
    if (
      parsed.protocol === "wss:" ||
      (parsed.protocol === "ws:" && isLoopbackHost(parsed.hostname))
    ) {
      parsed.protocol = parsed.protocol === "wss:" ? "https:" : "http:";
      return parsed;
    }
  }
  throw new Error(
    "Join URLs require a TLS gateway endpoint, except for loopback. Use the setup code directly for plaintext LAN pairing.",
  );
}
