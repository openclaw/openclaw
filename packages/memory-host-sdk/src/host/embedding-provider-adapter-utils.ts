import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import type { EmbeddingProviderCreateOptions } from "../../../../src/plugins/embedding-provider-types.js";

const NATIVE_CHAT_ONLY_SUBSCRIPTION_BASE_URL = "https://chatgpt.com/backend-api/codex";

export function normalizeEmbeddingDestinationKey(baseUrl: string): string | undefined {
  const parsed = URL.parse(baseUrl);
  if (!parsed) {
    return undefined;
  }
  const hostname = parsed.hostname.toLowerCase();
  const port = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  const pathname = parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/$/, "");
  return `${parsed.protocol}//${hostname}:${port}${pathname}${parsed.search}`;
}

function isNativeChatOnlySubscriptionRoute(
  api: string | undefined,
  baseUrl: string | undefined,
): boolean {
  return (
    api === "openai-chatgpt-responses" &&
    normalizeEmbeddingDestinationKey(NATIVE_CHAT_ONLY_SUBSCRIPTION_BASE_URL) ===
      normalizeEmbeddingDestinationKey(baseUrl ?? "")
  );
}

export function resolveRemoteEmbeddingBaseUrl(params: {
  provider: string;
  options: Pick<EmbeddingProviderCreateOptions, "config" | "remote">;
  defaultBaseUrl: string;
}): {
  baseUrl: string;
  providerBaseUrl: string;
} {
  const remoteBaseUrl = normalizeOptionalString(params.options.remote?.baseUrl);
  const providerConfig = params.options.config.models?.providers?.[params.provider];
  const providerBaseUrl = isNativeChatOnlySubscriptionRoute(
    normalizeOptionalString(providerConfig?.api),
    normalizeOptionalString(providerConfig?.baseUrl),
  )
    ? params.defaultBaseUrl
    : normalizeOptionalString(providerConfig?.baseUrl) || params.defaultBaseUrl;
  return {
    baseUrl: remoteBaseUrl || providerBaseUrl,
    providerBaseUrl,
  };
}

export function isMissingEmbeddingApiKeyError(err: unknown): boolean {
  return err instanceof Error && err.message.includes("No API key found for provider");
}

export function sanitizeEmbeddingCacheHeaders(
  headers: Record<string, string>,
  excludedHeaderNames: string[],
): Array<[string, string]> {
  const excluded = new Set(
    excludedHeaderNames.map((name) => normalizeLowercaseStringOrEmpty(name)),
  );
  return Object.entries(headers)
    .filter(([key]) => !excluded.has(normalizeLowercaseStringOrEmpty(key)))
    .toSorted(([a], [b]) => a.localeCompare(b));
}

export function mapBatchEmbeddingsByIndex(
  byCustomId: Map<string, number[]>,
  count: number,
): number[][] {
  const embeddings: number[][] = [];
  for (let index = 0; index < count; index += 1) {
    embeddings.push(byCustomId.get(String(index)) ?? []);
  }
  return embeddings;
}
