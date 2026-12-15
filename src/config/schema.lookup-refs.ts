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
  referenced?: boolean;
  member?: "inline" | "referenced";
  depth?: number;
};

type LookupSchemaContext = Pick<LookupSchemaPart, "referenceRoot" | "referenced">;

export type LookupSchemaNode = {
  parts: LookupSchemaPart[];
  identity: JsonSchemaObject;
  plain?: boolean;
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

export function lookupReferenceRoot(
  schema: JsonSchemaObject,
  root: JsonSchemaObject | null,
): JsonSchemaObject | null {
  return typeof schema.$id === "string" ||
    (!root && (Object.hasOwn(schema, "$defs") || Object.hasOwn(schema, "definitions")))
    ? schema
    : root;
}

function lookupReferencePointer(schema: JsonSchemaObject): [string, string] | undefined {
  const pointer =
    typeof schema.$ref === "string" ? parseLocalSchemaRefPointer(schema.$ref) : undefined;
  const [definitionsKey, name] = pointer ?? [];
  return pointer?.length === 2 &&
    (definitionsKey === "$defs" || definitionsKey === "definitions") &&
    name !== undefined
    ? [definitionsKey, name]
    : undefined;
}

export function isLookupReference(schema: unknown): boolean {
  const object = asSchemaObject(schema);
  return object !== null && lookupReferencePointer(object) !== undefined;
}

export function resolveLookupSchemaNode(
  schema: unknown,
  parent: LookupSchemaContext | null = null,
  budget?: LookupExpansionBudget,
  expandedMembers = new Set<unknown>(),
): LookupSchemaNode | null {
  let current = toLookupSchema(schema);
  if (!current) {
    return null;
  }
  let identity = current;
  let root = parent?.referenceRoot ?? null;
  let referenced = parent?.referenced === true;
  const plain = current === schema && !referenced;
  const siblings: LookupSchemaPart[] = [];
  const seen = new Set<unknown>();

  while (true) {
    root = lookupReferenceRoot(current, root);
    const pointer = lookupReferencePointer(current);
    if (!pointer) {
      const parts: LookupSchemaPart[] = [];
      for (const part of [{ schema: current, referenceRoot: root, referenced }, ...siblings]) {
        const { allOf, ...rest } = part.schema;
        if (!Array.isArray(allOf)) {
          parts.push(part);
          continue;
        }
        parts.push({ ...part, schema: rest });
        for (const member of allOf) {
          if (!expandedMembers.has(member)) {
            expandedMembers.add(member);
            const memberNode = resolveLookupSchemaNode(member, part, budget, expandedMembers);
            if (!memberNode) {
              return null;
            }
            const viaReference = memberNode.identity !== member;
            for (const memberPart of memberNode.parts) {
              parts.push({
                ...memberPart,
                member: viaReference ? "referenced" : (memberPart.member ?? "inline"),
                depth: (memberPart.depth ?? 0) + 1,
              });
            }
          }
        }
      }
      return { parts, identity, plain: plain && !referenced };
    }
    const [definitionsKey, name] = pointer;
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
    referenced = true;
    const { $ref: _ref, ...rest } = current;
    if (Object.keys(rest).length > 0) {
      siblings.unshift({ schema: rest, referenceRoot: root, referenced });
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
  if (resolved.length === 1) {
    return first ?? null;
  }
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
    ({ schema, referenceRoot, referenced }) =>
      (schema.properties && Object.keys(schema.properties).length > 0) ||
      (schema.additionalProperties && typeof schema.additionalProperties === "object") ||
      (Array.isArray(schema.items)
        ? schema.items.some((entry) => entry && typeof entry === "object")
        : schema.items && typeof schema.items === "object") ||
      LOOKUP_SCHEMA_COMPOSITION_KEYS.some((key) =>
        schema[key]?.some((variant) => {
          const child = resolveLookupSchemaNode(variant, { referenceRoot, referenced }, budget);
          return child ? lookupSchemaHasChildren(child, visited, budget) : false;
        }),
      ),
  );
}
