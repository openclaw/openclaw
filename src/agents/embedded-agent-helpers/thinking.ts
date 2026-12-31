import { clampThinkingLevel } from "@openclaw/ai/internal/runtime";
import {
  ownsThinkingProfile,
  resolveOpenAIThinkingApi,
} from "@openclaw/model-catalog-core/model-catalog-types";
import { resolveAgentReasoningOption } from "../../../packages/agent-core/src/reasoning.js";
import { normalizeOpenAIReasoningEffort } from "../../../packages/ai/src/providers/openai-reasoning-effort.js";
import { resolveOpenAIRequestReasoning } from "../../../packages/ai/src/providers/openai-request-reasoning.js";
import { prepareOpenAICompletionsReasoning } from "../../../packages/ai/src/transports/openai-completions-params.js";
import { toThinkingCatalogEntry } from "../../auto-reply/thinking.js";
import {
  ALL_THINKING_LEVELS,
  THINKING_LEVEL_RANKS,
  isProviderThinkLevel,
  normalizeThinkLevel,
  type ThinkLevel,
} from "../../auto-reply/thinking.shared.js";
import type { Model } from "../../llm/types.js";
import { readAccountReasoningEfforts } from "../../plugins/provider-thinking-attempt.js";
import type { ApiRejection } from "../../shared/assistant-error-format.js";
import { mapThinkingLevel } from "../embedded-agent-runner/utils.js";
import { readSupportedThinkingValues, selectProviderRejection } from "./thinking-rejection.js";

type ThinkingRetryInput = Partial<ApiRejection> & {
  responseApi?: string;
  thinkingExplicit?: boolean;
  model?: Model;
  attempted: Set<ThinkLevel>;
  retryOnLevel?: ThinkLevel;
  canRetry?: (level: ThinkLevel) => boolean;
};

export function pickFallbackThinkingLevel(params: ThinkingRetryInput): ThinkLevel | undefined {
  const { model, responseApi } = params;
  const accountEfforts =
    model && (responseApi === undefined || responseApi === model.api)
      ? readAccountReasoningEfforts(model)
      : undefined;
  return resolveProviderThinkingRetry(params, accountEfforts)?.level;
}

// A rejected body stays rejected even if the offered alternative is unavailable.
// Another request from the same compaction may still trigger a retry.
export function resolveThinkingRetry(params: ThinkingRetryInput) {
  return resolveProviderThinkingRetry(params);
}

function resolveProviderThinkingRetry(
  params: ThinkingRetryInput,
  accountEfforts?: readonly string[],
) {
  const selection = selectProviderRejection(params);
  const rejection = selection.kind === "selected" ? selection.thinking : undefined;
  if (!rejection || rejection.kind === "summary") {
    return undefined;
  }
  if (rejection.kind === "unsupported-effort") {
    return { level: undefined };
  }
  const { raw, requiresReasoning } = rejection;
  const supported = readSupportedThinkingValues(raw);
  if (!requiresReasoning && !supported.length && !/not supported/i.test(raw)) {
    // The classifier has confirmed the rejection. No offer means there is
    // no next level here, even if another summary triggers a retry.
    return { level: undefined };
  }
  return { level: selectAllowedLevel(params, supported, requiresReasoning, accountEfforts) };
}

