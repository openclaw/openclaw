import {
  mapJsonSchema,
  parseLocalSchemaRefPointer,
} from "@openclaw/normalization-core/json-schema";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { schemaAnnotationsOnly } from "../shared/json-schema-literals.js";
import {
  asSchemaObject,
  type ConfigJsonSchemaObject as JsonSchemaObject,
  isExtensionRootRef,
} from "./schema.shared.js";

const REF_CONTAINER_KEYS = new Set(["$ref", "$schema", "$defs", "definitions"]);
const MAX_EXPANSION_DEPTH = 5;
const MAX_REF_CHAIN = 32;
const MAX_EXPANDED_BYTES = 256 * 1024;

type ResolvedLookupRef = {
  schema: JsonSchemaObject;
  source: JsonSchemaObject;
  annotations: JsonSchemaObject;
};

const mountedRefsByRoot = new WeakMap<
  JsonSchemaObject,
  WeakMap<object, ResolvedLookupRef | null>
>();

function readMountedRefs(root: JsonSchemaObject): WeakMap<object, ResolvedLookupRef | null> {
  const cached = mountedRefsByRoot.get(root);
  if (cached) {
    return cached;
  }
  const refs = new WeakMap<object, ResolvedLookupRef | null>();
  const entries = root.properties?.plugins?.properties?.entries?.properties;
  const mounts = [
    ...Object.values(entries ?? {}).map((entry) => entry.properties?.config),
    ...Object.values(root.properties?.channels?.properties ?? {}),
  ];
  for (const mount of mounts) {
    if (mount) {
      mapJsonSchema(mount, (node, ancestors) => {
        if (isExtensionRootRef(node, ancestors)) {
          refs.set(node, null);
        }
        return node;
      });
    }
  }
  mountedRefsByRoot.set(root, refs);
  return refs;
}

function readBareRef(
  schema: JsonSchemaObject,
): { ref: string; annotations: JsonSchemaObject } | null {
  if (typeof schema.$ref !== "string") {
    return null;
  }
  const annotations = schemaAnnotationsOnly(schema);
  return Object.keys(schema).every(
    (key) => REF_CONTAINER_KEYS.has(key) || Object.hasOwn(annotations, key),
  )
    ? { ref: schema.$ref, annotations }
    : null;
}

function resolveRefTarget(root: JsonSchemaObject, ref: string): JsonSchemaObject | null {
  const tokens = parseLocalSchemaRefPointer(ref);
  if (!tokens) {
    return null;
  }
  let current: unknown = root;
  for (const token of tokens) {
    const parent = asOptionalObjectRecord(current);
    if (!parent || !Object.hasOwn(parent, token)) {
      return null;
    }
    current = parent[token];
  }
  return asSchemaObject(current);
}

function resolveLookupRef(schema: JsonSchemaObject, root: JsonSchemaObject): ResolvedLookupRef {
  const mounted = readMountedRefs(root);
  const seen = new Set<string>();
  let current = schema;
  const annotations: JsonSchemaObject[] = [];
  for (let bare = readBareRef(current); bare; bare = readBareRef(current)) {
    const canFollow = mounted.has(current) && !seen.has(bare.ref) && seen.size < MAX_REF_CHAIN;
    const target = canFollow ? resolveRefTarget(root, bare.ref) : null;
    if (!target) {
      return { schema, source: schema, annotations: {} };
    }
    seen.add(bare.ref);
    annotations.push(bare.annotations);
    current = target;
  }
  const merged: JsonSchemaObject = Object.assign({}, ...annotations.toReversed());
  return {
    schema: Object.keys(merged).length > 0 ? { ...current, ...merged } : current,
    source: current,
    annotations: merged,
  };
}

function readLookupRef(schema: JsonSchemaObject, root: JsonSchemaObject): ResolvedLookupRef | null {
  if (typeof schema.$ref !== "string") {
    return null;
  }
  const refs = readMountedRefs(root);
  if (!refs.has(schema)) {
    return null;
  }
  const resolved = refs.get(schema) ?? resolveLookupRef(schema, root);
  refs.set(schema, resolved);
  return resolved.schema === schema ? null : resolved;
}

export function followLookupRef(
  schema: JsonSchemaObject,
  root: JsonSchemaObject,
): JsonSchemaObject {
  return readLookupRef(schema, root)?.schema ?? schema;
}

export function createLookupVariantReader(root: JsonSchemaObject) {
  const searched = new Set<unknown>();
  return {
    followedRef: () => searched.size > 0,
    read: (variant: JsonSchemaObject): JsonSchemaObject | null => {
      const target = followLookupRef(variant, root);
      if (target !== variant) {
        if (searched.has(variant.$ref)) {
          return null;
        }
        searched.add(variant.$ref);
      }
      return target;
    },
  };
}

export type LookupRefReader = (
  schema: JsonSchemaObject,
  depth: number,
) => { schema: JsonSchemaObject; readRef: LookupRefReader };

export const keepLookupRefs: LookupRefReader = (schema) => ({ schema, readRef: keepLookupRefs });

export function createLookupRefReader(
  root: JsonSchemaObject,
  project: (schema: JsonSchemaObject, depth: number) => unknown,
): LookupRefReader {
  let remainingBytes = MAX_EXPANDED_BYTES;
  const sourceBytesByDepth = Array.from(
    { length: MAX_EXPANSION_DEPTH + 1 },
    () => new Map<JsonSchemaObject, number>(),
  );
  const countEntryBytes = (schema: JsonSchemaObject, depth: number): number => {
    const bytes = Buffer.byteLength(JSON.stringify(project(schema, depth)), "utf8");
    return bytes > 2 ? bytes - 1 : 0;
  };
  const countObjectBytes = (entryBytes: number): number => Math.max(entryBytes + 1, 2);
  const countAddedBytes = (
    ref: JsonSchemaObject,
    { source, annotations }: ResolvedLookupRef,
    depth: number,
  ): number => {
    const sourceBytes = sourceBytesByDepth[depth]?.get(source) ?? countEntryBytes(source, depth);
    sourceBytesByDepth[depth]?.set(source, sourceBytes);
    const replaced = Object.fromEntries(
      Object.entries(source).filter(([key]) => Object.hasOwn(annotations, key)),
    );
    const expandedBytes =
      sourceBytes - countEntryBytes(replaced, depth) + countEntryBytes(annotations, depth);
    return countObjectBytes(expandedBytes) - countObjectBytes(countEntryBytes(ref, depth));
  };
  const readWithin =
    (active: readonly unknown[]): LookupRefReader =>
    (schema, depth) => {
      const unresolved = { schema, readRef: readWithin(active) };
      const target = depth > MAX_EXPANSION_DEPTH ? null : readLookupRef(schema, root);
      if (!target || (depth > 1 && active.includes(schema.$ref))) {
        return unresolved;
      }
      const addedBytes = countAddedBytes(schema, target, depth);
      if (addedBytes > remainingBytes) {
        return unresolved;
      }
      remainingBytes -= addedBytes;
      return { schema: target.schema, readRef: readWithin([...active, schema.$ref]) };
    };
  return readWithin([]);
}
