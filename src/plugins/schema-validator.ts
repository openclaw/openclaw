import {
  normalizeJsonSchemaForTypeBox,
  normalizeTypeBoxValidationErrors,
  prepareJsonSchemaFormats,
  type JsonSchemaRefinement,
  type TypeBoxValidationError,
} from "@openclaw/normalization-core/json-schema";
import { createJsonSchemaValidator } from "@openclaw/normalization-core/json-schema-validator";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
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
  allowedValues?: string[];
  allowedValuesHiddenCount?: number;
};

export type DetailedJsonSchemaValidationError = {
  error: JsonSchemaValidationError;
  rawError?: TypeBoxValidationError;
};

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

function formatAdditionalPropertiesMessage(error: TypeBoxValidationError): string | null {
  const additionalProperties = resolveAdditionalProperties(error);
  if (additionalProperties.length === 0) {
    return null;
  }
  const quoted = additionalProperties.map((entry) => `"${entry}"`).join(", ");
  return `must not have additional properties: ${quoted}`;
}

function formatValidationErrorEntries(
  errors: TypeBoxValidationError[] | null | undefined,
): DetailedJsonSchemaValidationError[] {
  if (!errors || errors.length === 0) {
    return [
      {
        error: { path: "<root>", message: "invalid config", text: "<root>: invalid config" },
      },
    ];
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
    const baseValuePath = Pointer.Indices(error.instancePath ?? "");
    const basePath = normalizeErrorPath(baseValuePath);
    return (missingProperties.length ? missingProperties : [undefined]).map((missingProperty) => {
      const path =
        missingProperty === undefined ? basePath : appendPathSegment(basePath, missingProperty);
      const baseMessage =
        missingProperty === undefined
          ? (formatAdditionalPropertiesMessage(error) ?? error.message ?? "invalid")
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
      if (additionalProperty) {
        formattedError.additionalProperty = additionalProperty;
      }
      if (allowedValuesSummary) {
        formattedError.allowedValues = allowedValuesSummary.values;
        formattedError.allowedValuesHiddenCount = allowedValuesSummary.hiddenCount;
      }
      return { error: formattedError, rawError: error };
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

export type JsonSchemaValidationInput = {
  schema: JsonSchemaValue;
  cacheKey?: string;
  value: unknown;
  sourceValue?: unknown;
  applyDefaults?: boolean;
  cache?: boolean;
};

export function validateJsonSchemaValueDetailed(params: JsonSchemaValidationInput):
  | { ok: true; value: unknown }
  | {
      ok: false;
      errors: JsonSchemaValidationError[];
      rawErrors: readonly TypeBoxValidationError[];
      errorEntries: readonly DetailedJsonSchemaValidationError[];
    } {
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
  const value =
    params.applyDefaults && cached.hasDefaults
      ? applyJsonSchemaDefaults(cached.validationSchema, structuredClone(originalValue))
      : originalValue;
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
    const errorEntries = formatValidationErrorEntries(errors);
    return {
      ok: false,
      errors: errorEntries.map((entry) => entry.error),
      rawErrors: errors,
      errorEntries,
    };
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

export function validateJsonSchemaValue(
  params: JsonSchemaValidationInput,
): { ok: true; value: unknown } | { ok: false; errors: JsonSchemaValidationError[] } {
  const result = validateJsonSchemaValueDetailed(params);
  return result.ok ? result : { ok: false, errors: result.errors };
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
