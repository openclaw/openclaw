import {
  resolveClaudeFable5ModelIdentity,
  resolveClaudeModelIdentity,
  resolveClaudeMythos5ModelIdentity,
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  resolveClaudeThinkingProfile,
} from "openclaw/plugin-sdk/claude-model-runtime";
import type {
  ProviderRuntimeModel,
  ProviderThinkingProfile,
} from "openclaw/plugin-sdk/plugin-entry";

const BASE_CLAUDE_THINKING_LEVELS = [
  { id: "off" },
  { id: "minimal" },
  { id: "low" },
  { id: "medium" },
  { id: "high" },
] as const satisfies ProviderThinkingProfile["levels"];

export const AMAZON_ERGO_ID = "amazon.ergo-1.0";

export function isAmazonErgoModel(model: Pick<ProviderRuntimeModel, "id" | "params">): boolean {
  const id = model.id
    .split("/")
    .at(-1)
    ?.replace(/^(?:us|global)\./, "");
  return id === AMAZON_ERGO_ID || model.params?.canonicalModelId === AMAZON_ERGO_ID;
}

export function isClaude5BedrockModel(model: Pick<ProviderRuntimeModel, "id" | "params">): boolean {
  return Boolean(
    resolveClaudeFable5ModelIdentity(model) ||
    resolveClaudeMythos5ModelIdentity(model) ||
    resolveClaudeOpus5ModelIdentity(model) ||
    resolveClaudeSonnet5ModelIdentity(model),
  );
}

function isOpus47Or48BedrockModelRef(modelRef: string): boolean {
  return /(?:^|[/.:])(?:(?:us|eu|ap|apac|au|jp|global)\.)?(?:anthropic\.)?claude-opus-4[.-][78](?:$|[-.:/])/i.test(
    modelRef,
  );
}

function isOpus46BedrockModelRef(modelRef: string): boolean {
  return /(?:^|[/.:])(?:(?:us|eu|ap|apac|au|jp|global)\.)?(?:anthropic\.)?claude-opus-4[.-]6(?:$|[-.:/])/i.test(
    modelRef,
  );
}

export function isOpus47OrNewerBedrockModelRef(modelRef: string): boolean {
  return (
    /(?:^|[/.:])(?:(?:us|eu|ap|apac|au|jp|global)\.)?(?:anthropic\.)?claude-opus-5(?:$|[-.:/])/i.test(
      modelRef,
    ) || isOpus47Or48BedrockModelRef(modelRef)
  );
}

function isMythosPreviewBedrockModelRef(modelRef: string): boolean {
  return /(?:^|[/.:])(?:(?:us|eu|ap|apac|au|jp|global)\.)?(?:anthropic\.)?claude-mythos-preview(?:$|[-.:/])/i.test(
    modelRef,
  );
}

export function isLatestAdaptiveBedrockModelRef(
  modelId: string,
  params?: Record<string, unknown>,
): boolean {
  const modelRef = { id: modelId, params };
  const canonicalModelId = resolveClaudeModelIdentity(modelRef);
  return (
    isClaude5BedrockModel(modelRef) ||
    [modelId, canonicalModelId].some(
      (candidate) =>
        isOpus47OrNewerBedrockModelRef(candidate) || isMythosPreviewBedrockModelRef(candidate),
    )
  );
}

export function supportsBedrockNativeMaxEffort(
  modelId: string,
  params?: Record<string, unknown>,
): boolean {
  if (isClaude5BedrockModel({ id: modelId, params })) {
    return true;
  }
  const canonicalModelId = resolveClaudeModelIdentity({ id: modelId, params });
  return [modelId, canonicalModelId].some(
    (modelRef) => isOpus46BedrockModelRef(modelRef) || isOpus47OrNewerBedrockModelRef(modelRef),
  );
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
  if (!supportsBedrockNativeMaxEffort(modelId, params)) {
    return undefined;
  }
  const canonicalModelId = resolveClaudeModelIdentity(modelRef);
  return {
    xhigh: [modelId, canonicalModelId].some(isOpus47OrNewerBedrockModelRef) ? "xhigh" : null,
    max: "max",
  };
}

export function resolveBedrockThinkingProfile(
  modelId: string,
  params?: Record<string, unknown>,
): ProviderThinkingProfile {
  if (isAmazonErgoModel({ id: modelId, params })) {
    return {
      levels: [{ id: "low" }, { id: "medium" }, { id: "high" }, { id: "xhigh" }, { id: "max" }],
      defaultLevel: "medium",
      preserveWhenCatalogReasoningFalse: true,
    };
  }
  const trimmed = modelId.trim();
  const canonicalModelId = resolveClaudeModelIdentity({ id: trimmed, params });
  const modelRefs = [trimmed, canonicalModelId];
  const fableModelId = resolveClaudeFable5ModelIdentity({ id: trimmed, params });
  const preserveWhenCatalogReasoningFalse = Boolean(
    fableModelId ||
    resolveClaudeMythos5ModelIdentity({ id: trimmed, params }) ||
    resolveClaudeSonnet5ModelIdentity({ id: trimmed, params }),
  );
  const claude5 =
    preserveWhenCatalogReasoningFalse ||
    resolveClaudeOpus5ModelIdentity({ id: trimmed, params }) !== undefined;
  if (claude5 || modelRefs.some(isOpus47Or48BedrockModelRef)) {
    return {
      levels: [...BASE_CLAUDE_THINKING_LEVELS, { id: "xhigh" }, { id: "adaptive" }, { id: "max" }],
      defaultLevel: fableModelId
        ? resolveClaudeThinkingProfile(fableModelId).defaultLevel
        : claude5
          ? "high"
          : "off",
      ...(preserveWhenCatalogReasoningFalse ? { preserveWhenCatalogReasoningFalse } : {}),
    };
  }
  if (modelRefs.some(isOpus46BedrockModelRef)) {
    return {
      levels: [...BASE_CLAUDE_THINKING_LEVELS, { id: "adaptive" }, { id: "max" }],
      defaultLevel: "adaptive",
    };
  }
  if (
    modelRefs.some(
      (modelRef) =>
        isMythosPreviewBedrockModelRef(modelRef) ||
        /claude-sonnet-4(?:\.|-)6(?:$|[-.])/i.test(modelRef),
    )
  ) {
    return {
      levels: [...BASE_CLAUDE_THINKING_LEVELS, { id: "adaptive" }],
      defaultLevel: "adaptive",
    };
  }
  return { levels: BASE_CLAUDE_THINKING_LEVELS };
}
