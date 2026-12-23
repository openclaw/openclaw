import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { modelTransportRoutesMatch } from "../agents/model-compat-catalog.js";
import type { ModelDefinitionConfig } from "./types.models.js";

type Fields = Pick<ModelDefinitionConfig, "input" | "reasoning" | "maxTokens">;
type DefaultFields = Partial<Fields>;
const defaultFields = new WeakMap<object, DefaultFields>();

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

export function copySelectedOmlxDefaults(row: object, copy: object) {
  const fields = defaultFields.get(row);
  if (fields) {
    defaultFields.set(copy, fields);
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
