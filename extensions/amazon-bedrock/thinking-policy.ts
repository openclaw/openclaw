import {
  resolveClaudeFable5ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type { ModelThinkingLevel } from "openclaw/plugin-sdk/llm";
import type {
  ProviderDefaultThinkingPolicyContext,
  ProviderRuntimeModel,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";
import {
  resolveClaudeNativeThinkingLevelMap,
  supportsClaudeNativeMaxEffort,
  usesClaude5RequestContract,
} from "openclaw/plugin-sdk/provider-model-shared";
import { AMAZON_BEDROCK_ERGO_DEFAULT_THINKING_LEVEL } from "./model-profiles/ergo.generated.js";

export const AMAZON_ERGO_ID = "amazon.ergo-1.0";

// Discovery can supply the backing for an opaque inference profile. A conflicting
// declared backing must never receive the effort intended for a different model.
export function matchesAmazonErgoProfile(modelId: string, canonicalModelId: unknown) {
  return canonicalModelId === undefined
    ? isAmazonErgoModel({ id: modelId })
    : canonicalModelId === AMAZON_ERGO_ID;
}

export function isAmazonErgoModel(model: Pick<ProviderRuntimeModel, "id" | "params">): boolean {
  const id = model.id
    .split("/")
    .at(-1)
    ?.replace(/^(?:us|global)\./, "");
  return id === AMAZON_ERGO_ID || model.params?.canonicalModelId === AMAZON_ERGO_ID;
}

export type BedrockReasoningReplay = "claude" | "native" | "omit" | "unknown";

// First-generation Nova rejects reasoning in message history, AWS's DeepSeek-R1 multi-turn
// example removes it, and gpt-oss writes replayed reasoning into its visible answer:
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-deepseek.html
const REASONING_REPLAY_OMITTED = /\bnova-(?:micro|lite|pro|premier)\b|deepseek[.-]r1|gpt-oss/iu;

function classifyReasoningReplay(modelId: string): BedrockReasoningReplay {
  if (REASONING_REPLAY_OMITTED.test(modelId)) {
    return "omit";
  }
  const namesModel = modelId.split("/").at(-1)?.includes(".") === true;
  if (!namesModel && /^arn:/iu.test(modelId)) {
    return "unknown";
  }
  if (resolveClaudeModelIdentity({ id: modelId }).startsWith("claude-")) {
    return "claude";
  }
  return namesModel ? "native" : "unknown";
}

export function resolveBackingReasoningReplay(modelIds: string[]): BedrockReasoningReplay {
  const [first = "unknown", ...others] = new Set(modelIds.map(classifyReasoningReplay));
  return others.length === 0 ? first : [first, ...others].includes("omit") ? "omit" : "unknown";
}

export function resolveReasoningReplay(
  model: Pick<ProviderRuntimeModel, "id" | "params">,
): BedrockReasoningReplay {
  const byId = classifyReasoningReplay(model.id);
  const canonicalModelId = model.params?.canonicalModelId;
  if (byId !== "unknown" || typeof canonicalModelId !== "string") {
    return byId;
  }
  const configured = classifyReasoningReplay(canonicalModelId);
  return configured === "claude" ? "unknown" : configured;
}

export function isClaude5BedrockModel(model: Pick<ProviderRuntimeModel, "id" | "params">): boolean {
  return usesClaude5RequestContract(model);
}

export function supportsBedrockNativeMaxEffort(
  modelId: string,
  params?: Record<string, unknown>,
): boolean {
  const modelRef = { id: modelId, params };
  return isClaude5BedrockModel(modelRef) || supportsClaudeNativeMaxEffort(modelRef);
}

export function resolveBedrockNativeThinkingLevelMap(
  modelId: string,
  params?: Record<string, unknown>,
  reasoning?: boolean,
): ProviderRuntimeModel["thinkingLevelMap"] | undefined {
  const modelRef = { id: modelId, params };
  if (isAmazonErgoModel(modelRef)) {
    return { off: null, minimal: null, xhigh: "xhigh", max: "max" };
  }
  if (reasoning && resolveOpenAiGptConverseModel(modelId, params)) {
    return { xhigh: "xhigh", max: "max" };
  }
  if (resolveClaudeFable5ModelIdentity(modelRef) || resolveClaudeMythos5ModelIdentity(modelRef)) {
    return { off: "low", minimal: "low", xhigh: "xhigh", max: "max" };
  }
  if (resolveClaudeOpus5ModelIdentity(modelRef)) {
    return { xhigh: "xhigh", max: "max" };
  }
  if (resolveClaudeSonnet5ModelIdentity(modelRef)) {
    return { off: "low", minimal: "low", xhigh: "xhigh", max: "max" };
  }
  return resolveClaudeNativeThinkingLevelMap(modelRef);
}

const nativeEffortLevels = [
  { id: "low" },
  { id: "medium" },
  { id: "high" },
  { id: "xhigh" },
  { id: "max" },
] as const;

const openAiGptOffEfforts = new Map<string, "low" | "none">([
  ["openai.gpt-5.6-sol", "none"],
  ["openai.gpt-6-luna", "none"],
  ["openai.gpt-6-sol", "none"],
  ["openai.gpt-6.1-sol", "low"],
  ["openai.gpt-6.2-sol", "low"],
]);

export function resolveOpenAiGptConverseModel(modelId: string, params?: Record<string, unknown>) {
  const canonical = params?.canonicalModelId;
  const id = (typeof canonical === "string" ? canonical : modelId)
    .trim()
    .toLowerCase()
    .split("/")
    .at(-1)
    ?.replace(/^(?:us|us-gov|eu|apac|jp|au|ca|in|global)\./, "")
    .replace(/-v\d+:\d+$/, "");
  return id ? openAiGptOffEfforts.get(id) : undefined;
}

export function resolveBedrockGptEffort(
  model: Pick<ProviderRuntimeModel, "id" | "params" | "reasoning" | "thinkingLevelMap">,
  level?: ModelThinkingLevel,
): string | undefined {
  const offEffort = model.reasoning
    ? resolveOpenAiGptConverseModel(model.id, model.params)
    : undefined;
  if (!offEffort || !level) {
    return undefined;
  }
  const mapped = model.thinkingLevelMap?.[level];
  const effort = mapped === undefined ? level : mapped;
  if (effort === "off" || effort === "none") {
    return offEffort;
  }
  if (effort === "minimal") {
    return "low";
  }
  return nativeEffortLevels.find(({ id }) => id === effort)?.id;
}

export function resolveBedrockThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile {
  const { modelId, params } = ctx;
  if (isAmazonErgoModel({ id: modelId, params })) {
    const requested = nativeEffortLevels.find(
      ({ id }) => id === ctx.modelProfileDefaultThinkingLevel,
    )?.id;
    // Keep the catalog's existing omission rule when a custom ladder removes the
    // requested effort. Reintroducing it as a request would change admission.
    const admitted =
      requested !== undefined &&
      ctx.provider === "amazon-bedrock" &&
      ctx.agentRuntime === "openclaw" &&
      (ctx.api == null || ctx.api === "bedrock-converse-stream") &&
      matchesAmazonErgoProfile(modelId, params?.canonicalModelId) &&
      ctx.thinkingLevelMap?.[requested] !== null &&
      // Bare startup sees only the ID and reasoning flag. An opaque deployment
      // cannot use its backing's effort until model normalization enables reasoning.
      (ctx.reasoning === true || isAmazonErgoModel({ id: modelId }));
    return {
      levels: nativeEffortLevels,
      defaultLevel: AMAZON_BEDROCK_ERGO_DEFAULT_THINKING_LEVEL,
      ...(admitted ? { requestedDefaultLevel: requested } : {}),
      preserveWhenCatalogReasoningFalse: true,
    };
  }
  if (
    ctx.reasoning !== false &&
    (ctx.api == null || ctx.api === "bedrock-converse-stream") &&
    resolveOpenAiGptConverseModel(modelId, params)
  ) {
    return { levels: [{ id: "off" }, { id: "minimal" }, ...nativeEffortLevels] };
  }
  return resolveClaudeThinkingProfile(modelId.trim(), params, { includeNativeMax: true });
}
