import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";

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

export function isTelegramApiEndpointId(value: unknown): value is string {
  return value === "telegram" || (typeof value === "string" && /^[a-f0-9]{32}$/u.test(value));
}

// grammY appends /bot… to this prefix. Keep proxy paths distinct, but treat
// equivalent hosts and default ports alike. Never expose a private URL in a command.
export function telegramApiEndpointId(apiRoot?: string): string {
  const prefix = new URL(`${normalizeTelegramApiRoot(apiRoot)}/`).href;
  return prefix === DEFAULT_TELEGRAM_API_ROOT + "/" ? "telegram" : sha256Hex(prefix).slice(0, 32);
}

// Persist this same opaque owner on inbound, directory and imported rows so
// the Gateway never joins a private name to another Bot API's topic.
export function telegramPrivateTopicOwnerId(botUserId: number | undefined, endpoint: string) {
  if (!botUserId) {
    return undefined;
  }
  return endpoint === "telegram" ? String(botUserId) : `${botUserId}.${endpoint}`;
}

export function isTelegramCloudApiRoot(apiRoot?: string): boolean {
  return new URL(normalizeTelegramApiRoot(apiRoot)).hostname === "api.telegram.org";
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
