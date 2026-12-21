import {
  normalizeJsonSchemaForTypeBox,
  normalizeTypeBoxValidationErrors,
  prepareJsonSchemaFormats,
  type JsonSchemaRefinement,
  type TypeBoxValidationError,
} from "@openclaw/normalization-core/json-schema";
import { createJsonSchemaValidator } from "@openclaw/normalization-core/json-schema-validator";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { parseStrictFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { err as resultError, ok, type Result } from "@openclaw/normalization-core/result";
import { readNonBlankString } from "@openclaw/normalization-core/string-coerce";
import { Format } from "typebox/format";
import {
  Check,
  Compile,
  HasUnevaluated,
  Pointer,
  type Validator as TypeBoxValidator,
} from "typebox/schema";
import { sanitizeTerminalText } from "../../packages/terminal-core/src/safe-text.js";
import { getRuntimeExecutionProfile } from "../../standalone-runtime-profile.mjs";
import { appendAllowedValuesHint, summarizeAllowedValues } from "../config/allowed-values.js";
import { LruCache } from "../infra/lru-cache.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { isDeeplyFrozenPlainData } from "../shared/immutable-data.js";
import {
  applyJsonSchemaDefaults,
  findJsonSchemaShapeError,
} from "../shared/json-schema-defaults.js";
import type { JsonSchemaObject } from "../shared/json-schema.types.js";
import { parseConfigPathArrayIndex } from "../shared/path-array-index.js";
import type { PluginOrigin } from "./plugin-origin.types.js";

type SchemaValidator = {
  Check(value: unknown): boolean;
  Errors(value: unknown): [boolean, TypeBoxValidationError[]];
};

type CachedValidator = {
  hasDefaults: boolean;
  validate: SchemaValidator;
  validationSchema: JsonSchemaValue;
  schema: JsonSchemaValue;
};

export type JsonSchemaValue = JsonSchemaObject | boolean;

const schemaCache = new LruCache<CachedValidator>(512);
const immutableSchemaValidators = new WeakMap<object, CachedValidator>();
const annotationOnlyFormats = new Set([
  "date-time",
  "date",
  "duration",
  "email",
  "hostname",
  "idn-email",
  "idn-hostname",
  "ipv4",
  "ipv6",
  "iri-reference",
  "iri",
  "json-pointer-uri-fragment",
  "json-pointer",
  "regex",
  "relative-json-pointer",
  "time",
  "uri-reference",
  "uri-template",
  "url",
  "uuid",
]);

function createPluginFormatPolicy(): ReadonlyMap<string, JsonSchemaRefinement> {
  const formats = new Map<string, JsonSchemaRefinement>();
  for (const [name, check] of Format.Entries()) {
    if (!annotationOnlyFormats.has(name)) {
      formats.set(name, {
        check: (value) => typeof value !== "string" || check(value),
        error: () => `must match format "${name}"`,
      });
    }
  }
  formats.set("uri", {
    check: (value) => typeof value !== "string" || URL.canParse(value),
    error: () => 'must match format "uri"',
  });
  return formats;
}

function schemaHasDefaults(schema: unknown): boolean {
  if (!schema || typeof schema !== "object") {
    return false;
  }
  if (Array.isArray(schema)) {
    return schema.some(schemaHasDefaults);
  }
  return Object.hasOwn(schema, "default") || Object.values(schema).some(schemaHasDefaults);
}

function applyValidatedSourceDefaults(
  value: unknown,
  source: unknown,
  defaulted: unknown,
): unknown {
  if (source === undefined) {
    return value === undefined ? defaulted : value;
  }
  const target = asOptionalObjectRecord(value);
  const original = asOptionalObjectRecord(source);
  const hydrated = asOptionalObjectRecord(defaulted);
  if (target && original && hydrated) {
    for (const [key, entry] of Object.entries(hydrated)) {
      if (
        !isBlockedObjectKey(key) &&
        (Object.hasOwn(target, key) || !Object.hasOwn(original, key))
      ) {
        target[key] = applyValidatedSourceDefaults(target[key], original[key], entry);
      }
    }
  }
  return value;
}

function createSchemaValidator(schema: JsonSchemaValue): SchemaValidator {
  const normalized = normalizeJsonSchemaForTypeBox(schema);
  if (getRuntimeExecutionProfile() !== "embedded-aot") {
    const validate: TypeBoxValidator = Compile(normalized);
    if (validate.IsAccelerated() || !HasUnevaluated({}, normalized)) {
      return validate;
    }
  }
  const validate = createJsonSchemaValidator(normalized);
  return {
    Check: validate.check,
    Errors: (value) => [false, validate.errors(value)],
  };
}

function relaxConditionalRequiredKeywords(
  schema: JsonSchemaValue,
  insideConditionalBranch = false,
): JsonSchemaValue {
  if (typeof schema === "boolean") {
    return schema;
  }
  return Object.fromEntries(
    Object.entries(schema)
      .filter(([key]) => !(insideConditionalBranch && key === "required"))
      .map(([key, value]) => {
        const inBranch = insideConditionalBranch || key === "then" || key === "else";
        const relaxValue = (entry: unknown): unknown => {
          if (Array.isArray(entry)) {
            return entry.map(relaxValue);
          }
          const object = asOptionalObjectRecord(entry);
          return object ? relaxConditionalRequiredKeywords(object, inBranch) : entry;
        };
        return [key, relaxValue(value)];
      }),
  );
}

function checkSchema(validate: SchemaValidator, value: unknown): TypeBoxValidationError[] | null {
  if (validate.Check(value)) {
    return null;
  }
  return normalizeTypeBoxValidationErrors(validate.Errors(value)[1]);
}

export type JsonSchemaValidationError = {
  path: string;
  valuePath?: readonly string[];
  message: string;
  text: string;
  additionalProperty?: string;
  additionalProperties?: string[];
  allowedValues?: string[];
  allowedValuesHiddenCount?: number;
};

/**
 * Coerce string-typed values to match the schema's declared scalar types
 * before validation. JSON Schema alone does not coerce "30" to 30 when the
 * schema declares `type: "integer"`, so any caller passing numeric arguments
 * as JSON strings (e.g. dispatch_action integer params) hit "expected number,
 * got string" errors even though the conversion is lossless.
 *
 * Rules: walk the schema; for each leaf where the schema declares `integer`,
 * `number`, or `boolean` and the value is the opposite JSON string type,
 * convert it. Strings that fail to parse, or values whose type already
 * matches, are passed through unchanged. Recurses into nested `object`
 * properties and `array` items declared by the schema. The value argument is
 * mutated in place via structuredClone by the caller, so this helper does
 * not need to clone again.
 */
export function coerceSchemaValueToSchema(value: unknown, schema: JsonSchemaValue): unknown {
  if (schema == null || typeof schema !== "object" || value === null || value === undefined) {
    return value;
  }
  const rawType = (schema as { type?: unknown }).type;
  const types = Array.isArray(rawType) ? rawType : rawType ? [rawType] : [];
  const isInteger = types.includes("integer");
  const isNumber = isInteger || types.includes("number");
  const isBoolean = types.includes("boolean");
  if (isNumber && typeof value === "string") {
    const parsed = parseStrictFiniteNumber(value);
    if (parsed !== undefined && (isInteger ? Number.isSafeInteger(parsed) : true)) {
      return parsed;
    }
  }
  if (isBoolean && (typeof value === "string" || typeof value === "number")) {
    if (value === "true" || value === true || value === 1) return true;
    if (value === "false" || value === false || value === 0) return false;
  }
  const objectSchema = schema as { properties?: Record<string, JsonSchemaValue>; items?: JsonSchemaValue };
  if (types.includes("object") && value && typeof value === "object" && !Array.isArray(value)) {
    const properties = objectSchema.properties;
    if (properties) {
      for (const key of Object.keys(properties)) {
        if (key in (value as Record<string, unknown>)) {
          (value as Record<string, unknown>)[key] = coerceSchemaValueToSchema(
            (value as Record<string, unknown>)[key],
            properties[key],
          );
        }
      }
    }
  }
  if (types.includes("array") && Array.isArray(value)) {
    const items = objectSchema.items;
    if (items) {
      for (let index = 0; index < value.length; index += 1) {
        value[index] = coerceSchemaValueToSchema(value[index], items);
      }
    }
  }
  return value;
}

export function parseJsonSchemaIssuePath(
  path: JsonSchemaValidationError["path"],
): Array<string | number> {
  if (!path || path === "<root>") {
    return [];
  }
  return path.split(".").map((segment) => parseConfigPathArrayIndex(segment) ?? segment);
}

function normalizeErrorPath(valuePath: readonly string[]): string {
  const path = valuePath.join(".").replace(/\//g, ".");
  return path || "<root>";
}

function appendPathSegment(path: string, segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed) {
    return path;
  }
  if (path === "<root>") {
    return trimmed;
  }
  return `${path}.${trimmed}`;
}

function resolveMissingProperties(error: TypeBoxValidationError): string[] {
  const properties =
    error.keyword === "required"
      ? error.params?.requiredProperties
      : error.keyword === "dependentRequired" || error.keyword === "dependencies"
        ? error.params?.dependencies
        : undefined;
  if (!Array.isArray(properties) || (error.keyword !== "required" && properties.length !== 1)) {
    return [];
  }
  return properties.filter((property): property is string => typeof property === "string");
}

function getAllowedValuesSummary(
  error: TypeBoxValidationError,
): ReturnType<typeof summarizeAllowedValues> {
  if (error.keyword === "enum") {
    const allowedValues = error.params?.allowedValues;
    return Array.isArray(allowedValues) ? summarizeAllowedValues(allowedValues) : null;
  }

  if (error.keyword === "const") {
    const params = error.params;
    if (!params || !Object.hasOwn(params, "allowedValue")) {
      return null;
    }
    return summarizeAllowedValues([params.allowedValue]);
  }

  return null;
}

function resolveAdditionalProperty(error: TypeBoxValidationError): string | undefined {
  if (error.keyword !== "additionalProperties") {
    return undefined;
  }
  const value = error.params?.additionalProperty;
  return Array.isArray(value)
    ? value.find((entry): entry is string => readNonBlankString(entry) !== undefined)
    : readNonBlankString(value);
}

function resolveAdditionalProperties(error: TypeBoxValidationError): string[] {
  if (error.keyword !== "additionalProperties") {
    return [];
  }
  const additionalProperties = error.params?.additionalProperties;
  if (Array.isArray(additionalProperties)) {
    return additionalProperties.filter((entry): entry is string => typeof entry === "string");
  }
  const additionalProperty = error.params?.additionalProperty;
  return typeof additionalProperty === "string" ? [additionalProperty] : [];
}

function formatAdditionalPropertiesMessage(additionalProperties: string[]): string | null {
  if (additionalProperties.length === 0) {
    return null;
  }
  const quoted = additionalProperties.map((entry) => `"${entry}"`).join(", ");
  return `must not have additional properties: ${quoted}`;
}

function formatValidationErrors(
  errors: TypeBoxValidationError[] | null | undefined,
): JsonSchemaValidationError[] {
  if (!errors || errors.length === 0) {
    return [{ path: "<root>", message: "invalid config", text: "<root>: invalid config" }];
  }
  const seenDependencyConditions = new Set<string>();
  return errors.flatMap((error) => {
    if (error.keyword === "dependentRequired" || error.keyword === "dependencies") {
      const condition = JSON.stringify([
        error.keyword,
        error.schemaPath,
        error.instancePath,
        error.params?.property,
        error.params?.dependencies,
      ]);
      if (seenDependencyConditions.has(condition)) {
        return [];
      }
      seenDependencyConditions.add(condition);
    }
    const missingProperties = resolveMissingProperties(error);
    const allowedValuesSummary = getAllowedValuesSummary(error);
    const additionalProperty = resolveAdditionalProperty(error);
    const additionalProperties = resolveAdditionalProperties(error);
    const baseValuePath = Pointer.Indices(error.instancePath ?? "");
    const basePath = normalizeErrorPath(baseValuePath);
    return (missingProperties.length ? missingProperties : [undefined]).map((missingProperty) => {
      const path =
        missingProperty === undefined ? basePath : appendPathSegment(basePath, missingProperty);
      const baseMessage =
        missingProperty === undefined
          ? (formatAdditionalPropertiesMessage(additionalProperties) ?? error.message ?? "invalid")
          : `must have required property '${missingProperty}'`;
      const message = allowedValuesSummary
        ? appendAllowedValuesHint(baseMessage, allowedValuesSummary)
        : baseMessage;
      const safePath = sanitizeTerminalText(path);
      const safeMessage = sanitizeTerminalText(message);
      const formattedError: JsonSchemaValidationError = {
        path,
        valuePath:
          missingProperty === undefined ? baseValuePath : [...baseValuePath, missingProperty],
        message,
        text: `${safePath}: ${safeMessage}`,
      };
      if (additionalProperties.length) {
        formattedError.additionalProperties = additionalProperties;
      }
      if (additionalProperty) {
        formattedError.additionalProperty = additionalProperty;
      }
      if (allowedValuesSummary) {
        formattedError.allowedValues = allowedValuesSummary.values;
        formattedError.allowedValuesHiddenCount = allowedValuesSummary.hiddenCount;
      }
      return formattedError;
    });
  });
}

type PluginSchemaValidationResult =
  | { ok: true; value: unknown }
  | { ok: false; errors: JsonSchemaValidationError[]; schemaError: boolean };

export function validatePluginSchemaValue(
  params: Parameters<typeof validateJsonSchemaValue>[0] & { origin: PluginOrigin },
): PluginSchemaValidationResult {
  const { origin, ...validationParams } = params;
  try {
    const result = validateJsonSchemaValue(validationParams);
    return result.ok ? result : { ...result, schemaError: false };
  } catch (error) {
    if (origin === "bundled") {
      throw error;
    }
    const text = sanitizeTerminalText(error instanceof Error ? error.message : String(error));
    return { ok: false, errors: [{ path: "<root>", message: text, text }], schemaError: true };
  }
}

export function validateJsonSchemaValue(params: {
  schema: JsonSchemaValue;
  cacheKey?: string;
  value: unknown;
  sourceValue?: unknown;
  applyDefaults?: boolean;
  cache?: boolean;
}): { ok: true; value: unknown } | { ok: false; errors: JsonSchemaValidationError[] } {
  const schemaObject =
    params.cache !== false && typeof params.schema === "object" ? params.schema : undefined;
  let cached = schemaObject ? immutableSchemaValidators.get(schemaObject) : undefined;
  if (!cached) {
    let cacheKey: string;
    try {
      cacheKey = JSON.stringify(params.schema);
    } catch (error) {
      const schemaError = findJsonSchemaShapeError(params.schema);
      throw schemaError ? new Error(sanitizeTerminalText(`invalid schema: ${schemaError}`)) : error;
    }
    cached = params.cache === false ? undefined : schemaCache.get(cacheKey);
    if (!cached || cached.schema !== params.schema) {
      const schemaError = findJsonSchemaShapeError(params.schema);
      if (schemaError) {
        throw new Error(sanitizeTerminalText(`invalid schema: ${schemaError}`));
      }
    }
    if (!cached) {
      const validationSchema = prepareJsonSchemaFormats(params.schema, createPluginFormatPolicy());
      cached = {
        hasDefaults: schemaHasDefaults(params.schema),
        validate: createSchemaValidator(validationSchema),
        validationSchema,
        schema: params.schema,
      };
      if (params.cache !== false) {
        schemaCache.set(cacheKey, cached);
      }
    } else if (cached.schema !== params.schema) {
      cached.schema = params.schema;
    }
    if (schemaObject && isDeeplyFrozenPlainData(schemaObject)) {
      immutableSchemaValidators.set(schemaObject, { ...cached, schema: schemaObject });
    }
  }

  const originalValue = params.sourceValue === undefined ? params.value : params.sourceValue;
  const coercedValue = coerceSchemaValueToSchema(structuredClone(originalValue), params.schema);
  const value =
    params.applyDefaults && cached.hasDefaults
      ? applyJsonSchemaDefaults(cached.validationSchema, coercedValue)
      : coercedValue;
  const errors = checkSchema(cached.validate, value);
  if (
    errors &&
    !(
      params.applyDefaults &&
      value !== originalValue &&
      Check(
        normalizeJsonSchemaForTypeBox(relaxConditionalRequiredKeywords(cached.validationSchema)),
        value,
      ) &&
      cached.validate.Check(originalValue)
    )
  ) {
    return { ok: false, errors: formatValidationErrors(errors) };
  }
  if (originalValue === params.value) {
    return { ok: true, value };
  }
  return {
    ok: true,
    value:
      value === originalValue
        ? params.value
        : applyValidatedSourceDefaults(structuredClone(params.value), originalValue, value),
  };
}

export function validatePluginConfig(params: {
  origin: PluginOrigin;
  schema?: Record<string, unknown>;
  cacheKey?: string;
  value?: unknown;
  sourceValue?: unknown;
}): Result<Record<string, unknown> | undefined, string[]> {
  const { schema, value } = params;
  if (!schema) {
    return ok(value as Record<string, unknown> | undefined);
  }
  if (params.sourceValue === undefined && isEmptyPluginConfigJsonSchema(schema)) {
    if (
      value === undefined ||
      (value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === 0)
    ) {
      return ok({});
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return resultError(["<root>: must be object"]);
    }
    return resultError(["<root>: config must be empty"]);
  }
  const result = validatePluginSchemaValue({
    origin: params.origin,
    schema,
    cacheKey: params.cacheKey,
    value: value ?? {},
    sourceValue: params.sourceValue,
    applyDefaults: true,
  });
  return result.ok
    ? ok(result.value as Record<string, unknown> | undefined)
    : resultError(result.errors.map((error) => error.text));
}

const EMPTY_PLUGIN_CONFIG_SHORTCUT_KEYWORDS = new Set([
  "type",
  "additionalProperties",
  "properties",
  "title",
  "description",
  "$schema",
  "$id",
  "$comment",
  "deprecated",
  "readOnly",
  "writeOnly",
]);

function isEmptyPluginConfigJsonSchema(schema: Record<string, unknown>): boolean {
  if (schema.type !== "object" || schema.additionalProperties !== false) {
    return false;
  }
  const properties = schema.properties;
  if (
    !properties ||
    typeof properties !== "object" ||
    Array.isArray(properties) ||
    Object.keys(properties).length > 0
  ) {
    return false;
  }
  return Object.keys(schema).every((keyword) => EMPTY_PLUGIN_CONFIG_SHORTCUT_KEYWORDS.has(keyword));
}
