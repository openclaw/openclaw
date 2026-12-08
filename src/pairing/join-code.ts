import { isLoopbackHost } from "../gateway/net.js";

export const DEVICE_PAIRING_JOIN_CODE_BYTES = 16;

const DEVICE_PAIRING_JOIN_CODE_RE = /^[A-Za-z0-9_-]{22}$/u;

export function isDevicePairingJoinCode(value: string): boolean {
  return DEVICE_PAIRING_JOIN_CODE_RE.test(value);
}

export async function parseDevicePairingJoinRequestPath(
  pathname: string,
  isAdvertisedContextPath: (contextPath: string) => boolean | Promise<boolean>,
): Promise<string | null> {
  const bare = pathname.endsWith("/j");
  const markerIndex = bare ? pathname.length - 2 : pathname.lastIndexOf("/j/");
  if (markerIndex < 0) {
    return null;
  }
  const shortcode = bare ? "" : pathname.slice(markerIndex + 3);
  if (shortcode && !isDevicePairingJoinCode(shortcode)) {
    return null;
  }
  return (await isAdvertisedContextPath(pathname.slice(0, markerIndex))) ? shortcode : null;
}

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
