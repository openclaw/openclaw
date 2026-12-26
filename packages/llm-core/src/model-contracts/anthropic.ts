type ClaudeModelRef = {
  id?: string;
  params?: Record<string, unknown>;
};

type ClaudeListedCapability = "adaptiveThinking" | "disabledThinking" | "xhighEffort" | "maxEffort";

function readListedClaudeCapability(
  ref: ClaudeModelRef,
  capability: ClaudeListedCapability,
): boolean | undefined {
  const listed = ref.params?.claudeCapabilities;
  if (typeof listed !== "object" || listed === null) {
    return undefined;
  }
  const value: unknown = Reflect.get(listed, capability);
  return typeof value === "boolean" ? value : undefined;
}

export const CLAUDE_FABLE_5_THINKING_PROFILE = {
  levels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
  defaultLevel: "medium",
  preserveWhenCatalogReasoningFalse: true,
} as const;

export const CLAUDE_SONNET_5_THINKING_PROFILE = {
  levels: [
    { id: "off" },
    { id: "minimal" },
    { id: "low" },
    { id: "medium" },
    { id: "high" },
    { id: "xhigh" },
    { id: "adaptive" },
    { id: "max" },
  ],
  defaultLevel: "high",
} as const;

export const CLAUDE_OPUS_5_THINKING_PROFILE = CLAUDE_SONNET_5_THINKING_PROFILE;

export const CLAUDE_OPUS_55_THINKING_PROFILE = CLAUDE_FABLE_5_THINKING_PROFILE;

export const CLAUDE_SONNET_55_THINKING_PROFILE = {
  levels: [
    { id: "off" },
    { id: "low" },
    { id: "medium" },
    { id: "high" },
    { id: "xhigh" },
    { id: "max" },
  ],
  defaultLevel: "high",
} as const;

export const CLAUDE_HAIKU_55_THINKING_PROFILE = {
  ...CLAUDE_SONNET_55_THINKING_PROFILE,
  defaultLevel: "medium",
} as const;

function resolveClaude55Identity(
  normalized: string,
  family: "haiku" | "sonnet" | "opus",
): string | undefined {
  if (normalized === family || normalized === `${family}-5-5`) {
    return `claude-${family}-5-5`;
  }
  const match = /^claude-(haiku|sonnet|opus)-5-5(?=$|[^a-z0-9])/.exec(normalized);
  return match?.[1] === family ? normalized : undefined;
}

export function resolveClaudeHaiku55ModelIdentity(ref: ClaudeModelRef): string | undefined {
  return resolveClaude55Identity(resolveClaudeModelIdentity(ref), "haiku");
}

export function resolveClaudeModelIdentity(ref: ClaudeModelRef): string {
  const configuredCanonicalModelId =
    typeof ref.params?.canonicalModelId === "string" ? ref.params.canonicalModelId : undefined;
  const modelId = (configuredCanonicalModelId ?? ref.id)?.trim().toLowerCase() ?? "";
  const unprefixed = modelId.startsWith("anthropic/")
    ? modelId.slice("anthropic/".length)
    : modelId;
  const normalized = unprefixed.replace(/[._\s]+/g, "-");
  const match = /(?:^|[-/])(claude-[^/]+)$/.exec(normalized);
  if (normalized === "opus" || normalized === "sonnet") {
    return `claude-${normalized}-5-6`;
  }
  if (normalized === "opus-5-6" || normalized === "sonnet-5-6") {
    return `claude-${normalized}`;
  }
  return match?.[1] ?? normalized;
}

function matchClaudeModelIdentity(normalized: string, pattern: RegExp): string | undefined {
  const match = pattern.exec(normalized);
  return match ? normalized.slice(match.index + (match[0].startsWith("-") ? 1 : 0)) : undefined;
}

