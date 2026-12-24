export function parseMcpTraceparentOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) {
    return undefined;
  }
  return URL.parse(value)?.origin;
}
