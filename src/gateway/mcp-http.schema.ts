import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { SESSIONS_HISTORY_MAX_BYTES } from "../agents/tools/sessions-history-limits.js";
import { logWarn } from "../logger.js";
import {
  intersectPropertySchemas,
  readSchemaTypeNames,
} from "../shared/json-schema-conjunction.js";
import { inlineLocalSchemaRefs, findJsonSchemaShapeError } from "../shared/json-schema-defaults.js";
import { mergeLiteralSchemas } from "../shared/json-schema-literals.js";
import type { resolveGatewayScopedTools } from "./tool-resolution.js";

const TOOL_INPUT_SCHEMA_TOP_LEVEL_UNION_KEYWORDS = ["allOf", "anyOf", "oneOf"] as const;
const MCP_LOOPBACK_LOG_PREFIX = "mcp-loopback";

type McpToolSchemaMeta = {
  "anthropic/maxResultSizeChars": number;
};

export type McpLoopbackTool = Awaited<
  ReturnType<typeof resolveGatewayScopedTools>
>["tools"][number];

export type McpToolSchemaEntry = {
  name: string;
  description: string | undefined;
  inputSchema: Record<string, unknown>;
  _meta?: McpToolSchemaMeta;
};

export function readMcpLoopbackToolName(tool: McpLoopbackTool): string | undefined {
  return normalizeOptionalString(tool.name);
}

function readLoopbackToolParameters(tool: McpLoopbackTool): Record<string, unknown> | undefined {
  let value;
  try {
    value = tool.parameters;
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return {};
  }
  try {
    return { ...value };
  } catch {
    return undefined;
  }
}

// MCP clients vary in union-schema support. Merge only safe object variants and
// report the ones that cannot merge, so generated forms stay usable and a lost
// constraint is never silent. Returns one required-key set per merged variant.
function mergeVariantsIntoProperties(
  variants: readonly unknown[],
  toolName: string,
  mergedProps: Record<string, boolean | Record<string, unknown>>,
): Set<string>[] {
  const requiredSets: Set<string>[] = [];
  for (const variant of variants) {
    if (variant === true) {
      requiredSets.push(new Set());
      continue;
    }
    if (!isRecord(variant)) {
      continue;
    }
    const props = isRecord(variant.properties) ? variant.properties : undefined;
    if (props) {
      for (const [key, schema] of Object.entries(props)) {
        if (!isPropertySchema(schema)) {
          warnSchemaOnce(
            `${MCP_LOOPBACK_LOG_PREFIX}: malformed schema definition for "${toolName}.${key}", ignoring that variant`,
          );
          continue;
        }
        if (!Object.hasOwn(mergedProps, key)) {
          mergedProps[key] = schema;
          continue;
        }
        const existing = mergedProps[key]!;
        if (existing === true || schema === true) {
          mergedProps[key] = true;
          continue;
        }
        if (existing === false) {
          mergedProps[key] = schema;
          continue;
        }
        if (schema === false) {
          continue;
        }
        if (isDeepStrictEqual(existing, schema, { skipPrototype: true })) {
          continue;
        }
        const mergedLiterals = mergeLiteralSchemas(existing, schema);
        if (mergedLiterals) {
          mergedProps[key] = mergedLiterals;
          continue;
        }
        warnSchemaOnce(
          `${MCP_LOOPBACK_LOG_PREFIX}: conflicting schema definitions for "${toolName}.${key}", keeping the first variant`,
        );
      }
    }
    requiredSets.push(readRequiredKeys(variant.required));
  }
  return requiredSets;
}

function readRequiredKeys(value: unknown): Set<string> {
  return new Set(
    Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : [],
  );
}

