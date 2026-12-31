import { asNonArrayRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { indexFirstByKey } from "../../../src/shared/dedupe-by-key.ts";
import { foldSearchCase } from "../../../src/shared/search-case.js";
import type { ConfigUiHints } from "../api/types.ts";
import { i18n } from "../i18n/lib/translate.ts";
import {
  hintForPath,
  localizedHintForPath,
  humanize,
  schemaType,
  type JsonSchema,
} from "../lib/config-form-utils.ts";
import { arrayItemSchema, arrayItemSchemaIndexes } from "./config-form.array-items.ts";
import { sentenceCaseConfigLabel } from "./config-form.labels.ts";

export type ConfigSearchCriteria = ReturnType<typeof parseConfigSearchQuery>;

type ConfigSearchTextMatcher = ((value: string, query: string) => boolean) & {
  matchNormalized?: (normalizedCandidate: string) => boolean;
};

type CachedNodeSearchMeta = {
  localeKey: string;
  normalizedTags: ReadonlySet<string>;
  rawCandidates: readonly string[];
  foldedCandidates: readonly string[];
};

let localeGeneration = 0;
i18n.subscribe(() => {
  localeGeneration += 1;
});

function activeLocaleKey(): string {
  return `${i18n.getLocale()}\0${localeGeneration}`;
}

function normalizeSearchFold(value: string): string {
  return foldSearchCase(normalizeLowercaseStringOrEmpty(value)).normalize("NFC");
}

function normalizeSearchTag(tag: string): string {
  return normalizeLowercaseStringOrEmpty(tag).normalize("NFC");
}

const nodeSearchMetaCache = new WeakMap<
  JsonSchema,
  WeakMap<ConfigUiHints, Map<string, CachedNodeSearchMeta>>
>();

type PreparedCriteria = {
  foldedText?: string;
  normalizedTags: readonly string[];
};

const preparedCriteriaCache = new WeakMap<ConfigSearchCriteria, PreparedCriteria>();

function prepareCriteria(criteria: ConfigSearchCriteria): PreparedCriteria {
  let prepared = preparedCriteriaCache.get(criteria);
  if (!prepared) {
    prepared = {
      normalizedTags: criteria.tags.map(normalizeSearchTag),
    };
    preparedCriteriaCache.set(criteria, prepared);
  }
  return prepared;
}

function preparedFoldedText(criteria: ConfigSearchCriteria, prepared: PreparedCriteria): string {
  if (prepared.foldedText === undefined) {
    prepared.foldedText = criteria.text ? normalizeSearchFold(criteria.text) : "";
  }
  return prepared.foldedText;
}

export function hasConfigSearchCriteria(criteria: ConfigSearchCriteria | undefined): boolean {
  return Boolean(criteria && (criteria.text.length > 0 || criteria.tags.length > 0));
}

export function parseConfigSearchQuery(query: string) {
  const tags = new Set<string>();
  const stripped = query.replace(/(?:^|\s)tag:([^\s]+)/gi, (_, token: string) => {
    const normalized = normalizeLowercaseStringOrEmpty(token);
    if (normalized) {
      tags.add(normalized);
    }
    return "";
  });
  return {
    text: normalizeLowercaseStringOrEmpty(stripped),
    tags: [...tags],
  };
}

function normalizeTags(raw: unknown): string[] {
  return [
    ...indexFirstByKey(normalizeTrimmedStringList(raw), normalizeLowercaseStringOrEmpty).values(),
  ];
}

export function resolveConfigFieldMeta(
  path: Array<string | number>,
  schema: JsonSchema,
  hints: ConfigUiHints,
) {
  const hint = localizedHintForPath(path, hints);
  const fallbackSegment = path.findLast((segment) => typeof segment === "string") ?? path.at(-1);
  const sourceLabel = hint?.label ?? schema.title ?? humanize(String(fallbackSegment));
  const translated = hint?.label !== undefined && hint.label !== hintForPath(path, hints)?.label;
  const label = translated ? sourceLabel : sentenceCaseConfigLabel(sourceLabel);
  const help = hint?.help ?? schema.description;
  const schemaTags = normalizeTags(schema["x-tags"] ?? schema.tags);
  const hintTags = normalizeTags(hint?.tags);
  return {
    label,
    help,
    tags: hintTags.length > 0 ? hintTags : schemaTags,
  };
}

function searchPathKey(path: Array<string | number>): string {
  let key = "";
  for (let i = 0; i < path.length; i += 1) {
    const segment = path[i];
    if (i > 0) {
      key += "\0";
    }
    key += typeof segment === "number" ? `#${segment}` : `s:${segment}`;
  }
  return key;
}

function resolveCachedNodeSearchMeta(
  path: Array<string | number>,
  schema: JsonSchema,
  hints: ConfigUiHints,
): CachedNodeSearchMeta {
  const localeKey = activeLocaleKey();
  const key = searchPathKey(path);
  let byHints = nodeSearchMetaCache.get(schema);
  let byPath = byHints?.get(hints);
  const cached = byPath?.get(key);
  if (cached && cached.localeKey === localeKey) {
    return cached;
  }
  const { label, help, tags } = resolveConfigFieldMeta(path, schema, hints);
  const pathLabel = path
    .filter((segment): segment is string => typeof segment === "string")
    .join(".");
  const enumText = schema.enum?.map((value) => String(value)).join(" ") ?? "";
  const rawCandidates: string[] = [];
  for (const candidate of [label, help, schema.title, schema.description, pathLabel, enumText]) {
    if (candidate !== undefined && candidate.length > 0) {
      rawCandidates.push(candidate);
    }
  }
  const entry: CachedNodeSearchMeta = {
    localeKey,
    normalizedTags: new Set(tags.map(normalizeSearchTag)),
    rawCandidates,
    foldedCandidates: rawCandidates.map(normalizeSearchFold),
  };
  if (!byHints) {
    byHints = new WeakMap();
    nodeSearchMetaCache.set(schema, byHints);
  }
  if (!byPath) {
    byPath = new Map();
    byHints.set(hints, byPath);
  }
  byPath.set(key, entry);
  return entry;
}

function defaultTextMatcher(value: string, query: string): boolean {
  return normalizeSearchFold(value).includes(normalizeSearchFold(query));
}

export function matchesNodeSelf(params: {
  schema: JsonSchema;
  path: Array<string | number>;
  hints: ConfigUiHints;
  criteria: ConfigSearchCriteria;
  textMatcher?: ConfigSearchTextMatcher;
}): boolean {
  const { schema, path, hints, criteria, textMatcher } = params;
  if (!hasConfigSearchCriteria(criteria)) {
    return true;
  }
  const meta = resolveCachedNodeSearchMeta(path, schema, hints);
  const prepared = prepareCriteria(criteria);
  for (const tag of prepared.normalizedTags) {
    if (!meta.normalizedTags.has(tag)) {
      return false;
    }
  }
  if (!criteria.text) {
    return true;
  }
  if (!textMatcher || textMatcher === defaultTextMatcher) {
    const queryText = preparedFoldedText(criteria, prepared);
    for (const candidate of meta.foldedCandidates) {
      if (candidate.includes(queryText)) {
        return true;
      }
    }
    return false;
  }
  if (textMatcher.matchNormalized) {
    for (const candidate of meta.foldedCandidates) {
      if (textMatcher.matchNormalized(candidate)) {
        return true;
      }
    }
    return false;
  }
  for (const candidate of meta.rawCandidates) {
    if (textMatcher(candidate, criteria.text)) {
      return true;
    }
  }
  return false;
}

type NodeMatchMemoEntry = {
  localeKey: string;
  value: unknown;
  result: boolean;
};

const nodeMatchCache = new WeakMap<
  ConfigSearchCriteria,
  WeakMap<
    ConfigSearchTextMatcher,
    WeakMap<ConfigUiHints, WeakMap<JsonSchema, Map<string, NodeMatchMemoEntry>>>
  >
>();

function readNodeMatchMemo(
  criteria: ConfigSearchCriteria,
  matcher: ConfigSearchTextMatcher,
  hints: ConfigUiHints,
  schema: JsonSchema,
  key: string,
  localeKey: string,
  value: unknown,
): boolean | undefined {
  const entry = nodeMatchCache.get(criteria)?.get(matcher)?.get(hints)?.get(schema)?.get(key);
  if (entry && entry.localeKey === localeKey && Object.is(entry.value, value)) {
    return entry.result;
  }
  return undefined;
}

function writeNodeMatchMemo(
  criteria: ConfigSearchCriteria,
  matcher: ConfigSearchTextMatcher,
  hints: ConfigUiHints,
  schema: JsonSchema,
  key: string,
  localeKey: string,
  value: unknown,
  result: boolean,
): void {
  let byMatcher = nodeMatchCache.get(criteria);
  if (!byMatcher) {
    byMatcher = new WeakMap();
    nodeMatchCache.set(criteria, byMatcher);
  }
  let byHints = byMatcher.get(matcher);
  if (!byHints) {
    byHints = new WeakMap();
    byMatcher.set(matcher, byHints);
  }
  let bySchema = byHints.get(hints);
  if (!bySchema) {
    bySchema = new WeakMap();
    byHints.set(hints, bySchema);
  }
  let byPath = bySchema.get(schema);
  if (!byPath) {
    byPath = new Map();
    bySchema.set(schema, byPath);
  }
  byPath.set(key, { localeKey, value, result });
}

export function matchesNodeSearch(params: {
  schema: JsonSchema;
  value: unknown;
  path: Array<string | number>;
  hints: ConfigUiHints;
  criteria: ConfigSearchCriteria;
  textMatcher?: ConfigSearchTextMatcher;
}): boolean {
  const { schema, value, path, hints, criteria, textMatcher } = params;
  const matcher: ConfigSearchTextMatcher = textMatcher ?? defaultTextMatcher;
  const useMemo = matcher === defaultTextMatcher || typeof matcher.matchNormalized === "function";
  const localeKey = useMemo ? activeLocaleKey() : "";
  const memoPathKey = useMemo ? searchPathKey(path) : "";
  if (useMemo) {
    const cached = readNodeMatchMemo(
      criteria,
      matcher,
      hints,
      schema,
      memoPathKey,
      localeKey,
      value,
    );
    if (cached !== undefined) {
      return cached;
    }
  }
  const compute = (): boolean => {
    if (matchesNodeSelf({ schema, path, hints, criteria, textMatcher })) {
      return true;
    }
    const matchesChild = (childSchema: JsonSchema, childValue: unknown, segment: string | number) =>
      matchesNodeSearch({
        ...params,
        schema: childSchema,
        value: childValue,
        path: [...path, segment],
      });

    const type = schemaType(schema);
    if (type === "object") {
      const fallback = value ?? schema.default;
      const obj = asNonArrayRecord(fallback);
      const properties = schema.properties ?? {};
      if (Object.entries(properties).some(([key, node]) => matchesChild(node, obj[key], key))) {
        return true;
      }
      const additional = schema.additionalProperties;
      if (additional && typeof additional === "object") {
        const reserved = new Set(Object.keys(properties));
        const dynamicEntries = Object.entries(obj).filter(([entryKey]) => !reserved.has(entryKey));
        if (dynamicEntries.length === 0) {
          return matchesChild(additional, undefined, "*");
        }
        return dynamicEntries.some(([key, entryValue]) =>
          matchesChild(additional, entryValue, key),
        );
      }
      return false;
    }

    if (type !== "array") {
      return false;
    }
    const values = Array.isArray(value)
      ? value
      : Array.isArray(schema.default)
        ? schema.default
        : [];
    const searchLength = Math.max(values.length, arrayItemSchemaIndexes(schema).length);
    for (let index = 0; index < searchLength; index += 1) {
      const itemSchema = arrayItemSchema(schema, index);
      if (itemSchema && matchesChild(itemSchema, values[index], index)) {
        return true;
      }
    }
    return false;
  };
  const result = compute();
  if (useMemo) {
    writeNodeMatchMemo(criteria, matcher, hints, schema, memoPathKey, localeKey, value, result);
  }
  return result;
}

export function resolveConfigMapSearch(params: {
  schema: JsonSchema;
  value: Record<string, unknown>;
  path: Array<string | number>;
  hints: ConfigUiHints;
  reservedKeys: ReadonlySet<string>;
  searchCriteria?: ConfigSearchCriteria;
}) {
  const entries = Object.entries(params.value).filter(([key]) => !params.reservedKeys.has(key));
  const criteria = params.searchCriteria;
  const searching = hasConfigSearchCriteria(criteria);
  const visibleEntries =
    criteria && searching
      ? entries.filter(([key, value]) =>
          matchesNodeSearch({
            schema: params.schema,
            value,
            path: [...params.path, key],
            hints: params.hints,
            criteria,
          }),
        )
      : entries;
  return { visibleEntries, visible: !searching || visibleEntries.length > 0 };
}

export function matchesConfigSectionSearch(params: {
  key: string;
  schema: JsonSchema;
  value: unknown;
  hints: ConfigUiHints;
  criteria: ConfigSearchCriteria;
  label?: string;
  description?: string;
  textMatcher?: ConfigSearchTextMatcher;
}): boolean {
  const { criteria } = params;
  const metadataMatches =
    criteria.tags.length === 0 &&
    criteria.text.length > 0 &&
    [params.key, params.label, params.description].some((candidate) =>
      candidate !== undefined
        ? (params.textMatcher ?? defaultTextMatcher)(candidate, criteria.text)
        : false,
    );
  return (
    metadataMatches ||
    matchesNodeSearch({
      schema: params.schema,
      value: params.value,
      path: [params.key],
      hints: params.hints,
      criteria,
      textMatcher: params.textMatcher,
    })
  );
}
