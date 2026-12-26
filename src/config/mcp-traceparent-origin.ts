export function parseMcpTraceparentOrigin(value: unknown): string | undefined {
  const origin = typeof value === "string" ? value.trim() : "";
  if (!/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(origin)) {
    return undefined;
  }
  return URL.parse(origin)?.origin;
}
