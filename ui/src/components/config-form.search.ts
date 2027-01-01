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
  localeGen: number;
  locale: string;
  pathKey: string;
  normalizedTags: ReadonlySet<string>;
  rawCandidates: readonly string[];
  foldedCandidates: readonly string[];
};

let localeGeneration = 0;
i18n.subscribe(() => {
  localeGeneration += 1;
});

function normalizeSearchFold(value: string): string {
  return foldSearchCase(normalizeLowercaseStringOrEmpty(value)).normalize("NFC");
}

function normalizeSearchTag(tag: string): string {
  return normalizeLowercaseStringOrEmpty(tag).normalize("NFC");
}

type SchemaMetaSlot = CachedNodeSearchMeta | Map<string, CachedNodeSearchMeta>;

const nodeSearchMetaCache = new WeakMap<ConfigUiHints, WeakMap<JsonSchema, SchemaMetaSlot>>();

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
  const len = path.length;
  if (len === 0) {
    return "";
  }
  if (len === 1) {
    const first = path[0];
    return typeof first === "number" ? `#${first}` : `s:${first}`;
  }
  if (len === 2) {
    const first = path[0];
    const second = path[1];
    const a = typeof first === "number" ? `#${first}` : `s:${first}`;
    const b = typeof second === "number" ? `#${second}` : `s:${second}`;
    return `${a}\0${b}`;
  }
  let key = "";
  for (let i = 0; i < len; i += 1) {
    const segment = path[i];
    if (i > 0) {
      key += "\0";
    }
    key += typeof segment === "number" ? `#${segment}` : `s:${segment}`;
  }
  return key;
}

function childSearchPathKey(parentKey: string, segment: string | number): string {
  const part = typeof segment === "number" ? `#${segment}` : `s:${segment}`;
  return parentKey ? `${parentKey}\0${part}` : part;
}

function getHintsMetaMap(hints: ConfigUiHints): WeakMap<JsonSchema, SchemaMetaSlot> {
  let bySchema = nodeSearchMetaCache.get(hints);
  if (!bySchema) {
    bySchema = new WeakMap();
    nodeSearchMetaCache.set(hints, bySchema);
  }
  return bySchema;
}

function resolveCachedNodeSearchMeta(
  path: Array<string | number>,
  pathKey: string,
  schema: JsonSchema,
  hints: ConfigUiHints,
  bySchema: WeakMap<JsonSchema, SchemaMetaSlot>,
  localeGen: number,
  locale: string,
): CachedNodeSearchMeta {
  const slot = bySchema.get(schema);
  if (slot) {
    if (slot instanceof Map) {
      const cached = slot.get(pathKey);
      if (cached && cached.localeGen === localeGen && cached.locale === locale) {
        return cached;
      }
    } else if (slot.pathKey === pathKey && slot.localeGen === localeGen && slot.locale === locale) {
      return slot;
    }
  }
  const { label, help, tags } = resolveConfigFieldMeta(path, schema, hints);
  const pathLabel = path
    .filter((segment): segment is string => typeof segment === "string")
    .join(".");
  const enumText = schema.enum?.map((value) => String(value)).join(" ") ?? "";
  const rawCandidates: string[] = [];
  const foldedCandidates: string[] = [];
  const seenFolded = new Set<string>();
  for (const candidate of [label, help, schema.title, schema.description, pathLabel, enumText]) {
    if (candidate !== undefined && candidate.length > 0) {
      rawCandidates.push(candidate);
      const folded = normalizeSearchFold(candidate);
      if (!seenFolded.has(folded)) {
        seenFolded.add(folded);
        foldedCandidates.push(folded);
      }
    }
  }
  const entry: CachedNodeSearchMeta = {
    localeGen,
    locale,
    pathKey,
    normalizedTags: new Set(tags.map(normalizeSearchTag)),
    rawCandidates,
    foldedCandidates,
  };
  if (!slot) {
    bySchema.set(schema, entry);
  } else if (slot instanceof Map) {
    slot.set(pathKey, entry);
  } else if (slot.pathKey === pathKey) {
    bySchema.set(schema, entry);
  } else {
    const map = new Map<string, CachedNodeSearchMeta>([
      [slot.pathKey, slot],
      [pathKey, entry],
    ]);
    bySchema.set(schema, map);
  }
  return entry;
}

function defaultTextMatcher(value: string, query: string): boolean {
  return normalizeSearchFold(value).includes(normalizeSearchFold(query));
}