function readSchemaVariants(value: unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

function hasTopLevelUnion(schema: Record<string, unknown>): boolean {
  return TOOL_INPUT_SCHEMA_TOP_LEVEL_UNION_KEYWORDS.some((keyword) =>
    Object.hasOwn(schema, keyword),
  );
}

// Root properties, each allOf branch, and each sibling union keyword all hold at
// once, so a key constrained on both sides of such a boundary publishes the exact
// intersection: flat when one schema states both constraints, and a nested
// conjunction when each side needs its own evaluation scope. Alternatives within
// one keyword stay on the keep-first-and-warn contract instead.
function combineConjunctiveProps(
  target: Record<string, boolean | Record<string, unknown>>,
  source: Record<string, boolean | Record<string, unknown>>,
  toolName: string,
): void {
  for (const [key, schema] of Object.entries(source)) {
    if (!Object.hasOwn(target, key)) {
      target[key] = schema;
      continue;
    }
    const existing = target[key]!;
    const intersected = intersectPropertySchemas(existing, schema);
    if (isNestedConjunction(intersected) && !isNestedConjunction(existing)) {
      warnSchemaOnce(
        `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" constrains "${key}" on both sides of a combined top-level schema; publishing both constraints as a nested conjunction so neither is weakened`,
      );
    }
    target[key] = intersected;
  }
}

function isNestedConjunction(schema: boolean | Record<string, unknown>): boolean {
  return isRecord(schema) && Object.hasOwn(schema, "allOf");
}

// Keywords this flattener either folds into the published object schema or that
// only document it. Anything else on a branch is a real constraint the single
// flat schema would silently drop.
const FLATTENED_BRANCH_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "$comment",
  "default",
  "deprecated",
  "description",
  "example",
  "examples",
  "readOnly",
  "title",
  "writeOnly",
]);

function findUnsupportedBranchKeyword(
  branch: Record<string, unknown>,
  conjunctive = false,
): string | undefined {
  return Object.keys(branch).find(
    (keyword) =>
      !FLATTENED_BRANCH_KEYWORDS.has(keyword) &&
      !(conjunctive && (keyword === "minProperties" || keyword === "maxProperties")),
  );
}

function branchTypeAdmitsObject(value: unknown): boolean {
  if (value === undefined) {
    return true;
  }
  const names = readSchemaTypeNames(value);
  return names ? names.has("object") : false;
}

// An `additionalProperties` other than `true` restricts the keys of the conjunct
// that declares it, so the flattened object can republish it only when no other
// combined schema contributed a key that conjunct does not list.
type ClosedConjunct = {
  readonly label: string;
  readonly value: unknown;
  readonly keys: ReadonlySet<string>;
};

function readClosedConjunct(
  schema: Record<string, unknown>,
  label: string,
  keys: readonly string[],
): ClosedConjunct | undefined {
  const value = schema.additionalProperties;
  if (value === undefined || value === true) {
    return undefined;
  }
  return { label, value, keys: new Set(keys) };
}

function resolveAdditionalProperties(
  conjuncts: readonly ClosedConjunct[],
  mergedKeys: readonly string[],
  toolName: string,
): { readonly published: unknown } | undefined {
  let published: unknown;
  for (const conjunct of conjuncts) {
    const foreign = mergedKeys.find((key) => !conjunct.keys.has(key));
    if (foreign !== undefined) {
      warnSchemaOnce(
        `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" closes ${conjunct.label} to additional properties while another combined schema contributes "${foreign}"; skipping the tool instead of publishing a weakened constraint`,
      );
      return undefined;
    }
    if (conjunct.value === false || published === false) {
      published = false;
      continue;
    }
    if (published === undefined || isDeepStrictEqual(published, conjunct.value)) {
      published = conjunct.value;
      continue;
    }
    warnSchemaOnce(
      `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" input schema constrains "additionalProperties" differently across combined top-level schemas; skipping the tool instead of publishing a weakened constraint`,
    );
    return undefined;
  }
  return { published };
}