export function resolveClaudeFable5ModelIdentity(ref: ClaudeModelRef): string | undefined {
  return matchClaudeModelIdentity(
    resolveClaudeModelIdentity(ref),
    /(?:^|-)claude-fable-5(?=$|[^a-z0-9])/,
  );
}

export function resolveClaudeMythos5ModelIdentity(ref: ClaudeModelRef): string | undefined {
  return matchClaudeModelIdentity(
    resolveClaudeModelIdentity(ref),
    /(?:^|-)claude-mythos-5(?=$|[^a-z0-9])/,
  );
}

function resolveClaudeContractId(ref: ClaudeModelRef): string | undefined {
  const identity = resolveClaudeModelIdentity(ref);
  if (identity.startsWith("claude-")) {
    return identity;
  }
  return (
    resolveClaudeOpus5ModelIdentity(ref) ??
    resolveClaudeSonnet5ModelIdentity(ref) ??
    resolveClaudeHaiku55ModelIdentity(ref)
  );
}

function release(...ids: string[]): string {
  return String.raw`(?:${ids.join("|")})(?!-\d(?!\d))`;
}
function releases(...patterns: string[]): RegExp {
  return new RegExp(String.raw`(?:^|-)(?:${patterns.join("|")})(?=$|[^a-z0-9])`);
}
const PRE_CLAUDE_5 = String.raw`claude-(?:3|(?:opus|sonnet|haiku)-4)`;

const CLAUDE_UNBOUND_THINKING = releases(
  PRE_CLAUDE_5,
  release("claude-opus-5", "claude-sonnet-5", "claude-fable-5", "claude-mythos-5"),
  release("claude-mythos-preview"),
);

const CLAUDE_OPTIONAL_THINKING = releases(
  PRE_CLAUDE_5,
  release("claude-opus-5", "claude-sonnet-5", "claude-sonnet-5-5", "claude-haiku-5-5"),
);

const CLAUDE_WITHOUT_ADAPTIVE_THINKING = releases(
  String.raw`claude-(?:3|(?:opus|sonnet|haiku)-4(?:-[0-5](?!\d))?(?!-\d(?!\d)))`,
);

const CLAUDE_BEFORE_5_CONTRACT = releases(PRE_CLAUDE_5, release("claude-mythos-preview"));

const CLAUDE_ASSISTANT_PREFILL = releases(
  PRE_CLAUDE_5,
  release("claude-mythos-preview", "claude-fable-5", "claude-fable-5-1"),
  release("claude-mythos-5", "claude-mythos-5-1"),
);

const CLAUDE_WITHOUT_FAST_MODE = releases(
  release("claude-opus-5-6", "claude-sonnet-5-6"),
  String.raw`claude-(?:3|haiku-4|sonnet-4|opus-4(?!-8(?!\d)))`,
  release("claude-sonnet-5", "claude-sonnet-5-5", "claude-haiku-5-5"),
  release("claude-fable-5", "claude-fable-5-1"),
  release("claude-mythos-5", "claude-mythos-5-1", "claude-mythos-preview"),
);

const CLAUDE_SAMPLING_PARAMETERS = releases(
  String.raw`claude-(?:3|haiku-4|sonnet-4|opus-4(?!-[78](?!\d)))`,
);

export function bindsClaudeThinkingPrefix(ref: ClaudeModelRef): boolean {
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_UNBOUND_THINKING.test(id);
}

export function usesClaude5RequestContract(ref: ClaudeModelRef): boolean {
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_BEFORE_5_CONTRACT.test(id);
}

export function usesAnthropicModelOutputLimit(
  ref: ClaudeModelRef,
  hasDeclaredModelLimit: boolean,
): boolean {
  const id = resolveClaudeContractId(ref);
  return id === undefined ? hasDeclaredModelLimit : !CLAUDE_BEFORE_5_CONTRACT.test(id);
}

export const MODEL_CATALOG_LIMIT_POLICIES: ReadonlyMap<
  string,
  { preserveDiscoveredMaxTokens: (ref: ClaudeModelRef) => boolean }
