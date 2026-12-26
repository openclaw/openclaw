import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { DEFAULT_CONTEXT_TOKENS } from "../agents/defaults.js";
import type { ProviderRuntimeModel } from "./provider-runtime-model.types.js";
import type { ProviderResolveDynamicModelContext } from "./types.js";

type FamilyForwardCompatContext = {
  modelId: string;
  normalizedModelId: string;
  providerId: string;
  template?: ProviderRuntimeModel;
};

type ConstructedModelNormalizer = (model: ProviderRuntimeModel) => ProviderRuntimeModel;

export function buildFirstTemplateModel(
  params: {
    providerId: string;
    modelId: string;
    templateIds: readonly string[];
    ctx: ProviderResolveDynamicModelContext;
    patch?: Partial<ProviderRuntimeModel>;
  },
  normalizeConstructedModel?: ConstructedModelNormalizer,
): ProviderRuntimeModel | undefined {
  return buildFamilyForwardCompatModel(
    {
      providerId: params.providerId,
      modelId: params.modelId,
      ctx: params.ctx,
      cases: [{ match: () => true, templateIds: params.templateIds }],
      patch: params.patch,
    },
    normalizeConstructedModel,
  );
}

export function buildFamilyForwardCompatModel(
  params: {
    providerId: string;
    ctx: ProviderResolveDynamicModelContext;
    cases: readonly {
      match: readonly string[] | ((normalizedModelId: string) => boolean);
      patch?:
        | Partial<ProviderRuntimeModel>
        | ((context: FamilyForwardCompatContext) => Partial<ProviderRuntimeModel> | undefined);
      templateIds?: readonly string[];
      templateSources?: readonly {
        providerId?: string;
        templateIds: readonly string[];
      }[];
    }[];
    modelId?: string;
    normalizedModelId?: string;
    patch?: Partial<ProviderRuntimeModel>;
    preserveExisting?: boolean;
    synthesize?: boolean;
  },
  normalizeConstructedModel: ConstructedModelNormalizer = (model) => model,
): ProviderRuntimeModel | undefined {
  const modelId = (params.modelId ?? params.ctx.modelId).trim();
  const normalizedModelId = params.normalizedModelId ?? normalizeLowercaseStringOrEmpty(modelId);
  const family = params.cases.find((candidate) =>
    typeof candidate.match === "function"
      ? candidate.match(normalizedModelId)
      : candidate.match.includes(normalizedModelId),
  );
  if (!family) {
    return undefined;
  }
  const existing = params.preserveExisting
    ? params.ctx.modelRegistry.find(params.providerId, modelId)
    : null;
  if (existing) {
    return existing;
  }

  const context: FamilyForwardCompatContext = {
    modelId,
    normalizedModelId,
    providerId: params.providerId,
  };
  const resolvePatch = (template?: ProviderRuntimeModel) => {
    const patchContext = { ...context, template };
    const familyPatch =
      typeof family.patch === "function" ? family.patch(patchContext) : family.patch;
    return { ...params.patch, ...familyPatch };
  };
  const templateSources = family.templateSources ?? [{ templateIds: family.templateIds ?? [] }];

  for (const source of templateSources) {
    for (const templateId of uniqueStrings(source.templateIds).filter(Boolean)) {
      const template = params.ctx.modelRegistry.find(
        source.providerId ?? params.providerId,
        templateId,
      );
      if (template) {
        const patch = resolvePatch(template);
        const declaredSource =
          template.maxTokensSource === "configured-default" ? "configured" : "discovered";
        return normalizeConstructedModel({
          ...template,
          id: modelId,
          name: modelId,
          ...patch,
          ...(patch.maxTokens !== undefined &&
          patch.maxTokensSource === undefined &&
          (template.maxTokensSource === "configured-default" ||
            template.maxTokensSource === "discovered-default")
            ? { maxTokensSource: declaredSource }
            : {}),
        });
      }
    }
  }

  if (!params.synthesize) {
    return undefined;
  }
  const patch = resolvePatch();
  return normalizeConstructedModel({
    id: modelId,
    name: modelId,
    ...patch,
    cost: patch.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: patch.contextWindow ?? DEFAULT_CONTEXT_TOKENS,
    maxTokens: patch.maxTokens ?? DEFAULT_CONTEXT_TOKENS,
    ...(patch.api === "anthropic-messages" && patch.maxTokens === undefined
      ? { maxTokensSource: "discovered-default" as const }
      : {}),
    // SAFETY: Synthesis patches supply api/provider/baseUrl/reasoning/input; defaults above are host-owned.
  } as ProviderRuntimeModel);
}
