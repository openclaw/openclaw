const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function hasUnsafeTokenChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function validateCoordinatorToken(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("Coordinator token must be a non-empty single-line string.");
  }
  const trimmed = raw.trim();
  if (!trimmed || hasUnsafeTokenChar(trimmed)) {
    throw new Error("Coordinator token must not contain whitespace or control characters.");
  }
  return trimmed;
}

export function normalizeCoordinatorUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim() || hasUnsafeTokenChar(raw.trim())) {
    throw new Error("Invalid coordinator URL.");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error("Invalid coordinator URL.");
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error("Coordinator URL must not include credentials, query strings, or fragments.");
  }
  const protocol = parsed.protocol.toLowerCase();
  const host = parsed.hostname.toLowerCase();
  const loopback = LOOPBACK_HOSTS.has(host);
  if (protocol !== "https:" && !(protocol === "http:" && loopback)) {
    throw new Error("Coordinator URL must use https:// (or http:// on loopback).");
  }
  const pathname = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${pathname}`;
}
