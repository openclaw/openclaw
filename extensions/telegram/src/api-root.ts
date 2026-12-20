import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { parseStrictPositiveInteger } from "openclaw/plugin-sdk/number-runtime";
import type { TelegramThreadSpec } from "./thread-spec.js";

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

// A forum or channel inbox can be reached by several bots on one server.
// Keep the default endpoint implicit in existing public topic references.
export function telegramSharedTopicOwnerId(endpoint: string) {
  return endpoint === "telegram" ? undefined : endpoint;
}

export function telegramTopicOwnerId(
  scope: TelegramThreadSpec["scope"],
  endpoint: string,
  botUserId?: number,
) {
  if (scope === "forum") {
    return telegramSharedTopicOwnerId(endpoint);
  }
  if (scope !== "dm" || !botUserId) {
    return undefined;
  }
  return endpoint === "telegram" ? String(botUserId) : `${botUserId}.${endpoint}`;
}

export function telegramTopicDeliveryOwner(owner: string | null | undefined, direct: boolean) {
  if (!direct && (owner === null || (owner !== "telegram" && isTelegramApiEndpointId(owner)))) {
    return { expectedApiEndpointId: owner ?? "telegram", expectedBotUserId: undefined };
  }
  if (direct && owner) {
    const [bot, endpoint = "telegram"] = owner.split(".");
    const id = parseStrictPositiveInteger(bot);
    if (
      id &&
      isTelegramApiEndpointId(endpoint) &&
      telegramTopicOwnerId("dm", endpoint, id) === owner
    ) {
      return { expectedApiEndpointId: endpoint, expectedBotUserId: id };
    }
  }
  throw new Error("Invalid Telegram topic owner. Select the topic again before sending.");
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
