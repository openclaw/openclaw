import type { CachePointBlock } from "@aws-sdk/client-bedrock-runtime";
import { resolveClaudeModelIdentity } from "openclaw/plugin-sdk/claude-model-runtime";
import type {
  CacheRetention,
  Model,
  ModelThinkingLevel,
  StreamOptions,
  ThinkingBudgets,
} from "openclaw/plugin-sdk/llm";
import type { ProviderModelProfileClassesContext } from "openclaw/plugin-sdk/plugin-entry";
import { AMAZON_BEDROCK_CLAUDE_CACHE_RETENTION } from "./model-profiles/claude.generated.js";
import { matchesAmazonErgoProfile, type BedrockReasoningReplay } from "./thinking-policy.js";

export type BedrockPromptCachePolicy = "nova" | "claude" | "claude-short";

function isCacheableClaudeVersion(id: string): boolean {
  return (
    /^claude-[a-z]+-\d+(?:[.-]\d)?(?:-\d{8})?(?:-v\d+(?::\d+)?)?$/i.test(id) &&
    resolveBedrockClaudeCachePolicy(id) === "claude"
  );
}

function isNamedBedrockCacheModel(id: string, canonicalModelId?: unknown): boolean {
  const name = /^(?:(?:us|us-gov|eu|ap|apac|au|jp|global)\.)?anthropic\.(.+)$/i.exec(
    id.trim(),
  )?.[1];
  return (
    name !== undefined &&
    isCacheableClaudeVersion(name) &&
    (typeof canonicalModelId !== "string" ||
      isCacheableClaudeVersion(resolveClaudeModelIdentity({ id: canonicalModelId })))
  );
}

export function resolveModelProfileClasses(
  ctx: ProviderModelProfileClassesContext,
): readonly string[] | undefined {
  if (
    ctx.provider !== "amazon-bedrock" ||
    ctx.runtime !== "embedded" ||
    ctx.classes.includes("openclaw:gpt-5-prompt")
  ) {
    return undefined;
  }
  const classId = matchesAmazonErgoProfile(ctx.modelId, ctx.catalogCanonicalModelId)
    ? "openclaw:amazon-bedrock-ergo"
    : isNamedBedrockCacheModel(ctx.modelId, ctx.catalogCanonicalModelId)
      ? "openclaw:amazon-bedrock-claude-cache"
      : undefined;
  if (!classId) {
    return undefined;
  }
  return ctx.classes.includes(classId) ? ctx.classes : [...ctx.classes, classId];
}

export function resolveBedrockCacheRetention(
  policy: BedrockPromptCachePolicy | undefined,
  options: Pick<StreamOptions, "cacheRetention" | "cacheRetentionDefault">,
  nativeModel?: Pick<Model, "provider" | "api" | "id" | "params">,
): CacheRetention {
  if (options.cacheRetention) {
    return options.cacheRetention;
  }
  if (policy === "nova") {
    return "none";
  }
  if (typeof process !== "undefined" && process.env.OPENCLAW_CACHE_RETENTION === "long") {
    return "long";
  }
  if (
    policy === "claude" &&
    nativeModel?.provider === "amazon-bedrock" &&
    nativeModel.api === "bedrock-converse-stream" &&
    isNamedBedrockCacheModel(nativeModel.id, nativeModel.params?.canonicalModelId)
  ) {
    return options.cacheRetentionDefault ?? AMAZON_BEDROCK_CLAUDE_CACHE_RETENTION;
  }
  return "short";
}

export function resolveBedrockPromptCachePolicy(
  model: Pick<Model, "id" | "params"> & { name?: string },
): BedrockPromptCachePolicy | undefined {
  const modelId = model.id
    .trim()
    .toLowerCase()
    .replace(
      /^arn:aws(?:-cn|-us-gov)?:bedrock:[^:]+:[^:]*:(?:foundation-model|inference-profile)\//,
      "",
    )
    .replace(/^(?:us|eu|apac|jp|global)\./, "");
  if (/^amazon\.nova-(?:micro|lite|pro|premier|2-lite)-v1:0$/.test(modelId)) {
    return "nova";
  }
  return resolveBedrockClaudeCachePolicy(resolveClaudeModelIdentity(model), model.name);
}

