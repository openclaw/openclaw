const DEFAULT_TELEGRAM_API_ROOT = "https://api.telegram.org";

const TELEGRAM_BOT_ENDPOINT_SEGMENT_RE = /^bot\d+:[^/]+$/u;

function isTelegramBotEndpointSegment(segment: string): boolean {
  try {
    return TELEGRAM_BOT_ENDPOINT_SEGMENT_RE.test(decodeURIComponent(segment));
  } catch {
    return TELEGRAM_BOT_ENDPOINT_SEGMENT_RE.test(segment);
  }
}

export function normalizeTelegramApiRoot(apiRoot?: string): string {
  const trimmed = apiRoot?.trim();
  if (!trimmed) {
    return DEFAULT_TELEGRAM_API_ROOT;
  }

  if (hasTelegramBotEndpointApiRoot(trimmed)) {
    throw new Error(
      "Telegram apiRoot must be the Bot API root without /bot<TOKEN>. Run openclaw doctor --fix to repair stored config.",
    );
  }
  return trimmed.replace(/\/+$/u, "");
}

/** True only for an API root whose authority is explicitly loopback. */
export function isTelegramLoopbackApiRoot(apiRoot?: string): boolean {
  if (!apiRoot?.trim()) {
    return false;
  }
  let hostname: string;
  try {
    hostname = new URL(apiRoot.trim()).hostname.toLowerCase().replace(/\.$/u, "");
  } catch {
    return false;
  }
  if (hostname === "localhost") {
    return true;
  }
  // WHATWG URL canonicalizes IPv6 literals (including expanded ::1) in hostname.
  if (hostname === "[::1]") {
    return true;
  }
  const ipv4 = hostname.split(".");
  return (
    ipv4.length === 4 &&
    ipv4.every((octet) => /^(?:0|[1-9]\d{0,2})$/u.test(octet) && Number(octet) <= 255) &&
    Number(ipv4[0]) === 127
  );
}

export function hasTelegramBotEndpointApiRoot(apiRoot: unknown): boolean {
  if (typeof apiRoot !== "string" || !apiRoot.trim()) {
    return false;
  }
  const segments = URL.parse(apiRoot.trim())?.pathname.split("/").filter(Boolean);
  const last = segments?.at(-1);
  return Boolean(last && isTelegramBotEndpointSegment(last));
}

export function extractTelegramApiMethod(input: unknown): string | null {
  const url =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.toString()
        : input instanceof Request
          ? input.url
          : null;
  const segments = URL.parse(url ?? "")
    ?.pathname.split("/")
    .filter(Boolean);
  return segments?.at(-1)?.toLowerCase() ?? null;
}
