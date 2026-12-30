import { hasHttpUrlPrefix, isHttpUrl } from "@openclaw/net-policy/url-protocol";

export function isHostedVideoUrl(value: string): boolean {
  return hasHttpUrlPrefix(value) && isHttpUrl(value);
}

export function canShareVideoUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || !["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    return false;
  }
  return !Array.from(url.searchParams.keys()).some((name) =>
    /^(?:key|(?:x[-_](?:goog[-_])?)?api[-_]?key|(?:access|auth)[-_]?token|authorization)$/iu.test(
      name,
    ),
  );
}
