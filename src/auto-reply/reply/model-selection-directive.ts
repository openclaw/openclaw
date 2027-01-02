import { buildModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { hasExactConfiguredProviderModel } from "../../agents/configured-provider-model.js";
import type { ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { modelKey, type ModelRef } from "../../agents/model-ref-shared.js";
import {
  type ModelAliasIndex,
  resolveModelRefFromString,
} from "../../agents/model-selection-shared.js";
import {
  createModelVisibilityPolicy,
  type ModelVisibilityPolicy,
} from "../../agents/model-visibility-policy.js";
import type { PreparedOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { levenshteinDistance } from "../../shared/levenshtein-distance.js";
import { resolveRuntimeNormalization } from "./model-runtime-normalization.js";
export { modelKey };
export type { ModelAliasIndex };

export type ModelDirectiveSelection = {
  provider: string;
  model: string;
  isDefault: boolean;
  resetToDefault?: true;
  alias?: string;
};

const FUZZY_VARIANT_TOKENS = [
  "lightning",
  "preview",
  "mini",
  "fast",
  "turbo",
  "lite",
  "beta",
  "small",
  "nano",
];

export function resolveModelDirectiveSelection(params: {
  raw: string;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  allowedModelKeys: Set<string>;
  modelPolicy?: ModelVisibilityPolicy;
  operatorModelPolicy?: PreparedOperatorModelPolicy;
  cfg?: OpenClawConfig;
  agentId?: string;
  rawRuntime?: string | undefined;
  requireKnownModel?: boolean;
}): { selection?: ModelDirectiveSelection; error?: string } {
  const { raw, defaultProvider, defaultModel, aliasIndex, allowedModelKeys } = params;
  const policy =
    params.modelPolicy ??
    createModelVisibilityPolicy({
      cfg: params.cfg ?? {},
      catalog: [],
      defaultProvider,
      defaultModel: defaultModel ? { provider: defaultProvider, model: defaultModel } : undefined,
      agentId: params.agentId,
    });

  const rawTrimmed = raw.trim();
  const allows = (ref: ModelRef) =>
    policy.allows(ref) && (params.operatorModelPolicy?.allows(ref) ?? true);

  const buildSelection = (
    { provider, model }: ModelRef,
    alias?: string,
  ): ModelDirectiveSelection => ({
    provider,
    model,
    isDefault: provider === defaultProvider && model === defaultModel,
    ...(alias ? { alias } : undefined),
  });

  const resolveFuzzy = (paramsLocal: {
    provider?: string;
    fragment: string;
  }): ModelDirectiveSelection | undefined => {
    const fragment = normalizeLowercaseStringOrEmpty(paramsLocal.fragment);
    if (!fragment) {
      return undefined;
    }

    const providerFilter = paramsLocal.provider
      ? normalizeProviderId(paramsLocal.provider)
      : undefined;

    const candidates: Array<{ provider: string; model: string }> = [];
    for (const key of allowedModelKeys) {
      const slash = key.indexOf("/");
      if (slash <= 0) {
        continue;
      }
      const provider = normalizeProviderId(key.slice(0, slash));
      const model = key.slice(slash + 1);
      if (model.endsWith("*") || !allows({ provider, model })) {
        continue;
      }
      if (providerFilter && provider !== providerFilter) {
        continue;
      }
      candidates.push({ provider, model });
    }

    if (!paramsLocal.provider) {
      for (const [aliasKey, entry] of aliasIndex.byAlias.entries()) {
        if (!aliasKey.includes(fragment) || !allows(entry.ref)) {
          continue;
        }
        if (
          !candidates.some((c) => c.provider === entry.ref.provider && c.model === entry.ref.model)
        ) {
          candidates.push({ provider: entry.ref.provider, model: entry.ref.model });
        }
      }
    }

    // Only an exact alias for an undeclared model can also score its shortened
    // spelling. Keep the existing fuzzy fallback inside the permitted candidates.
    const aliasRef = aliasIndex.byAlias.get(fragment)?.ref;
    const shortenedAliasKey =
      aliasRef && !hasExactConfiguredProviderModel({ cfg: params.cfg, ...aliasRef })
        ? modelKey(aliasRef.provider, aliasRef.model)
        : undefined;
    const scored = candidates
      .map((candidate) => {
        const provider = normalizeProviderId(candidate.provider);
        const model = candidate.model;
        const modelLower = normalizeLowercaseStringOrEmpty(model);
        const haystack = `${provider}/${modelLower}`;
        const key = buildModelCatalogRef(provider, model);

        const scoreFragment = (value: string, exact: number, starts: number, includes: number) => {
          if (value === fragment) {
            return exact;
          }
          if (value.startsWith(fragment)) {
            return starts;
          }
          return value.includes(fragment) ? includes : 0;
        };

        let score =
          scoreFragment(haystack, 220, 140, 110) +
          scoreFragment(provider, 180, 120, 90) +
          scoreFragment(modelLower, 160, 110, 80);

        const distModel = levenshteinDistance(fragment, modelLower, 3);
        if (distModel != null) {
          score += (3 - distModel) * 70;
        }

        const aliases = aliasIndex.byKey.get(key) ?? (key === shortenedAliasKey ? [fragment] : []);
        for (const alias of aliases) {
          score += scoreFragment(normalizeLowercaseStringOrEmpty(alias), 140, 90, 60);
        }

        if (modelLower.startsWith(provider)) {
          score += 30;
        }

        const fragmentVariants = FUZZY_VARIANT_TOKENS.filter((token) => fragment.includes(token));
        const variantMatchCount = fragmentVariants.filter((token) =>
          modelLower.includes(token),
        ).length;
        const variantCount = FUZZY_VARIANT_TOKENS.filter((token) =>
          modelLower.includes(token),
        ).length;
        if (fragmentVariants.length === 0 && variantCount > 0) {
          score -= variantCount * 30;
        } else if (fragmentVariants.length > 0) {
          score += variantMatchCount > 0 ? variantMatchCount * 40 : -20;
        }

        const isDefault =
          provider === normalizeProviderId(defaultProvider) && model === defaultModel;
        if (isDefault) {
          score += 20;
        }

        return {
          provider: candidate.provider,
          model,
          score,
          isDefault,
          variantCount,
          variantMatchCount,
          modelLength: modelLower.length,
          key,
        };
      })
      .toSorted(
        (a, b) =>
          b.score - a.score ||
          Number(b.isDefault) - Number(a.isDefault) ||
          b.variantMatchCount - a.variantMatchCount ||
          a.variantCount - b.variantCount ||
          a.modelLength - b.modelLength ||
          a.key.localeCompare(b.key),
      );

    const bestScored = scored[0];
    const minScore = providerFilter ? 90 : 120;
    return bestScored && bestScored.score >= minScore
      ? buildSelection(bestScored, aliasIndex.byKey.get(bestScored.key)?.[0])
      : undefined;
  };

  const resolved = resolveModelRefFromString({
    cfg: params.cfg,
    agentId: params.agentId,
    raw: rawTrimmed,
    defaultProvider,
    aliasIndex,
  });

  if (!resolved) {
    const selection = resolveFuzzy({ fragment: rawTrimmed });
    return selection
      ? { selection }
      : {
          error: `Unrecognized model "${rawTrimmed}". Use /models to list providers, or /models <provider> to list models.`,
        };
  }

  const resolvedKey = modelKey(resolved.ref.provider, resolved.ref.model);
  const isExactSelection =
    rawTrimmed.includes("/") || resolved.alias || allowedModelKeys.has(resolvedKey);
  if (
    params.operatorModelPolicy &&
    !params.operatorModelPolicy.allows(resolved.ref) &&
    isExactSelection
  ) {
    return {
      error:
        "Your operator role cannot use this model. Choose an allowed model or ask a gateway administrator to update your role's model policy.",
    };
  }
  const explicitSelection = buildSelection(resolved.ref, resolved.alias);
  const permitted = allows(resolved.ref);
  if (permitted && isExactSelection) {
    return { selection: explicitSelection };
  }

  const deniedExplicit = rawTrimmed.includes("/") && !permitted;
  const deniedDeclared =
    deniedExplicit &&
    (hasExactConfiguredProviderModel({ cfg: params.cfg, ...resolved.ref }) ||
      policy.catalog.some(
        (entry) =>
          normalizeProviderId(entry.provider) === resolved.ref.provider &&
          entry.id === resolved.ref.model,
      ));

  if (deniedExplicit && !deniedDeclared) {
    const slash = rawTrimmed.indexOf("/");
    const provider = normalizeProviderId(rawTrimmed.slice(0, slash).trim());
    const fragment = rawTrimmed.slice(slash + 1).trim();
    const fuzzy = resolveFuzzy({ provider, fragment });
    if (
      fuzzy &&
      (fuzzy.model === fragment ||
        modelKey(fuzzy.provider, fuzzy.model) === fragment ||
        (fuzzy.model.length > fragment.length &&
          fuzzy.model.toLowerCase().includes(fragment.toLowerCase())))
    ) {
      return { selection: fuzzy };
    }
  }

  const selection = deniedDeclared ? undefined : resolveFuzzy({ fragment: rawTrimmed });
  if (selection && (!deniedExplicit || selection.model === rawTrimmed)) {
    return { selection };
  }
  if (params.requireKnownModel && !isExactSelection) {
    const rawId = rawTrimmed.toLowerCase();
    if (
      !policy.catalog.some((entry) => entry.id.toLowerCase() === rawId) &&
      !policy.configuredCatalog.some((entry) => entry.id.toLowerCase() === rawId)
    ) {
      return {};
    }
  }
  if (permitted) {
    return { selection: explicitSelection };
  }
  const modelRef = `${resolved.ref.provider}/${resolved.ref.model}`;
  const rawRuntime = params.rawRuntime?.trim();
  const retryCommand = rawRuntime
    ? `/model ${modelRef} --runtime ${rawRuntime}`
    : `/model ${modelRef}`;
  const lines = [
    `Model "${modelRef}" is not allowed. Use /models to list providers, or /models <provider> to list models.`,
    `Add "${modelRef}" or its provider wildcard to ${policy.allowRepairConfigPath}.`,
    `Then retry: ${retryCommand}`,
  ];
  if (rawRuntime && normalizeProviderId(rawRuntime) === "codex") {
    lines.push(
      "If the Codex runtime is missing, install it (openclaw plugins install @openclaw/codex), or enable an existing install (openclaw plugins enable codex).",
    );
  }
  return { error: lines.join("\n") };
}

export async function prepareInlineModelDirectiveMatcher(params: {
  cfg: OpenClawConfig;
  agentId: string;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  preparedModelCatalog?: ModelCatalogSnapshot;
}) {
  const { cfg, agentId, defaultProvider, defaultModel, aliasIndex } = params;
  const preparedModelCatalog =
    params.preparedModelCatalog ??
    (await (
      await import("../../agents/model-catalog.runtime.js")
    ).loadPreparedModelCatalogSnapshot({ config: cfg, agentId, readOnly: true }));
  const policy = createModelVisibilityPolicy({
    cfg,
    agentId,
    catalog: preparedModelCatalog.entries,
    defaultProvider,
    defaultModel: defaultModel ? { provider: defaultProvider, model: defaultModel } : undefined,
    ...resolveRuntimeNormalization(cfg),
  });
  return {
    preparedModelCatalog,
    isKnownInlineModel: (raw: string) => {
      const resolved = resolveModelDirectiveSelection({
        raw,
        cfg,
        agentId,
        defaultProvider,
        defaultModel,
        aliasIndex,
        allowedModelKeys: policy.allowedKeys,
        modelPolicy: policy,
        requireKnownModel: true,
      });
      return Boolean(resolved.selection || resolved.error);
    },
  };
}
