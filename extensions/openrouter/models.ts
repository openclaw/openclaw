import { normalizeOpenRouterModelFamilyId } from "openclaw/plugin-sdk/model-ref-parse";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";

const OPENROUTER_MISTRAL_MODEL_PREFIXES = [
  "mistralai/",
  "mistral/",
  "mistral-",
  "codestral-",
  "devstral-",
  "ministral-",
  "mixtral-",
  "pixtral-",
  "voxtral-",
] as const;
const OPENROUTER_MODEL_PREFIX = "openrouter/";

// Short OpenRouter model refs surfaced by OpenClaw (e.g. `models list`) that are
// not native OpenRouter routes. The upstream API expects the namespaced slug.
const OPENROUTER_SHORT_TO_API_MODEL_ID = new Map([
  ["openrouter/deepseek-v4-flash", "deepseek/deepseek-v4-flash"],
  ["openrouter/deepseek-v4-pro", "deepseek/deepseek-v4-pro"],
]);

const OPENROUTER_ROUTING_SUFFIXES = new Set(["nitro", "floor", "exacto", "online"]);

// Routing suffixes select endpoints per request and never have catalog rows.
// Catalog variants such as `:free` or `:thinking` are distinct rows and stay.
export function stripOpenRouterRoutingSuffixes(modelId: string): string {
  const [slug, ...suffixes] = modelId.split(":");
  return [slug, ...suffixes.filter((suffix) => !OPENROUTER_ROUTING_SUFFIXES.has(suffix))].join(":");
}

function expandOpenRouterModelAlias(modelId: unknown): string | undefined {
  if (typeof modelId !== "string") {
    return undefined;
  }
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  if (!normalized.startsWith(OPENROUTER_MODEL_PREFIX)) {
    return normalized;
  }
  // Routing suffixes select providers. Catalog variants such as :free are
  // distinct models and must not inherit a short alias by dropping the variant.
  const slug = stripOpenRouterRoutingSuffixes(normalized);
  const expanded = OPENROUTER_SHORT_TO_API_MODEL_ID.get(slug);
  return expanded ? expanded + normalized.slice(slug.length) : normalized;
}

export function resolveOpenRouterModelFamilyId(modelId: unknown): string | undefined {
  return normalizeOpenRouterModelFamilyId(expandOpenRouterModelAlias(modelId));
}

export function normalizeOpenRouterApiModelId(modelId: unknown): string | undefined {
  const normalized = expandOpenRouterModelAlias(modelId);
  if (!normalized?.startsWith(OPENROUTER_MODEL_PREFIX)) {
    return normalized;
  }
  const unprefixed = normalized.slice(OPENROUTER_MODEL_PREFIX.length);
  // `openrouter/` is both a provider qualifier and an upstream namespace.
  // Strip it only when the remainder is still a namespaced API model id.
  return unprefixed.includes("/") ? unprefixed : normalized;
}

export function isOpenRouterMistralModelId(modelId: unknown): boolean {
  const normalized = resolveOpenRouterModelFamilyId(modelId);
  return Boolean(
    normalized && OPENROUTER_MISTRAL_MODEL_PREFIXES.some((prefix) => normalized.startsWith(prefix)),
  );
}

export function isOpenRouterDeepSeekV4ModelId(modelId: unknown): boolean {
  // Point releases (v4.1, ...) share the V4 reasoning-replay contract.
  return /^deepseek\/deepseek-v4(?:\.\d+)?-(?:flash|pro)(?:-\d{4,8})?(?::[^/]*)?$/.test(
    resolveOpenRouterModelFamilyId(modelId) ?? "",
  );
}