> = new Map([
  [
    "anthropic-messages",
    { preserveDiscoveredMaxTokens: (ref) => resolveClaudeContractId(ref) === undefined },
  ],
]);

export function rejectsClaudeAssistantPrefill(ref: ClaudeModelRef): boolean {
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_ASSISTANT_PREFILL.test(id);
}

export function supportsClaudeInHistorySystemMessages(ref: ClaudeModelRef): boolean {
  return (
    resolveClaudeHaiku55ModelIdentity(ref) !== undefined ||
    resolveClaudeOpus5ModelIdentity(ref) !== undefined ||
    resolveClaudeSonnet5ModelIdentity(ref) !== undefined ||
    resolveClaudeFable5ModelIdentity(ref) !== undefined ||
    resolveClaudeMythos5ModelIdentity(ref) !== undefined ||
    /^claude-opus-4-8(?=$|[^a-z0-9])/.test(resolveClaudeModelIdentity(ref))
  );
}

export function requiresClaudeMandatoryAdaptiveThinking(ref: ClaudeModelRef): boolean {
  const disabledThinking = readListedClaudeCapability(ref, "disabledThinking");
  if (disabledThinking !== undefined) {
    return (
      !disabledThinking &&
      !requiresClaudeBetweenToolsThinking(ref) &&
      supportsClaudeAdaptiveThinking(ref)
    );
  }
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_OPTIONAL_THINKING.test(id);
}

export function resolveClaudeOpusSonnet56ModelIdentity(ref: ClaudeModelRef) {
  const id = resolveClaudeModelIdentity(ref);
  if (/^claude-opus-5-6(?=$|[^a-z0-9])/.test(id)) {
    return "claude-opus-5-6";
  }
  return /^claude-sonnet-5-6(?=$|[^a-z0-9])/.test(id) ? "claude-sonnet-5-6" : undefined;
}

export function resolveClaudeSonnet5ModelIdentity(ref: ClaudeModelRef): string | undefined {
  const normalized = resolveClaudeModelIdentity(ref);
  const sonnet55Identity = resolveClaude55Identity(normalized, "sonnet");
  if (sonnet55Identity) {
    return sonnet55Identity;
  }
  if (normalized === "sonnet-5") {
    return "claude-sonnet-5";
  }
  return matchClaudeModelIdentity(normalized, /(?:^|-)claude-sonnet-5(?=$|[^a-z0-9])/);
}

export function resolveClaudeSonnet55ModelIdentity(ref: ClaudeModelRef): string | undefined {
  return resolveClaude55Identity(resolveClaudeModelIdentity(ref), "sonnet");
}

export function requiresClaudeBetweenToolsThinking(ref: ClaudeModelRef): boolean {
  return resolveClaudeSonnet55ModelIdentity(ref) !== undefined;
}

export function resolveClaudeOpus5ModelIdentity(ref: ClaudeModelRef): string | undefined {
  const normalized = resolveClaudeModelIdentity(ref);
  const opus55Identity = resolveClaude55Identity(normalized, "opus");
  if (opus55Identity) {
    return opus55Identity;
  }
  if (normalized === "opus-5") {
    return "claude-opus-5";
  }
  return matchClaudeModelIdentity(normalized, /(?:^|-)claude-opus-5(?=$|[^a-z0-9])/);
}

export function resolveClaudeOpus55ModelIdentity(ref: ClaudeModelRef): string | undefined {
  return resolveClaude55Identity(resolveClaudeModelIdentity(ref), "opus");
}

export function isReleasedAdaptiveClaudeGeneration(ref: ClaudeModelRef): boolean {
  const modelId = resolveClaudeModelIdentity(ref);
  return (
    resolveClaudeHaiku55ModelIdentity(ref) !== undefined ||
    resolveClaudeOpus5ModelIdentity(ref) !== undefined ||
    resolveClaudeSonnet5ModelIdentity(ref) !== undefined ||
    /(?:^|-)claude-(?:fable-5|mythos-(?:5|preview)|opus-4-(?:6|7|8)|sonnet-4-6)(?=$|[^a-z0-9])/.test(
      modelId,
    )
  );
}