function selectAllowedLevel(
  params: ThinkingRetryInput,
  supported: readonly string[],
  requiresReasoning: boolean,
  accountEfforts: readonly string[] | undefined,
): ThinkLevel | undefined {
  // The managed Completions transport can redirect a tool turn to Responses.
  // Use the API reported by the failed request instead of predicting the route.
  const api =
    resolveOpenAIThinkingApi(params.responseApi) ?? resolveOpenAIThinkingApi(params.model?.api);
  const selected = api ? params.model : undefined;
  const model = api && selected && api !== selected.api ? { ...selected, api } : selected;
  const completions = model && prepareOpenAICompletionsReasoning(model, params.thinkingExplicit);
  const switchOnly = completions?.switchOnly;
  const binary = switchOnly === "always";
  // A catalog-owned menu can list levels outside the session's supported
  // range. Plugins with their own menu still receive the original selection.
  const compat = model && toThinkingCatalogEntry(model).compat;
  const sessionOwned = ownsThinkingProfile(compat);
  const wireEffort = (level: ThinkLevel) => {
    if (!model || !isProviderThinkLevel(level)) {
      return level;
    }
    // Agent Core can replace off with an enabled option before the transport
    // applies the model's own mapping. Retry comparisons need both steps.
    const requested = mapThinkingLevel(level);
    const option = resolveAgentReasoningOption(
      model,
      sessionOwned ? clampThinkingLevel(model, requested) : requested,
    );
    const { effort, thinkingEnabled } = resolveOpenAIRequestReasoning(model, option);
    if (!thinkingEnabled) {
      // Omission, "off" and "none" are three different scalar requests.
      // A disabled boolean switch has only one representation.
      return switchOnly && thinkingEnabled === false
        ? "off"
        : effort && normalizeOpenAIReasoningEffort(effort);
    }
    if (binary) {
      return "on";
    }
    const value = effort ?? option ?? level;
    return normalizeOpenAIReasoningEffort(completions?.projectEffort(value) ?? value);
  };
  const accountAllows = (effort: string | undefined) =>
    effort === undefined || accountEfforts?.includes(effort) !== false;
  const attempted = new Set(Array.from(params.attempted, wireEffort));
  if (!requiresReasoning && !supported.length) {
    const effort = wireEffort("off");
    return !compat?.thinkingRequired &&
      !attempted.has(effort) &&
      accountAllows(effort) &&
      params.canRetry?.("off") !== false
      ? "off"
      : undefined;
  }
  const candidates = ALL_THINKING_LEVELS.filter(
    (level) => isProviderThinkLevel(level) && params.canRetry?.(level) !== false,
  )
    .map((level) => ({ level, effort: wireEffort(level) }))
    // An admitted level can still encode a disabled effort. It cannot
    // satisfy a required-thinking route, even if the error suggests it.
    .filter(
      ({ level, effort }) =>
        !(requiresReasoning || compat?.thinkingRequired) ||
        (level !== "off" && effort !== "off" && effort !== "none"),
    );
  const advertised = new Set(
    supported.map((value) => {
      const level = normalizeThinkLevel(value);
      if (binary && level && isProviderThinkLevel(level) && level !== "off") {
        // A switch-only endpoint cannot distinguish two enabled tiers.
        // Respect the offered name when available, otherwise use the switch.
        return candidates.some((c) => c.level === level && c.effort === "on") ? level : "on";
      }
      if (!model || binary) {
        return level ?? value;
      }
      // A scalar provider may name an effort "extra-high" or "on". Match
      // literal identifiers first and reserve switch aliases for switches.
      const exact = normalizeOpenAIReasoningEffort(value);
      if (attempted.has(exact) || candidates.some(({ effort }) => effort === exact)) {
        return exact;
      }
      if (/^(?:on|enabled?)$/iu.test(value)) {
        // A provider switch can be represented by a logical tier. Honor
        // literal scalar mappings first and never invent a tier on a proxy.
        const alias = completions && params.retryOnLevel;
        return alias && candidates.some((c) => c.level === alias && c.effort === alias)
          ? alias
          : exact;
      }
      // Responses can advertise logical off while accepting only "none".
      if (exact === "off" && candidates.some((c) => c.level === "off" && c.effort === "none")) {
        return "none";
      }
      return level && level !== "off" ? level : exact;
    }),
  );
  if (!requiresReasoning) {
    // Keep provider order and prefer the named level over equivalent aliases.
    for (const entry of advertised) {
      if (attempted.has(entry)) {
        continue;
      }
      const value = entry === "none" ? "off" : entry;
      // An omitted field can restore the endpoint's default. Prefer an
      // explicit disabled effort if any eligible level actually sends it.
      const exact = candidates.filter(({ effort }) => effort === entry);
      const matches = exact.length
        ? exact
        : candidates.filter(
            ({ level, effort }) =>
              !attempted.has(effort) &&
              ((value === "off" &&
                ((switchOnly && effort === "off") || (level === "off" && effort === undefined))) ||
                (binary && effort === "on" && level === value)),
          );
      const eligibleMatches = matches.filter(({ effort }) => accountAllows(effort));
      const preferred = binary && value === "on" ? "low" : value;
      const match = eligibleMatches.find(({ level }) => level === preferred) ?? eligibleMatches[0];
      if (match) {
        return match.level;
      }
    }
    return undefined;
  }
  // Mandatory reasoning gets one try at the lowest eligible effort, even
  // when two logical levels encode the same value or reverse their order.
  let minimum: { level: ThinkLevel; effort: string; rank: number } | undefined;
  for (const { level, effort } of candidates) {
    if (
      !effort ||
      !accountAllows(effort) ||
      (advertised.size && !advertised.has(effort) && !(binary && advertised.has(level)))
    ) {
      continue;
    }
    const rank = THINKING_LEVEL_RANKS[ALL_THINKING_LEVELS.find((id) => id === effort) ?? level];
    if (!minimum || rank < minimum.rank) {
      minimum = { level, effort, rank };
    }
  }
  return minimum && !attempted.has(minimum.effort) ? minimum.level : undefined;
}
