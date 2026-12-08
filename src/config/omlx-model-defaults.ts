import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { modelTransportRoutesMatch } from "../agents/model-compat-catalog.js";
import type { ModelDefinitionConfig } from "./types.models.js";

type Fields = Pick<ModelDefinitionConfig, "input" | "reasoning" | "maxTokens">;
type DefaultFields = Partial<Fields>;
// Runtime readers keep their complete model definitions. Only the catalog view omits
// the fallback fields that the matching oMLX listing can supply.
const defaultFields = new WeakMap<object, DefaultFields>();

/** Record the selected canonical row before runtime fallbacks erase its omissions. */
export function recordSelectedOmlxDefaults(
  source: ModelDefinitionConfig,
  row: ModelDefinitionConfig,
  providerCap: number | undefined,
): void {
  const values: DefaultFields = {};
  if (source.reasoning === undefined) {
    values.reasoning = row.reasoning;
  }
  if (source.input === undefined) {
    values.input = row.input?.slice();
  }
  if (source.maxTokens === undefined && providerCap === undefined) {
    values.maxTokens = row.maxTokens;
  }
  if (Object.keys(values).length) {
    defaultFields.set(row, values);
  }
}

function modelProviders(value: unknown) {
  return asOptionalRecord(asOptionalRecord(asOptionalRecord(value)?.models)?.providers);
}

// Only transfer facts across an exact structured clone, not an arbitrary rewrite.
export function copyOmlxModelDefaults(source: unknown, clone: unknown) {
  const providers = modelProviders(source);
  const copies = modelProviders(clone);
  if (!providers || !copies) {
    return;
  }
  for (const [id, provider] of Object.entries(providers)) {
    if (normalizeProviderId(id) !== "omlx") {
      continue;
    }
    const rows = asOptionalRecord(provider)?.models;
    const clonedRows = asOptionalRecord(copies[id])?.models;
    if (!Array.isArray(rows) || !Array.isArray(clonedRows)) {
      continue;
    }
    rows.forEach((row: unknown, i) => {
      const fields = isRecord(row) ? defaultFields.get(row) : undefined;
      const copy: unknown = clonedRows[i];
      if (fields && isRecord(copy)) {
        defaultFields.set(copy, fields);
      }
    });
  }
}

export function projectOmlxModelDefaults<
  T extends { api?: unknown; baseUrl?: unknown; models?: ModelDefinitionConfig[] },
>(id: string, provider: T, useListing: boolean): T {
  if (
    !useListing ||
    normalizeProviderId(id) !== "omlx" ||
    !provider.models?.some((row) => defaultFields.has(row))
  ) {
    return provider;
  }
  const models = provider.models.map((row) => {
    const values = defaultFields.get(row);
    if (
      !values ||
      !modelTransportRoutesMatch(
        { api: "openai-completions", baseUrl: provider.baseUrl },
        { api: row.api ?? provider.api, baseUrl: row.baseUrl },
      )
    ) {
      return row;
    }
    const sparse: Omit<ModelDefinitionConfig, keyof Fields> & DefaultFields = { ...row };
    if (values.reasoning !== undefined && values.reasoning === row.reasoning) {
      delete sparse.reasoning;
    }
    if (values.maxTokens !== undefined && values.maxTokens === row.maxTokens) {
      delete sparse.maxTokens;
    }
    if (
      values.input &&
      values.input.length === row.input?.length &&
      values.input.every((v, i) => v === row.input[i])
    ) {
      delete sparse.input;
    }
    return sparse;
  });
  return { ...provider, models };
}
