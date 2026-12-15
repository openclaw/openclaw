import { isDeepStrictEqual } from "node:util";
import { parseLocalSchemaRefPointer } from "@openclaw/normalization-core/json-schema";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import {
  asSchemaObject,
  type ConfigJsonSchemaObject as JsonSchemaObject,
} from "./schema.shared.js";

export const LOOKUP_SCHEMA_COMPOSITION_KEYS = ["anyOf", "oneOf", "allOf"] as const;
const MAX_LOOKUP_REFERENCE_HOPS = 32;
const MAX_LOOKUP_REFERENCE_EXPANSIONS = 256;
export const MAX_LOOKUP_REFERENCED_NODES = 2_048;
const LOOKUP_REFERENCE_ANNOTATION_KEYS = new Set([
  "title",
  "description",
  "default",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$comment",
]);
const LOOKUP_APPLICATOR_KEYS = new Set<string>([
  "properties",
  "patternProperties",
  "additionalProperties",
  "items",
  ...LOOKUP_SCHEMA_COMPOSITION_KEYS,
]);
const LOOKUP_LOWER_BOUND_KEYS = new Set([
  "minimum",
  "exclusiveMinimum",
  "minLength",
  "minItems",
  "minProperties",
]);
const LOOKUP_UPPER_BOUND_KEYS = new Set([
  "maximum",
  "exclusiveMaximum",
  "maxLength",
  "maxItems",
  "maxProperties",
]);

export type LookupExpansionBudget = { remaining: number };

export function createLookupExpansionBudget(
  limit = MAX_LOOKUP_REFERENCE_EXPANSIONS,
): LookupExpansionBudget {
  return { remaining: limit };
}

type LookupSchemaPart = {
  schema: JsonSchemaObject;
  referenceRoot: JsonSchemaObject | null;
  member?: "inline" | "referenced";
  depth?: number;
};

export type LookupSchemaNode = {
  parts: LookupSchemaPart[];
  identity: JsonSchemaObject;
};

function toLookupSchema(value: unknown): JsonSchemaObject | null {
  return typeof value === "boolean" ? (value ? {} : { not: {} }) : asSchemaObject(value);
}

export function mergeLookupProjections(
  target: Record<string, unknown>,
  siblings: Record<string, unknown>,
): Record<string, unknown> {
  const hasApplicators = (schema: Record<string, unknown>) =>
    Object.keys(schema).some((key) => LOOKUP_APPLICATOR_KEYS.has(key));
  const separateApplicators = hasApplicators(target) && hasApplicators(siblings);
  const merged: Record<string, unknown> = { ...target };
  const residual: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(siblings)) {
    const existing = merged[key];
    if (separateApplicators && LOOKUP_APPLICATOR_KEYS.has(key)) {
      residual[key] = value;
    } else if (
      !Object.hasOwn(merged, key) ||
      LOOKUP_REFERENCE_ANNOTATION_KEYS.has(key) ||
      isDeepStrictEqual(existing, value)
    ) {
      merged[key] = value;
    } else if (
      typeof existing === "number" &&
      typeof value === "number" &&
      (LOOKUP_LOWER_BOUND_KEYS.has(key) || LOOKUP_UPPER_BOUND_KEYS.has(key))
    ) {
      merged[key] = LOOKUP_LOWER_BOUND_KEYS.has(key)
        ? Math.max(existing, value)
        : Math.min(existing, value);
    } else {
      residual[key] = value;
    }
  }
  if (Object.keys(residual).length > 0) {
    merged.allOf = [...(Array.isArray(merged.allOf) ? merged.allOf : []), residual];
  }
  return merged;
}

