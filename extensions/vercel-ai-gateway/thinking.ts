import type { ProviderThinkingProfile } from "openclaw/plugin-sdk/core";
import {
  matchesExactOrPrefix,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/provider-model-shared";
import { resolveEffortThinkingProfile } from "openclaw/plugin-sdk/provider-thinking-runtime";
import { normalizeLowercaseStringOrEmpty } from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveVendorModelRow } from "openclaw/plugin-sdk/vendor-model-row-runtime";

const UPSTREAM_OPENAI_PREFIX = "openai/";
const UPSTREAM_ANTHROPIC_PREFIX = "anthropic/";

const BASE_OPENAI_THINKING_LEVELS = [
  { id: "off" },
  { id: "minimal" },
  { id: "low" },
  { id: "medium" },
  { id: "high" },
] as const satisfies ProviderThinkingProfile["levels"];

const VERCEL_OPENAI_XHIGH_MODEL_IDS = [
  "gpt-5.5",
  "gpt-5.5-pro",
  "gpt-5.4",
  "gpt-5.4-pro",
  "gpt-5.4-mini",
  "gpt-5.4-nano",
  "gpt-5.3-codex",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.1-codex",
] as const;

function stripTrustedUpstreamPrefix(modelId: string, prefix: string): string | null {
  const normalized = normalizeLowercaseStringOrEmpty(modelId);
  if (!normalized.startsWith(prefix)) {
    return null;
  }
  const upstreamModelId = normalized.slice(prefix.length).trim();
  return upstreamModelId || null;
}

export function resolveVercelAiGatewayThinkingProfile(
  modelId: string,
  params?: Record<string, unknown>,
): ProviderThinkingProfile | undefined {
  const openAiModelId = stripTrustedUpstreamPrefix(modelId, UPSTREAM_OPENAI_PREFIX);
  if (openAiModelId) {
    const vendorProfile = resolveEffortThinkingProfile(
      resolveVendorModelRow({ provider: "vercel-ai-gateway", modelId })?.compat
        ?.supportedReasoningEfforts,
    );
    if (vendorProfile) {
      return {
        ...vendorProfile,
        levels: vendorProfile.levels.filter((level) => level.id !== "max"),
      };
    }
    return matchesExactOrPrefix(openAiModelId, VERCEL_OPENAI_XHIGH_MODEL_IDS)
      ? { levels: [...BASE_OPENAI_THINKING_LEVELS, { id: "xhigh" }] }
      : undefined;
  }

  const anthropicModelId = stripTrustedUpstreamPrefix(modelId, UPSTREAM_ANTHROPIC_PREFIX);
  if (anthropicModelId) {
    const profile = resolveClaudeThinkingProfile(anthropicModelId, params);
    // Returning a base-only provider profile would hide catalog compat metadata
    // from generic thinking resolution. Only take over when Claude has an
    // upstream-specific default or elevated level set.
    return profile.defaultLevel ||
      profile.levels.some(
        (level) => level.id === "adaptive" || level.id === "xhigh" || level.id === "max",
      )
      ? profile
      : undefined;
  }

  return undefined;
}