export function resolveClaudeMessagesThinkingProfile(ref: ClaudeModelRef) {
  if (resolveClaudeOpusSonnet56ModelIdentity(ref)) {
    return CLAUDE_FABLE_5_THINKING_PROFILE;
  }
  if (resolveClaudeHaiku55ModelIdentity(ref)) {
    return CLAUDE_HAIKU_55_THINKING_PROFILE;
  }
  if (resolveClaudeOpus55ModelIdentity(ref)) {
    return CLAUDE_OPUS_55_THINKING_PROFILE;
  }
  if (resolveClaudeSonnet55ModelIdentity(ref)) {
    return CLAUDE_SONNET_55_THINKING_PROFILE;
  }
  if (resolveClaudeFable5ModelIdentity(ref)) {
    return CLAUDE_FABLE_5_THINKING_PROFILE;
  }
  return undefined;
}

export function supportsClaudeAdaptiveThinking(ref: ClaudeModelRef): boolean {
  const listed = readListedClaudeCapability(ref, "adaptiveThinking");
  if (listed !== undefined) {
    return listed;
  }
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_WITHOUT_ADAPTIVE_THINKING.test(id);
}

export function supportsClaude1MContext(ref: ClaudeModelRef): boolean {
  return isReleasedAdaptiveClaudeGeneration(ref);
}

export function supportsClaudeFastMode(ref: ClaudeModelRef): boolean {
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_WITHOUT_FAST_MODE.test(id);
}

export function supportsClaudeNativeMaxEffort(ref: ClaudeModelRef): boolean {
  const listed = readListedClaudeCapability(ref, "maxEffort");
  if (listed !== undefined) {
    return listed;
  }
  const modelId = resolveClaudeModelIdentity(ref);
  return (
    resolveClaudeHaiku55ModelIdentity(ref) !== undefined ||
    resolveClaudeOpus5ModelIdentity(ref) !== undefined ||
    resolveClaudeSonnet5ModelIdentity(ref) !== undefined ||
    /(?:^|-)claude-(?:fable-5|mythos-5|opus-4-(?:6|7|8)|sonnet-4-6)(?=$|[^a-z0-9])/.test(modelId)
  );
}

export function supportsClaudeNativeXhighEffort(ref: ClaudeModelRef): boolean {
  const listed = readListedClaudeCapability(ref, "xhighEffort");
  if (listed !== undefined) {
    return listed;
  }
  const modelId = resolveClaudeModelIdentity(ref);
  return (
    resolveClaudeHaiku55ModelIdentity(ref) !== undefined ||
    resolveClaudeOpus5ModelIdentity(ref) !== undefined ||
    resolveClaudeSonnet5ModelIdentity(ref) !== undefined ||
    /(?:^|-)claude-(?:fable-5|mythos-5|opus-4-(?:7|8))(?=$|[^a-z0-9])/.test(modelId)
  );
}

export function requiresClaudeDefaultSampling(ref: ClaudeModelRef): boolean {
  const id = resolveClaudeContractId(ref);
  return id !== undefined && !CLAUDE_SAMPLING_PARAMETERS.test(id);
}

export function resolveClaudeNativeThinkingLevelMap(
  ref: ClaudeModelRef & {
    thinkingLevelMap?: Record<string, string | null | undefined>;
  },
): Record<string, string | null | undefined> | undefined {
  if (ref.thinkingLevelMap !== undefined) {
    return ref.thinkingLevelMap;
  }
  if (!supportsClaudeNativeMaxEffort(ref)) {
    return undefined;
  }
  return {
    xhigh: supportsClaudeNativeXhighEffort(ref) ? "xhigh" : null,
    max: "max",
  };
}
