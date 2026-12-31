import { types as utilTypes } from "node:util";
import { stableStringify } from "@openclaw/normalization-core";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord as isJsonObject } from "@openclaw/normalization-core/record-coerce";
import { SCHEMA_MAP_KEYS } from "./schema-walk.js";
import {
  MAX_TOOL_SCHEMA_DEPTH,
  inheritToolSchemaTruncation,
  reportToolSchemaTruncation,
  toolSchemaChildPosition,
  wasToolSchemaTruncated,
  type ToolSchemaPosition,
} from "./tool-schema-depth.js";
import type { PreparedToolSchemaNormalization } from "./tool-schema-normalization-cache.js";
import { SCHEMA_LITERAL_KEYS } from "./tool-schema-refs.js";

export type RuntimeToolInputSchemaJson =
  | null
  | boolean
  | number
  | string
  | RuntimeToolInputSchemaJson[]
  | { [key: string]: RuntimeToolInputSchemaJson };

export type RuntimeToolInputSchemaProjection = {
  readonly schema: RuntimeToolInputSchemaJson;
  readonly violations: readonly string[];
};

type PublishedSchemaCache = {
  get(json: string): RuntimeToolInputSchemaProjection | undefined;
  set(json: string, projection: RuntimeToolInputSchemaProjection): void;
};

type PublishedRuntimeToolInputSchema = {
  readonly projection: RuntimeToolInputSchemaProjection;
  readonly json: string;
  readonly fingerprint: string;
  readonly canonicalFingerprint: string;
  readonly compactHints: {
    input?: string;
    completeInput?: string | null;
    output?: string | null;
  };
};

const publishedSchemas = new WeakMap<object, PublishedRuntimeToolInputSchema>();

export function getPublishedRuntimeToolInputSchema(
  schema: unknown,
): PublishedRuntimeToolInputSchema | undefined {
  return schema !== null && typeof schema === "object" ? publishedSchemas.get(schema) : undefined;
}

export function publishRuntimeToolInputSchema(
  schema: unknown,
  path = "parameters",
  toolName?: string,
  cache?: PublishedSchemaCache,
): RuntimeToolInputSchemaProjection {
  const published = getPublishedRuntimeToolInputSchema(schema);
  if (published) {
    return projectRuntimeToolInputSchema(schema, path, toolName);
  }
  let json = "";
  const projection = projectToolInputSchema(schema, path, (text) => (json = text), toolName, cache);
  if (
    projection.violations.length > 0 ||
    !isJsonObject(projection.schema) ||
    (cache && getPublishedRuntimeToolInputSchema(projection.schema))
  ) {
    return projection;
  }
  inheritToolSchemaTruncation(schema, projection.schema);
  const pending: RuntimeToolInputSchemaJson[] = [projection.schema];
  while (pending.length > 0) {
    const value = pending.pop();
    if (value && typeof value === "object") {
      for (const child of Object.values(value)) {
        pending.push(child);
      }
      Object.freeze(value);
    }
  }
  Object.freeze(projection.violations);
  Object.freeze(projection);
  let fingerprint: string | undefined;
  let canonicalFingerprint: string | undefined;
  let compactHints: PublishedRuntimeToolInputSchema["compactHints"] | undefined;
  publishedSchemas.set(
    projection.schema,
    Object.freeze({
      projection,
      json,
      get fingerprint() {
        return (fingerprint ??= sha256Hex(json));
      },
      get canonicalFingerprint() {
        return (canonicalFingerprint ??= sha256Hex(stableStringify(projection.schema)));
      },
      get compactHints() {
        return (compactHints ??= {});
      },
    }),
  );
  if (cache && !wasToolSchemaTruncated(projection.schema)) {
    cache.set(json, projection);
  }
  return projection;
}

function isNonFiniteNumberValue(value: unknown): boolean {
  if (typeof value === "number") {
    return !Number.isFinite(value);
  }
  if (value === null || typeof value !== "object" || !utilTypes.isNumberObject(value)) {
    return false;
  }
  return !Number.isFinite(Number.prototype.valueOf.call(value));
}

