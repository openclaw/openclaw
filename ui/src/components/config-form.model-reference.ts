import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConfigUiHints, ModelCatalogResult } from "../api/types.ts";
import { hintForPath, schemaType, type JsonSchema } from "./config-form.shared.ts";
import type { ModelPickerOption } from "./model-picker-options.ts";

type ModelCatalogRow = ModelCatalogResult["models"][number];

type SavedModelReference = { provider: string; model: string };

export function isModelReferenceNode(
  schema: JsonSchema,
  path: Array<string | number>,
  hints: ConfigUiHints,
): boolean {
  if (hintForPath(path, hints)?.presentation !== "model-reference") {
    return false;
  }
  if (schemaType(schema) !== "object" || schema.additionalProperties !== false) {
    return false;
  }
  const properties = schema.properties;
  if (!properties) {
    return false;
  }
  const provider = properties.provider;
  const model = properties.model;
  if (!provider || !model) {
    return false;
  }
  const keys = Object.keys(properties);
  return keys.length === 2 && schemaType(provider) === "string" && schemaType(model) === "string";
}

export function effectiveModelReference(value: unknown, schema: JsonSchema): SavedModelReference {
  const resolved = value === undefined ? schema.default : value;
  const object = isRecord(resolved) ? resolved : undefined;
  const provider = object?.provider ?? schema.properties?.provider?.default;
  const model = object?.model ?? schema.properties?.model?.default;
  return {
    provider: typeof provider === "string" ? provider : "",
    model: typeof model === "string" ? model : "",
  };
}

export function modelReferenceValue(saved: SavedModelReference): string {
  return saved.provider && saved.model ? `${saved.provider}/${saved.model}` : "";
}

export function modelReferenceOptions(
  rows: readonly ModelCatalogRow[],
  saved: SavedModelReference,
): ModelPickerOption[] {
  const options: ModelPickerOption[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (!row.provider) {
      continue;
    }
    const value = `${row.provider}/${row.id}`;
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    options.push({ value, label: row.name, provider: row.provider });
  }
  options.sort((a, b) => a.label.localeCompare(b.label));
  const savedValue = modelReferenceValue(saved);
  if (savedValue && !seen.has(savedValue)) {
    options.push({ value: savedValue, label: saved.model || savedValue });
  }
  return options;
}