// Collapses every top-level union keyword into the single object schema native
// tool definitions require. `anyOf`/`oneOf` branches are alternatives, so only a
// key required by every branch stays required; `allOf` branches all hold, so
// their required keys are added. Sibling `properties`/`required` on the root are
// kept rather than replaced, and an empty union list is reported instead of
// being left in place for the provider to reject. Branch-level constraints are
// carried over where one flat object can express them. Returns undefined when a
// conjunct makes every flattening lossy; the caller skips the tool.
function flattenTopLevelUnionSchema(
  raw: Record<string, unknown>,
  toolName: string,
): Record<string, unknown> | undefined {
  const mergedProps = Object.create(null) as Record<string, boolean | Record<string, unknown>>;
  if (isRecord(raw.properties)) {
    for (const [key, schema] of Object.entries(raw.properties)) {
      if (isPropertySchema(schema)) {
        mergedProps[key] = schema;
      }
    }
  }
  const required = readRequiredKeys(raw.required);
  const bounds: Partial<Record<"minProperties" | "maxProperties", number>> = {};
  const closedConjuncts: ClosedConjunct[] = [];
  const rootClosure = readClosedConjunct(raw, "the root schema", Object.keys(mergedProps));
  if (rootClosure) {
    closedConjuncts.push(rootClosure);
  }
  for (const keyword of TOOL_INPUT_SCHEMA_TOP_LEVEL_UNION_KEYWORDS) {
    const variants = readSchemaVariants(raw[keyword]);
    if (!variants || variants.length > 0) {
      continue;
    }
    warnSchemaOnce(
      `${MCP_LOOPBACK_LOG_PREFIX}: dropping empty top-level "${keyword}" for "${toolName}", native tool schemas reject it`,
    );
  }
  // Sibling anyOf and oneOf apply together, so each keyword's alternatives decide
  // their own required keys instead of pooling branches into one alternative set.
  for (const keyword of ["anyOf", "oneOf"] as const) {
    const alternatives = readSchemaVariants(raw[keyword]) ?? [];
    if (alternatives.length === 0) {
      continue;
    }
    for (const alternative of alternatives) {
      const dropped = isRecord(alternative) ? findUnsupportedBranchKeyword(alternative) : undefined;
      if (dropped) {
        // Alternatives keep the established keep-first publishing contract, so
        // report the dropped branch constraint rather than withholding the tool.
        warnSchemaOnce(
          `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" has a "${keyword}" alternative constraining "${dropped}", which the flattened object schema does not carry`,
        );
      }
    }
    // SAFETY: fresh null-prototype map; mergeVariantsIntoProperties validates every entry.
    const groupProps = Object.create(null) as Record<string, boolean | Record<string, unknown>>;
    const requiredSets = mergeVariantsIntoProperties(alternatives, toolName, groupProps);
    combineConjunctiveProps(mergedProps, groupProps, toolName);
    for (const key of requiredSets[0] ?? []) {
      if (requiredSets.every((set) => set.has(key))) {
        required.add(key);
      }
    }
  }
  // Every allOf branch holds on every instance, so a branch keyword this
  // flattener does not fold in is a real constraint the published schema would
  // lose. Withhold the tool by name instead of advertising a weaker definition.
  for (const branch of readSchemaVariants(raw.allOf) ?? []) {
    if (branch === true) {
      continue;
    }
    if (!isRecord(branch)) {
      warnSchemaOnce(
        `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" has an allOf branch that is not an object schema; skipping the tool instead of publishing a weakened constraint`,
      );
      return undefined;
    }
    if (!branchTypeAdmitsObject(branch.type)) {
      warnSchemaOnce(
        `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" has an allOf branch whose "type" excludes objects; skipping the tool instead of publishing a weakened constraint`,
      );
      return undefined;
    }
    for (const key of ["minProperties", "maxProperties"] as const) {
      const limit = branch[key];
      if (limit === undefined) {
        continue;
      }
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0) {
        warnSchemaOnce(
          `${MCP_LOOPBACK_LOG_PREFIX}: invalid "${key}" on "${toolName}", skipping the tool`,
        );
        return undefined;
      }
      const current = bounds[key] ?? raw[key];
      const combine = key === "minProperties" ? Math.max : Math.min;
      bounds[key] = typeof current === "number" ? combine(current, limit) : limit;
    }
    const unsupported = findUnsupportedBranchKeyword(branch, true);
    if (unsupported) {
      warnSchemaOnce(
        `${MCP_LOOPBACK_LOG_PREFIX}: tool "${toolName}" has an allOf branch constraining "${unsupported}", which one flattened object schema cannot express; skipping the tool instead of publishing a weakened constraint`,
      );
      return undefined;
    }
    // SAFETY: fresh null-prototype map; mergeVariantsIntoProperties validates every entry.
    const branchProps = Object.create(null) as Record<string, boolean | Record<string, unknown>>;
    const requiredSets = mergeVariantsIntoProperties([branch], toolName, branchProps);
    combineConjunctiveProps(mergedProps, branchProps, toolName);
    const branchClosure = readClosedConjunct(branch, "an allOf branch", Object.keys(branchProps));
    if (branchClosure) {
      closedConjuncts.push(branchClosure);
    }
    for (const set of requiredSets) {
      for (const key of set) {
        required.add(key);
      }
    }
  }
  let propertyNames = raw.propertyNames;
  const hasPatterns =
    isRecord(raw.patternProperties) && Object.keys(raw.patternProperties).length > 0;
  for (const closed of closedConjuncts) {
    if (hasPatterns && closed !== rootClosure) {
      if (closed.value !== false) {
        warnSchemaOnce(
          `${MCP_LOOPBACK_LOG_PREFIX}: cannot merge patterned additional properties for "${toolName}", skipping the tool`,
        );
        return undefined;
      }
      const names = closed.keys.size ? { enum: [...closed.keys] } : false;
      propertyNames = propertyNames === undefined ? names : { allOf: [propertyNames, names] };
    }
    if (
      closed.value !== false ||
      (hasPatterns && closed === rootClosure) ||
      raw.anyOf ||
      raw.oneOf
    ) {
      continue;
    }
    for (const key of Object.keys(mergedProps)) {
      if (!closed.keys.has(key) && !required.has(key)) {
        delete mergedProps[key];
      }
    }
  }
  const additional = resolveAdditionalProperties(
    closedConjuncts,
    Object.keys(mergedProps),
    toolName,
  );
  if (!additional) {
    return undefined;
  }
  const { allOf: _allOf, anyOf: _anyOf, oneOf: _oneOf, ...rest } = raw;
  const flattened: Record<string, unknown> = {
    ...rest,
    ...bounds,
    ...(propertyNames !== undefined ? { propertyNames } : {}),
    type: "object",
    properties: mergedProps,
    // JSON Schema permits required keys without a corresponding properties entry.
    required: [...required],
  };
  if (additional.published !== undefined) {
    flattened.additionalProperties = additional.published;
  }
  return flattened;
}