function projectToolInputSchema(
  value: unknown,
  path: string,
  captureJson?: (text: string) => void,
  toolName?: string,
  cache?: PublishedSchemaCache,
): RuntimeToolInputSchemaProjection {
  const nonFiniteNumber = {
    path: null as string | null,
  };
  const ancestors: Array<{
    value: object;
    pathLength: number;
    position: ToolSchemaPosition | undefined;
  }> = [];
  const segments = [path];
  let isRoot = true;
  let truncated = false;
  let text: string | undefined;
  try {
    text = JSON.stringify(value, function (this: object, key, sourceEntry) {
      let entry = sourceEntry;
      while (ancestors.length > 0 && ancestors[ancestors.length - 1]?.value !== this) {
        const parent = ancestors.pop();
        if (parent) {
          segments.length = parent.pathLength;
        }
      }
      const position: ToolSchemaPosition | undefined = isRoot
        ? { kind: "schema", depth: 0 }
        : toolSchemaChildPosition(ancestors[ancestors.length - 1]?.position, this, key, entry);
      if (position?.kind === "schema" && wasToolSchemaTruncated(entry)) {
        truncated = true;
      }
      if (position?.kind === "schema" && position.depth > MAX_TOOL_SCHEMA_DEPTH) {
        truncated = true;
        entry = {};
      }
      const invalidNumber = nonFiniteNumber.path === null && isNonFiniteNumberValue(entry);
      if (invalidNumber || (entry && typeof entry === "object")) {
        const prefixLength = segments.length;
        if (!isRoot) {
          if (Array.isArray(this)) {
            segments.push("[", key, "]");
          } else {
            segments.push(".", key);
          }
        }
        if (invalidNumber) {
          nonFiniteNumber.path = segments.join("");
          segments.length = prefixLength;
        } else {
          ancestors.push({ value: entry, pathLength: prefixLength, position });
        }
      }
      isRoot = false;
      return entry;
    });
  } catch {}
  if (!text || nonFiniteNumber.path !== null) {
    const violationPath = text ? nonFiniteNumber.path : path;
    return {
      schema: {},
      violations: [`${violationPath} is not JSON-serializable`],
    };
  }
  if (truncated) {
    reportToolSchemaTruncation(value, toolName);
  } else if (cache && !wasToolSchemaTruncated(value)) {
    const cached = cache.get(text);
    if (cached) {
      return cached;
    }
  }
  const schema = inheritToolSchemaTruncation(
    undefined,
    JSON.parse(text) as RuntimeToolInputSchemaJson,
    truncated,
  );
  captureJson?.(text);
  const violations: string[] = [];
  if (!isJsonObject(schema)) {
    violations.push(`${path} must be a JSON object schema`);
  } else if (schema.type !== undefined && schema.type !== "object") {
    violations.push(`${path}.type must be "object"`);
  }
  if (!inspectJsonSchema(schema, [path], violations)) {
    return { schema: {}, violations: [`${path} is not a JSON value`] };
  }
  return {
    schema,
    violations,
  };
}

function inspectJsonSchema(
  schema: RuntimeToolInputSchemaJson,
  path: (string | number)[],
  violations: string[],
  inspectKeywords = true,
): boolean {
  if (Array.isArray(schema)) {
    let index = 0;
    for (const entry of schema) {
      path.push("[", index++, "]");
      const valid = inspectJsonSchema(entry, path, violations, inspectKeywords);
      path.length -= 3;
      if (!valid) {
        return false;
      }
    }
    return true;
  }
  if (!isJsonObject(schema)) {
    return typeof schema !== "number" || Number.isFinite(schema);
  }
  if (inspectKeywords) {
    for (const key of ["$dynamicRef", "$dynamicAnchor"] as const) {
      if (key in schema) {
        violations.push(`${path.join("")}.${key}`);
      }
    }
  }
  for (const key of Object.keys(schema)) {
    const value = schema[key];
    if (typeof value === "number" && !Number.isFinite(value)) {
      return false;
    }
    if (!value || typeof value !== "object") {
      continue;
    }
    path.push(".", key);
    const inspectChildKeywords = inspectKeywords && !SCHEMA_LITERAL_KEYS.has(key);
    if (inspectChildKeywords && SCHEMA_MAP_KEYS.has(key) && isJsonObject(value)) {
      for (const schemaName of Object.keys(value)) {
        path.push(".", schemaName);
        // eslint-disable-next-line @typescript-eslint/no-non-null-assertion -- Own keys of parsed JSON always have values.
        const valid = inspectJsonSchema(value[schemaName]!, path, violations);
        path.length -= 2;
        if (!valid) {
          return false;
        }
      }
    } else if (!inspectJsonSchema(value, path, violations, inspectChildKeywords)) {
      return false;
    }
    path.length -= 2;
  }
  return true;
}

export function projectRuntimeToolInputSchema(
  schema: unknown,
  path = "parameters",
  toolName?: string,
): RuntimeToolInputSchemaProjection {
  const published = getPublishedRuntimeToolInputSchema(schema);
  if (published) {
    if (wasToolSchemaTruncated(schema)) {
      reportToolSchemaTruncation(schema, toolName);
    }
    return published.projection;
  }
  return projectToolInputSchema(schema, path, undefined, toolName);
}

export function prepareRuntimeToolInputSchema(
  schema: unknown,
  path: string,
  toolName?: string,
): {
  projection: RuntimeToolInputSchemaProjection;
  normalization?: PreparedToolSchemaNormalization;
} {
  const published = getPublishedRuntimeToolInputSchema(schema);
  if (published) {
    return { projection: projectRuntimeToolInputSchema(schema, path, toolName) };
  }
  let inputJson: string | undefined;
  const projection = projectToolInputSchema(
    schema,
    path,
    (text) => {
      inputJson = text;
    },
    toolName,
  );
  return {
    projection,
    ...(schema && typeof schema === "object" && inputJson && projection.violations.length === 0
      ? { normalization: { source: schema, inputJson } }
      : {}),
  };
}
