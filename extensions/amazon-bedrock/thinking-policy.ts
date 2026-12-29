import {
  resolveClaudeFable5ModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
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

// Bedrock serves OpenAI GPT reasoning models (for example `us.openai.gpt-6.2-sol`)
// through Converse and accepts their opaque redacted reasoning on replay. gpt-oss
// models use a different contract and are excluded.
const BEDROCK_OPENAI_GPT_ID = /^openai\.gpt-\d/;
const BEDROCK_INFERENCE_PROFILE_PREFIX = /^(?:us|eu|apac|jp|au|ca|in|global)\./;

export function isBedrockOpenAiGptModel(
  model: Pick<ProviderRuntimeModel, "id" | "params">,
): boolean {
  const canonical = model.params?.canonicalModelId;
  const id = (typeof canonical === "string" ? canonical : model.id)
    .split("/")
    .at(-1)
    ?.trim()
    .toLowerCase()
    .replace(BEDROCK_INFERENCE_PROFILE_PREFIX, "");
  return id !== undefined && BEDROCK_OPENAI_GPT_ID.test(id);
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
): ProviderRuntimeModel["thinkingLevelMap"] | undefined {
  const modelRef = { id: modelId, params };
  if (isAmazonErgoModel(modelRef)) {
    return { off: null, minimal: null, xhigh: "xhigh", max: "max" };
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

const ergoLevels = [
  { id: "low" },
  { id: "medium" },
  { id: "high" },
  { id: "xhigh" },
  { id: "max" },
] as const;

export function resolveBedrockThinkingProfile(
  ctx: ProviderDefaultThinkingPolicyContext,
): ProviderThinkingProfile {
  const { modelId, params } = ctx;
  if (isAmazonErgoModel({ id: modelId, params })) {
    const requested = ergoLevels.find(({ id }) => id === ctx.modelProfileDefaultThinkingLevel)?.id;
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
      levels: ergoLevels,
      defaultLevel: AMAZON_BEDROCK_ERGO_DEFAULT_THINKING_LEVEL,
      ...(admitted ? { requestedDefaultLevel: requested } : {}),
      preserveWhenCatalogReasoningFalse: true,
    };
  }
  return resolveClaudeThinkingProfile(modelId.trim(), params, { includeNativeMax: true });
}
