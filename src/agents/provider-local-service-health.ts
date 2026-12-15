import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isLoopbackIpAddress } from "@openclaw/net-policy/ip";

// Use a literal only for an owned HTTP child whose configured alias resolves
// exclusively to loopback and includes an actual listener. Keep the guarded fetch.
export async function resolveLoopbackHealthUrl(
  raw: string,
  listeners: readonly string[],
  resolve: (name: string) => Promise<readonly { address: string }[]> = (name) =>
    lookup(name, { all: true }),
): Promise<string> {
  const url = URL.parse(raw);
  if (
    !url ||
    url.protocol !== "http:" ||
    url.username ||
    url.password ||
    url.hostname === "localhost" ||
    isIP(url.hostname.replace(/^\[|\]$/gu, ""))
  ) {
    return raw;
  }
  const addresses = await resolve(url.hostname).catch(() => []);
  if (!addresses.length || !addresses.every(({ address }) => isLoopbackIpAddress(address))) {
    return raw;
  }
  const match = addresses.find(({ address }) => listeners.includes(address));
  if (!match) {
    return raw;
  }
  url.hostname = isIP(match.address) === 6 ? "[" + match.address + "]" : match.address;
  return url.href;
}