function matchesNodeSelfFast(
  schema: JsonSchema,
  path: Array<string | number>,
  pathKey: string,
  hints: ConfigUiHints,
  bySchema: WeakMap<JsonSchema, SchemaMetaSlot>,
  localeGen: number,
  locale: string,
  criteria: ConfigSearchCriteria,
  prepared: PreparedCriteria,
  textMatcher: ConfigSearchTextMatcher | undefined,
): boolean {
  const meta = resolveCachedNodeSearchMeta(
    path,
    pathKey,
    schema,
    hints,
    bySchema,
    localeGen,
    locale,
  );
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
  const matchNormalized = textMatcher.matchNormalized;
  if (matchNormalized) {
    for (const candidate of meta.foldedCandidates) {
      if (matchNormalized(candidate)) {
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
  return matchesNodeSelfFast(
    schema,
    path,
    searchPathKey(path),
    hints,
    getHintsMetaMap(hints),
    localeGeneration,
    i18n.getLocale(),
    criteria,
    prepareCriteria(criteria),
    textMatcher,
  );
}

type NodeMatchMemoEntry = {
  localeGen: number;
  locale: string;
  schema: JsonSchema;
  value: unknown;
  result: boolean;
};

const nodeMatchCache = new WeakMap<
  ConfigSearchCriteria,
  WeakMap<ConfigSearchTextMatcher, WeakMap<ConfigUiHints, Map<string, NodeMatchMemoEntry>>>
>();

function getNodeMatchMemoMap(
  criteria: ConfigSearchCriteria,
  matcher: ConfigSearchTextMatcher,
  hints: ConfigUiHints,
): Map<string, NodeMatchMemoEntry> {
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
  let byPath = byHints.get(hints);
  if (!byPath) {
    byPath = new Map();
    byHints.set(hints, byPath);
  }
  return byPath;
}

function matchesNodeSearchInner(
  schema: JsonSchema,
  value: unknown,
  path: Array<string | number>,
  pathKey: string,
  hints: ConfigUiHints,
  bySchema: WeakMap<JsonSchema, SchemaMetaSlot>,
  localeGen: number,
  locale: string,
  criteria: ConfigSearchCriteria,
  prepared: PreparedCriteria,
  textMatcher: ConfigSearchTextMatcher | undefined,
  memoMap: Map<string, NodeMatchMemoEntry> | undefined,
): boolean {
  if (memoMap) {
    const entry = memoMap.get(pathKey);
    if (
      entry &&
      entry.localeGen === localeGen &&
      entry.locale === locale &&
      entry.schema === schema &&
      Object.is(entry.value, value)
    ) {
      return entry.result;
    }
  }
  let result = false;
  if (
    matchesNodeSelfFast(
      schema,
      path,
      pathKey,
      hints,
      bySchema,
      localeGen,
      locale,
      criteria,
      prepared,
      textMatcher,
    )
  ) {
    result = true;
  } else {
    const matchesChild = (
      childSchema: JsonSchema,
      childValue: unknown,
      segment: string | number,
    ): boolean => {
      path.push(segment);
      const matched = matchesNodeSearchInner(
        childSchema,
        childValue,
        path,
        childSearchPathKey(pathKey, segment),
        hints,
        bySchema,
        localeGen,
        locale,
        criteria,
        prepared,
        textMatcher,
        memoMap,
      );
      path.pop();
      return matched;
    };

    const type = schemaType(schema);
    if (type === "object") {
      const fallback = value ?? schema.default;
      const obj = asNonArrayRecord(fallback);
      const properties = schema.properties;
      if (properties) {
        for (const key in properties) {
          if (!Object.hasOwn(properties, key)) {
            continue;
          }
          const childSchema = properties[key];
          if (childSchema && matchesChild(childSchema, obj[key], key)) {
            result = true;
            break;
          }
        }
      }
      if (!result) {
        const additional = schema.additionalProperties;
        if (additional && typeof additional === "object") {
          let hasDynamic = false;
          for (const key in obj) {
            if (!Object.hasOwn(obj, key) || (properties && Object.hasOwn(properties, key))) {
              continue;
            }
            hasDynamic = true;
            if (matchesChild(additional, obj[key], key)) {
              result = true;
              break;
            }
          }
          if (!result && !hasDynamic) {
            result = matchesChild(additional, undefined, "*");
          }
        }
      }
    } else if (type === "array") {
      const values = Array.isArray(value)
        ? value
        : Array.isArray(schema.default)
          ? schema.default
          : [];
      const searchLength = Math.max(values.length, arrayItemSchemaIndexes(schema).length);
      for (let index = 0; index < searchLength; index += 1) {
        const itemSchema = arrayItemSchema(schema, index);
        if (itemSchema && matchesChild(itemSchema, values[index], index)) {
          result = true;
          break;
        }
      }
    }
  }
  if (memoMap) {
    memoMap.set(pathKey, { localeGen, locale, schema, value, result });
  }
  return result;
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
  if (!hasConfigSearchCriteria(criteria)) {
    return true;
  }
  const matcher: ConfigSearchTextMatcher = textMatcher ?? defaultTextMatcher;
  const useMemo = matcher === defaultTextMatcher || typeof matcher.matchNormalized === "function";
  const memoMap = useMemo ? getNodeMatchMemoMap(criteria, matcher, hints) : undefined;
  return matchesNodeSearchInner(
    schema,
    value,
    [...path],
    searchPathKey(path),
    hints,
    getHintsMetaMap(hints),
    localeGeneration,
    i18n.getLocale(),
    criteria,
    prepareCriteria(criteria),
    textMatcher,
    memoMap,
  );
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
      candidate ? (params.textMatcher ?? defaultTextMatcher)(candidate, criteria.text) : false,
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
