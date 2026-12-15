import { isDeepStrictEqual } from "node:util";
import { parseLocalSchemaRefPointer } from "@openclaw/normalization-core/json-schema";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import {
  asSchemaObject,
  type ConfigJsonSchemaObject as JsonSchemaObject,
} from "./schema.shared.js";

export const LOOKUP_SCHEMA_COMPOSITION_KEYS = ["anyOf", "oneOf", "allOf"] as const;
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
const UNCONSTRAINED_SCHEMA: JsonSchemaObject = {};
export const REJECTING_SCHEMA: JsonSchemaObject = { not: {} };

export type LookupPart = {
  schema: unknown;
  referenceRoot: JsonSchemaObject | null;
  referenced?: boolean;
};

export type LookupAtom = {
  schema: JsonSchemaObject;
  referenceRoot: JsonSchemaObject | null;
  referenced?: boolean;
  member?: "inline" | "referenced";
  depth?: number;
  rank: readonly number[];
};

export type LookupFlat = { atoms: LookupAtom[]; identity: JsonSchemaObject; rejectsAll: boolean };

export type LookupNode = { parts: LookupPart[]; plain?: boolean; flat?: LookupFlat };

export type LookupContext = {
  flats: WeakMap<JsonSchemaObject, Map<JsonSchemaObject | null, LookupFlat[]>>;
};

export function createLookupContext(): LookupContext {
  return { flats: new WeakMap() };
}

function toLookupSchema(value: unknown): JsonSchemaObject | null {
  return typeof value === "boolean"
    ? value
      ? UNCONSTRAINED_SCHEMA
      : REJECTING_SCHEMA
    : asSchemaObject(value);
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
    appendLookupAllOf(merged, [residual]);
  }
  return merged;
}