function isPropertySchema(value: unknown): value is boolean | Record<string, unknown> {
  return typeof value === "boolean" || isRecord(value);
}

const emittedSchemaWarnings = new Set<string>();

function warnSchemaOnce(message: string) {
  if (emittedSchemaWarnings.has(message)) {
    return;
  }
  emittedSchemaWarnings.add(message);
  logWarn(message);
}

export function buildMcpToolSchema(tools: McpLoopbackTool[]): McpToolSchemaEntry[] {
  return tools.flatMap((tool) => {
    const name = readMcpLoopbackToolName(tool);
    if (!name) {
      return [];
    }
    let raw = readLoopbackToolParameters(tool);
    if (!raw) {
      return [];
    }
    if (hasTopLevelUnion(raw)) {
      const expanded = inlineLocalSchemaRefs(raw);
      const flattened = isRecord(expanded) ? flattenTopLevelUnionSchema(expanded, name) : undefined;
      if (!flattened) {
        // A branch-level constraint no root object schema can carry. Skip the
        // tool with the warning above instead of failing the whole catalog
        // build mid run preparation.
        return [];
      }
      const error = findJsonSchemaShapeError(flattened);
      if (error) {
        warnSchemaOnce(
          `${MCP_LOOPBACK_LOG_PREFIX}: invalid projected schema for "${name}": ${error}; skipping the tool`,
        );
        return [];
      }
      raw = flattened;
    }
    if (raw.type !== "object") {
      raw.type = "object";
    }
    if (!raw.properties) {
      raw.properties = {};
    }
    const entry: McpToolSchemaEntry = {
      name,
      description: typeof tool.description === "string" ? tool.description : undefined,
      inputSchema: raw,
    };
    if (name === "sessions_history") {
      entry._meta = {
        "anthropic/maxResultSizeChars": SESSIONS_HISTORY_MAX_BYTES,
      };
    }
    return entry;
  });
}