export function resolveBedrockCachePoint(
  policy: BedrockPromptCachePolicy | undefined,
  retention: CacheRetention,
): CachePointBlock | undefined {
  if (!policy || retention === "none") {
    return undefined;
  }
  return {
    type: "default",
    ...(policy === "claude" && retention === "long" ? { ttl: "1h" } : {}),
  };
}

type BedrockThinkingDisplay = "summarized" | "omitted";

export interface BedrockOptions extends StreamOptions {
  topP?: number;
  region?: string;
  profile?: string;
  toolChoice?: "auto" | "any" | "none" | { type: "tool"; name: string };
  reasoning?: ModelThinkingLevel;
  thinkingBudgets?: ThinkingBudgets;
  interleavedThinking?: boolean;
  thinkingDisplay?: BedrockThinkingDisplay;
  requestMetadata?: Record<string, string>;
  bearerToken?: string;
  reasoningReplay?: BedrockReasoningReplay | (() => Promise<BedrockReasoningReplay>);
}

export function acceptsBedrockTopP(ref: string): boolean {
  return /^(?:arn:aws[a-z-]*:bedrock:[^/]*:(?:foundation-model|inference-profile)\/)?(?:[a-z-]+\.)?(?:amazon\.nova-|deepseek\.|meta\.llama|mistral\.|openai\.gpt-oss-|qwen\.)/i.test(
    ref.trim(),
  );
}

export function resolveBedrockTopP(options: BedrockOptions): number | undefined {
  const { topP } = options;
  return typeof topP === "number" && Number.isFinite(topP) && topP >= 0 && topP <= 1
    ? topP
    : undefined;
}

export function buildBedrockInferenceConfig(
  options: BedrockOptions,
  model: Pick<Model, "id" | "params">,
  policy: { adaptiveThinking: boolean },
) {
  const { id: modelId } = model;
  const canonicalModelId = model.params?.canonicalModelId;
  const topP = resolveBedrockTopP(options);
  return {
    ...(options.maxTokens !== undefined && { maxTokens: options.maxTokens }),
    ...(options.temperature !== undefined &&
      !policy.adaptiveThinking &&
      modelId !== "us.xai.grok-4.6" &&
      modelId !== "global.xai.grok-4.6" && { temperature: options.temperature }),
    ...(topP !== undefined &&
      acceptsBedrockTopP(modelId) &&
      (typeof canonicalModelId !== "string" ||
        !canonicalModelId.trim() ||
        acceptsBedrockTopP(canonicalModelId)) && { topP }),
  };
}

function resolveBedrockClaudeCachePolicy(
  modelId: string,
  modelName?: string,
): "claude" | "claude-short" | undefined {
  const candidates = [modelId, modelName].map((id) => resolveClaudeModelIdentity({ id }));
  const hasClaudeRef = candidates.some((s) => s.includes("claude"));
  if (!hasClaudeRef) {
    return typeof process !== "undefined" && process.env.AWS_BEDROCK_FORCE_CACHE === "1"
      ? "claude-short"
      : undefined;
  }
  if (
    candidates.some((candidate) =>
      /^claude-(?:haiku-(?:4-5|5-5)|sonnet-(?:4-[56]|5(?:-[56])?)|opus-(?:4-[5-8]|5(?:-[56])?)|(?:fable|mythos)-5(?:-1)?)(?:$|-v\d|-\d{8}(?:-|$))/.test(
        candidate,
      ),
    )
  ) {
    return "claude";
  }
  return candidates.some(
    (candidate) =>
      candidate.includes("-4-") ||
      /^claude-(?:fable-5|mythos-5|opus-5|sonnet-5|haiku-5|3-7-sonnet|3-5-haiku)/.test(candidate),
  )
    ? "claude-short"
    : undefined;
}
