import { isPlainObject } from "../infra/plain-object.js";
import type { PluginHookBeforeToolCallEvent } from "../plugins/hook-tool-context.types.js";
import { findQualifiedMcpAlias, isAvailableMcpCatalogEntry } from "./tool-search-catalog-lookup.js";
import { resolveCatalog, visibleCatalogEntries } from "./tool-search-catalog.js";
import type { ToolSearchToolContext } from "./tool-search-types.js";

const FIELD_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const MAX_FIELDS = 64;
const COMPLEX_SCHEMA_KEYS = [
  "$ref",
  "$dynamicRef",
  "oneOf",
  "allOf",
  "anyOf",
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "patternProperties",
];

function fieldType(property: unknown): string {
  if (!isPlainObject(property)) {
    return "unknown";
  }
  switch (property.type) {
    case "string":
    case "integer":
    case "number":
    case "boolean":
    case "object":
      return property.type;
    case "array":
      return !Object.hasOwn(property, "prefixItems") &&
        isPlainObject(property.items) &&
        property.items.type === "string"
        ? "string[]"
        : "array";
    default:
      return "unknown";
  }
}

export function lookupToolInputContract(
  ctx: ToolSearchToolContext,
  id: string,
): PluginHookBeforeToolCallEvent["toolInputContract"] {
  if (!id.startsWith("mcp:") || !ctx.catalogRef?.current || ctx.abortSignal?.aborted) {
    return undefined;
  }
  const entries = visibleCatalogEntries(resolveCatalog(ctx));
  const matches = entries.filter((entry) => entry.id === id);
  const entry = matches[0] ?? findQualifiedMcpAlias(ctx, entries, id);
  if (
    !entry ||
    matches.length > 1 ||
    entry.mcp?.deniedBySession ||
    entry.mcp?.excludedFromOpenClawCatalog ||
    !isAvailableMcpCatalogEntry(ctx, entry)
  ) {
    return undefined;
  }
  const schema =
    entry.listedMcpInputSchema === undefined ? entry.parameters : entry.listedMcpInputSchema;
  if (
    !isPlainObject(schema) ||
    schema.type !== "object" ||
    !isPlainObject(schema.properties) ||
    COMPLEX_SCHEMA_KEYS.some((key) => Object.hasOwn(schema, key))
  ) {
    return undefined;
  }
  const { properties, required = [] } = schema;
  const names = Object.keys(properties);
  if (
    names.length > MAX_FIELDS ||
    names.some((name) => !FIELD_NAME.test(name)) ||
    !Array.isArray(required) ||
    required.length > names.length ||
    !required.every(
      (name: unknown): name is string => typeof name === "string" && names.includes(name),
    ) ||
    new Set(required).size !== required.length
  ) {
    return undefined;
  }
  return {
    id: entry.id,
    ...(entry.id === id ? {} : { requestedId: id }),
    required: [...required],
    fields: Object.fromEntries(names.map((name) => [name, fieldType(properties[name])])),
  };
}