export function appendLookupAllOf(target: Record<string, unknown>, entries: unknown[]): void {
  const allOf: unknown[] = Array.isArray(target.allOf) ? [...target.allOf] : [];
  const seen = new Set(allOf.map((entry) => JSON.stringify(entry)));
  for (const entry of entries) {
    const key = JSON.stringify(entry);
    if (!seen.has(key)) {
      seen.add(key);
      allOf.push(entry);
    }
  }
  target.allOf = allOf;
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

function resolveLookupReference(
  root: JsonSchemaObject | null,
  [definitionsKey, name]: [string, string],
): JsonSchemaObject | null {
  const definitions =
    root && Object.hasOwn(root, definitionsKey) ? asSchemaObject(root[definitionsKey]) : null;
  return definitions && !isBlockedObjectKey(name) && Object.hasOwn(definitions, name)
    ? toLookupSchema(definitions[name])
    : null;
}

type LookupReferenceChain = {
  target: JsonSchemaObject;
  targetRoot: JsonSchemaObject | null;
  root: JsonSchemaObject | null;
  siblings: LookupAtom[];
  hops: number;
};

function followLookupReferences(
  schema: JsonSchemaObject,
  contextRoot: JsonSchemaObject | null,
): LookupReferenceChain | null {
  let current = schema;
  let currentRoot = contextRoot;
  const siblings: LookupAtom[] = [];
  const seen = new Set<JsonSchemaObject>();
  for (;;) {
    const root = lookupReferenceRoot(current, currentRoot);
    const pointer = lookupReferencePointer(current);
    if (!pointer) {
      return { target: current, targetRoot: currentRoot, root, siblings, hops: seen.size };
    }
    const target = resolveLookupReference(root, pointer);
    if (!target || seen.has(target)) {
      return null;
    }
    const { $ref: _ref, ...rest } = current;
    if (Object.keys(rest).length > 0) {
      const rank = Array.from(seen, () => 0);
      siblings.unshift({ schema: rest, referenceRoot: root, referenced: true, rank });
    }
    seen.add(target);
    currentRoot = root;
    current = target;
  }
}

export function flattenLookupPart(
  ctx: LookupContext,
  value: unknown,
  contextRoot: JsonSchemaObject | null,
  referenced: boolean,
): LookupFlat | null {
  const schema = toLookupSchema(value);
  const cached = schema && ctx.flats.get(schema)?.get(contextRoot)?.[referenced ? 1 : 0];
  if (cached) {
    return cached;
  }
  const chain = schema && followLookupReferences(schema, contextRoot);
  if (!schema || !chain) {
    return null;
  }
  const flat =
    chain.target !== schema && chain.siblings.length === 0
      ? flattenLookupPart(ctx, chain.target, chain.targetRoot, true)
      : collectLookupConjuncts(schema, chain, referenced);
  if (flat) {
    let roots = ctx.flats.get(schema);
    if (!roots) {
      ctx.flats.set(schema, (roots = new Map()));
    }
    const entry = roots.get(contextRoot) ?? [];
    entry[referenced ? 1 : 0] = flat;
    roots.set(contextRoot, entry);
  }
  return flat;
}

function collectLookupConjuncts(
  schema: JsonSchemaObject,
  chain: LookupReferenceChain,
  referenced: boolean,
): LookupFlat | null {
  const atoms: LookupAtom[] = [];
  const visited = new Map<JsonSchemaObject, Set<JsonSchemaObject | null>>();
  const visit = (
    start: JsonSchemaObject,
    { target, root, siblings, hops }: LookupReferenceChain,
    atom: Omit<LookupAtom, "schema" | "referenceRoot">,
  ): boolean => {
    const viaReference = target !== start;
    const member =
      atom.member && (atom.member === "referenced" || viaReference) ? "referenced" : atom.member;
    const parts: LookupAtom[] = [
      {
        ...atom,
        schema: target,
        referenceRoot: root,
        referenced: atom.referenced || viaReference,
        rank: [...atom.rank, ...Array.from({ length: hops }, () => 0)],
      },
      ...siblings.map((sibling) => ({ ...sibling, rank: [...atom.rank, ...sibling.rank] })),
    ];
    for (const part of parts) {
      const roots = visited.get(part.schema) ?? new Set();
      if (roots.has(part.referenceRoot)) {
        continue;
      }
      visited.set(part.schema, roots.add(part.referenceRoot));
      const { allOf, ...rest } = part.schema;
      atoms.push({ ...part, member, schema: Array.isArray(allOf) ? rest : part.schema });
      for (const [index, value] of (Array.isArray(allOf) ? allOf : []).entries()) {
        const entry = toLookupSchema(value);
        const memberChain = entry && followLookupReferences(entry, part.referenceRoot);
        if (
          !entry ||
          !memberChain ||
          !visit(entry, memberChain, {
            referenced: part.referenced,
            member: member === "referenced" || entry !== value ? "referenced" : "inline",
            depth: (atom.depth ?? 0) + 1,
            rank: [...part.rank, 3, 2, index],
          })
        ) {
          return false;
        }
      }
    }
    return true;
  };
  return visit(schema, chain, { referenced, rank: [] })
    ? {
        atoms,
        identity: chain.target,
        rejectsAll: atoms.some(
          ({ schema: atomSchema }) =>
            atomSchema.not === true || isDeepStrictEqual(atomSchema.not, {}),
        ),
      }
    : null;
}

export function flattenLookupNode(ctx: LookupContext, node: LookupNode): LookupFlat | null {
  if (node.flat) {
    return node.flat;
  }
  const flats: LookupFlat[] = [];
  for (const { schema, referenceRoot, referenced } of node.parts) {
    const flat = flattenLookupPart(ctx, schema, referenceRoot, referenced === true);
    if (!flat) {
      return null;
    }
    flats.push(flat);
  }
  const [first] = flats;
  if (!first || flats.length === 1) {
    return (node.flat = first) ?? null;
  }
  const atoms: LookupAtom[] = [];
  const seen = new Set<LookupAtom>();
  for (const [index, flat] of flats.entries()) {
    for (const atom of flat.atoms) {
      if (!seen.has(atom)) {
        seen.add(atom);
        atoms.push({ ...atom, rank: [index, ...atom.rank] });
      }
    }
  }
  return (node.flat = {
    atoms,
    identity: first.identity,
    rejectsAll: flats.some(({ rejectsAll }) => rejectsAll),
  });
}

export function lookupSchemaType(flat: LookupFlat): JsonSchemaObject["type"] {
  return flat.atoms.find(({ schema }) => schema.type !== undefined)?.schema.type;
}
