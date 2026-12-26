import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { ConfigSchemaResponse as ProtocolConfigSchemaResponse } from "../../packages/gateway-protocol/src/schema/config.js";

export type ConfigSchemaResponse = Omit<ProtocolConfigSchemaResponse, "schema"> & {
  schema: Record<string, unknown>;
};

export type ConfigJsonSchemaObject = Record<string, unknown> & {
  type?: string | string[];
  title?: string;
  description?: string;
  properties?: Record<string, ConfigJsonSchemaObject>;
  patternProperties?: Record<string, ConfigJsonSchemaObject>;
  required?: string[];
  enum?: unknown[];
  default?: unknown;
  deprecated?: boolean;
  additionalProperties?: ConfigJsonSchemaObject | boolean;
  propertyNames?: ConfigJsonSchemaObject | boolean;
  items?: ConfigJsonSchemaObject | ConfigJsonSchemaObject[];
  anyOf?: ConfigJsonSchemaObject[];
  allOf?: ConfigJsonSchemaObject[];
  oneOf?: ConfigJsonSchemaObject[];
};

export function asSchemaObject(value: unknown): ConfigJsonSchemaObject | null {
  return asNullableRecord(value);
}

export function isExtensionRootRef(
  node: Record<string, unknown>,
  ancestors: readonly Record<string, unknown>[],
): node is Record<string, unknown> & { $ref: string } {
  return (
    typeof node.$ref === "string" &&
    (node.$ref === "#" || node.$ref.startsWith("#/")) &&
    ![...ancestors, node].some(
      ({ $id }) => typeof $id === "string" && $id !== "" && !$id.startsWith("#"),
    )
  );
}

export function schemaHasChildren(
  schema: ConfigJsonSchemaObject,
  readVariant: (variant: ConfigJsonSchemaObject) => ConfigJsonSchemaObject | null = (variant) =>
    variant,
): boolean {
  if (schema.properties && Object.keys(schema.properties).length > 0) {
    return true;
  }
  if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
    return true;
  }
  if (Array.isArray(schema.items)) {
    return schema.items.some((entry) => typeof entry === "object" && entry !== null);
  }
  for (const branch of [schema.oneOf, schema.anyOf, schema.allOf]) {
    if (
      branch?.some((entry) => {
        const variant = entry && typeof entry === "object" ? readVariant(entry) : null;
        return variant !== null && schemaHasChildren(variant, readVariant);
      })
    ) {
      return true;
    }
  }
  return Boolean(schema.items && typeof schema.items === "object");
}

export function countMatchingHintWildcards(
  hintParts: readonly string[],
  targetParts: readonly string[],
): number | undefined {
  if (hintParts.length > targetParts.length) {
    return undefined;
  }
  let wildcardCount = 0;
  for (let index = 0; index < hintParts.length; index += 1) {
    const hintPart = hintParts[index];
    if (hintPart === targetParts[index]) {
      continue;
    }
    if (hintPart !== "*") {
      return undefined;
    }
    wildcardCount += 1;
  }
  return wildcardCount;
}

export function findWildcardHintMatch<T>(params: {
  uiHints: Record<string, T>;
  path: string;
  targetParts?: readonly string[];
  splitPath: (path: string) => string[];
  includeAncestors?: boolean;
  acceptHint?: (hint: T) => boolean;
}): { path: string; hint: T } | null {
  const targetParts = params.targetParts ?? params.splitPath(params.path);
  let bestMatch:
    | {
        path: string;
        hint: T;
        partCount: number;
        wildcardCount: number;
      }
    | undefined;

  for (const [hintPath, hint] of Object.entries(params.uiHints)) {
    if (params.acceptHint && !params.acceptHint(hint)) {
      continue;
    }
    const hintParts = params.splitPath(hintPath);
    if (!params.includeAncestors && hintParts.length !== targetParts.length) {
      continue;
    }

    const wildcardCount = countMatchingHintWildcards(hintParts, targetParts);
    if (wildcardCount === undefined) {
      continue;
    }
    if (
      !bestMatch ||
      hintParts.length > bestMatch.partCount ||
      (hintParts.length === bestMatch.partCount && wildcardCount < bestMatch.wildcardCount)
    ) {
      bestMatch = { path: hintPath, hint, partCount: hintParts.length, wildcardCount };
    }
  }

  return bestMatch ? { path: bestMatch.path, hint: bestMatch.hint } : null;
}