export function resolveLookupSchemaNode(
  schema: unknown,
  referenceRoot: JsonSchemaObject | null = null,
  budget?: LookupExpansionBudget,
  expandedMembers = new Set<unknown>(),
): LookupSchemaNode | null {
  let current = toLookupSchema(schema);
  if (!current) {
    return null;
  }
  let identity = current;
  let root = referenceRoot;
  const siblings: LookupSchemaPart[] = [];
  const seen = new Set<unknown>();

  while (true) {
    if (
      typeof current.$id === "string" ||
      (!root && (Object.hasOwn(current, "$defs") || Object.hasOwn(current, "definitions")))
    ) {
      root = current;
    }
    const pointer =
      typeof current.$ref === "string" ? parseLocalSchemaRefPointer(current.$ref) : undefined;
    const [definitionsKey, name] = pointer ?? [];
    if (
      pointer?.length !== 2 ||
      (definitionsKey !== "$defs" && definitionsKey !== "definitions") ||
      name === undefined
    ) {
      const parts: LookupSchemaPart[] = [];
      for (const part of [{ schema: current, referenceRoot: root }, ...siblings]) {
        const { allOf, ...rest } = part.schema;
        if (!Array.isArray(allOf)) {
          parts.push(part);
          continue;
        }
        parts.push({ schema: rest, referenceRoot: part.referenceRoot });
        for (const member of allOf) {
          if (!expandedMembers.has(member)) {
            expandedMembers.add(member);
            const memberNode = resolveLookupSchemaNode(
              member,
              part.referenceRoot,
              budget,
              expandedMembers,
            );
            if (!memberNode) {
              return null;
            }
            const referenced = memberNode.identity !== member;
            for (const memberPart of memberNode.parts) {
              parts.push({
                ...memberPart,
                member: referenced ? "referenced" : (memberPart.member ?? "inline"),
                depth: (memberPart.depth ?? 0) + 1,
              });
            }
          }
        }
      }
      return { parts, identity };
    }
    const definitions =
      root && Object.hasOwn(root, definitionsKey) ? asSchemaObject(root[definitionsKey]) : null;
    const target =
      definitions && !isBlockedObjectKey(name) && Object.hasOwn(definitions, name)
        ? definitions[name]
        : undefined;
    const targetSchema = toLookupSchema(target);
    if (
      !targetSchema ||
      seen.has(target) ||
      seen.size >= MAX_LOOKUP_REFERENCE_HOPS ||
      (budget && budget.remaining <= 0)
    ) {
      return null;
    }
    if (budget) {
      budget.remaining -= 1;
    }
    seen.add(target);
    const { $ref: _ref, ...rest } = current;
    if (Object.keys(rest).length > 0) {
      siblings.unshift({ schema: rest, referenceRoot: root });
    }
    current = targetSchema;
    identity = targetSchema;
  }
}

export function combineLookupSchemaNodes(
  nodes: readonly (LookupSchemaNode | null)[],
): LookupSchemaNode | null {
  const resolved = nodes.filter((node): node is LookupSchemaNode => node !== null);
  const [first] = resolved;
  return first ? { parts: resolved.flatMap((node) => node.parts), identity: first.identity } : null;
}

export function lookupSchemaType(node: LookupSchemaNode): JsonSchemaObject["type"] {
  return node.parts.find((part) => part.schema.type !== undefined)?.schema.type;
}

export function lookupSchemaRejectsAll(node: LookupSchemaNode): boolean {
  return node.parts.some(({ schema }) => schema.not === true || isDeepStrictEqual(schema.not, {}));
}

export function lookupSchemaHasChildren(
  node: LookupSchemaNode,
  seen = new Set<JsonSchemaObject>(),
  budget = createLookupExpansionBudget(),
): boolean {
  if (seen.has(node.identity) || lookupSchemaRejectsAll(node)) {
    return false;
  }
  const visited = new Set(seen).add(node.identity);
  return node.parts.some(
    ({ schema, referenceRoot }) =>
      (schema.properties && Object.keys(schema.properties).length > 0) ||
      (schema.additionalProperties && typeof schema.additionalProperties === "object") ||
      (Array.isArray(schema.items)
        ? schema.items.some((entry) => entry && typeof entry === "object")
        : schema.items && typeof schema.items === "object") ||
      LOOKUP_SCHEMA_COMPOSITION_KEYS.some((key) =>
        schema[key]?.some((variant) => {
          const child = resolveLookupSchemaNode(variant, referenceRoot, budget);
          return child ? lookupSchemaHasChildren(child, visited, budget) : false;
        }),
      ),
  );
}
