import { hash } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TranslationMap, TranslationMemoryEntry } from "./control-ui-i18n-sync-plan.ts";

/** One file per assets directory: one row per source key and text hash, one column per locale. */
export const CONTROL_UI_TRANSLATION_MEMORY_FILE = "translations.tm.jsonl";

export type TranslationMemoryRow = { key: string; hash: string; t: Record<string, string> };

export function hashControlUiTranslationText(text: string): string {
  return hash("sha256", text.trim().split(/\s+/).join(" "), "hex");
}

export function mergeControlUiTranslationMaps(
  ...maps: ReadonlyArray<TranslationMap>
): TranslationMap {
  const merged: TranslationMap = {};
  const mergeInto = (target: TranslationMap, source: TranslationMap): void => {
    for (const [key, value] of Object.entries(source)) {
      if (typeof value === "string") {
        target[key] = value;
        continue;
      }
      const existing = target[key];
      const nested = typeof existing === "object" ? existing : {};
      target[key] = nested;
      mergeInto(nested, value);
    }
  };
  for (const map of maps) {
    mergeInto(merged, map);
  }
  return merged;
}

export function translationMemoryKey(key: string, textHash: string): string {
  return `${key}\u0000${textHash}`;
}

export function controlUiTranslationMemoryPath(assetsDir: string): string {
  return path.join(assetsDir, CONTROL_UI_TRANSLATION_MEMORY_FILE);
}

// Transitional: per-locale files written before the shared file. Remove this
// reader once every assets directory has been converted.
function legacyTranslationMemoryPath(assetsDir: string, locale: string): string {
  return path.join(assetsDir, `${locale}.tm.jsonl`);
}

// Locale projections re-read the shared file; reparse only when its text changes.
const rowCache = new Map<string, { text: string; rows: TranslationMemoryRow[] }>();

export function parseControlUiTranslationMemoryRows(text: string): TranslationMemoryRow[] {
  const rows: TranslationMemoryRow[] = [];
  for (const line of text.split("\n")) {
    if (line.trim()) {
      rows.push(JSON.parse(line) as TranslationMemoryRow);
    }
  }
  return rows;
}

function readRows(filePath: string): TranslationMemoryRow[] | null {
  if (!existsSync(filePath)) {
    return null;
  }
  const text = readFileSync(filePath, "utf8");
  const cached = rowCache.get(filePath);
  if (cached?.text === text) {
    return cached.rows;
  }
  const rows = parseControlUiTranslationMemoryRows(text);
  rowCache.set(filePath, { text, rows });
  return rows;
}

function localeEntries(
  rows: readonly TranslationMemoryRow[],
  locale: string,
): Map<string, TranslationMemoryEntry> {
  const entries = new Map<string, TranslationMemoryEntry>();
  for (const row of rows) {
    const translated = row.t[locale];
    if (translated?.trim()) {
      entries.set(translationMemoryKey(row.key, row.hash), {
        segment_id: row.key,
        text_hash: row.hash,
        translated,
      });
    }
  }
  return entries;
}

function readLegacyEntries(filePath: string): Map<string, TranslationMemoryEntry> {
  const entries = new Map<string, TranslationMemoryEntry>();
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const legacy = JSON.parse(line) as {
      segment_id: string;
      segment_ids?: string[];
      text_hash: string;
      translated: string;
    };
    if (!legacy.translated.trim()) {
      continue;
    }
    for (const key of [legacy.segment_id, ...(legacy.segment_ids ?? [])]) {
      entries.set(translationMemoryKey(key, legacy.text_hash), {
        segment_id: key,
        text_hash: legacy.text_hash,
        translated: legacy.translated,
      });
    }
  }
  return entries;
}

/** Files that hold this locale's memory, for build input tracking. */
export function controlUiTranslationMemoryFiles(assetsDir: string, locale: string): string[] {
  return [
    controlUiTranslationMemoryPath(assetsDir),
    legacyTranslationMemoryPath(assetsDir, locale),
  ].filter((file) => existsSync(file));
}

/**
 * Returns undefined when the locale has no memory yet: a source-only locale
 * bootstraps through English until its refresh worker records translations.
 * An existing empty file returns an empty map.
 */
export function loadControlUiTranslationMemory(
  assetsDir: string,
  locale: string,
): Map<string, TranslationMemoryEntry> | undefined {
  const rows = readRows(controlUiTranslationMemoryPath(assetsDir));
  if (rows?.length === 0) {
    // An existing empty file is an empty memory, which callers keep fatal.
    return new Map();
  }
  const entries = rows ? localeEntries(rows, locale) : new Map<string, TranslationMemoryEntry>();
  if (entries.size > 0) {
    return entries;
  }
  const legacy = legacyTranslationMemoryPath(assetsDir, locale);
  if (existsSync(legacy)) {
    return readLegacyEntries(legacy);
  }
  return undefined;
}

export function renderControlUiTranslationMemory(
  rows: readonly TranslationMemoryRow[],
  locale: string,
  entries: Iterable<TranslationMemoryEntry>,
): string {
  const byKey = new Map<string, TranslationMemoryRow>();
  for (const row of rows) {
    const { [locale]: _replaced, ...t } = row.t;
    byKey.set(translationMemoryKey(row.key, row.hash), { key: row.key, hash: row.hash, t });
  }
  for (const entry of entries) {
    const id = translationMemoryKey(entry.segment_id, entry.text_hash);
    const row = byKey.get(id) ?? { key: entry.segment_id, hash: entry.text_hash, t: {} };
    row.t[locale] = entry.translated;
    byKey.set(id, row);
  }
  const ordered = [...byKey.values()]
    .filter((row) => Object.keys(row.t).length > 0)
    .toSorted((left, right) =>
      left.key === right.key
        ? compareText(left.hash, right.hash)
        : compareText(left.key, right.key),
    );
  return ordered
    .map((row) =>
      JSON.stringify({
        key: row.key,
        hash: row.hash,
        t: Object.fromEntries(
          Object.entries(row.t).toSorted(([left], [right]) => compareText(left, right)),
        ),
      }),
    )
    .map((line) => `${line}\n`)
    .join("");
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Replaces one locale's column and retires that locale's legacy file. While the
 * legacy file exists, `changed` compares translations rather than file layout so
 * `check` stays green until the next write converts it.
 */
export function prepareControlUiTranslationMemoryWrite(
  assetsDir: string,
  locale: string,
  entries: Iterable<TranslationMemoryEntry>,
): { changed: boolean; converts: boolean; write: () => void } {
  const filePath = controlUiTranslationMemoryPath(assetsDir);
  const current = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
  const nextEntries = [...entries];
  const next = renderControlUiTranslationMemory(
    parseControlUiTranslationMemoryRows(current),
    locale,
    nextEntries,
  );
  const legacy = legacyTranslationMemoryPath(assetsDir, locale);
  const converts = existsSync(legacy);
  return {
    changed: converts ? !sameEntries(readLegacyEntries(legacy), nextEntries) : next !== current,
    converts,
    write: () => {
      if (next) {
        writeFileSync(filePath, next, "utf8");
      } else if (current) {
        rmSync(filePath);
      }
      if (converts) {
        rmSync(legacy);
      }
      rowCache.delete(filePath);
    },
  };
}

function sameEntries(
  current: ReadonlyMap<string, TranslationMemoryEntry>,
  next: readonly TranslationMemoryEntry[],
): boolean {
  const keyed = new Map(
    next.map((entry) => [translationMemoryKey(entry.segment_id, entry.text_hash), entry]),
  );
  return (
    keyed.size === current.size &&
    [...keyed].every(([key, entry]) => current.get(key)?.translated === entry.translated)
  );
}

export function setControlUiCatalogValue(
  catalog: TranslationMap,
  key: string,
  value: string,
): void {
  const parts = key.split(".");
  let current = catalog;
  for (const part of parts.slice(0, -1)) {
    const existing = current[part];
    if (!existing || typeof existing === "string") {
      current[part] = {};
    }
    current = current[part] as TranslationMap;
  }
  current[parts[parts.length - 1]!] = value;
}

export function materializeControlUiLocaleCatalog(
  sourceFlat: ReadonlyMap<string, string>,
  memory: ReadonlyMap<string, TranslationMemoryEntry>,
): TranslationMap {
  return materializePreparedControlUiLocaleCatalog(
    prepareControlUiCatalogSource(sourceFlat),
    memory,
  );
}

export type PreparedControlUiCatalogSource = {
  readonly hashesByKey: ReadonlyMap<string, string>;
};

export function prepareControlUiCatalogSource(
  sourceFlat: ReadonlyMap<string, string>,
): PreparedControlUiCatalogSource {
  const hashesByKey = new Map<string, string>();
  for (const [key, text] of sourceFlat) {
    hashesByKey.set(key, hashControlUiTranslationText(text));
  }
  return { hashesByKey };
}

export function materializePreparedControlUiLocaleCatalog(
  source: PreparedControlUiCatalogSource,
  memory: ReadonlyMap<string, TranslationMemoryEntry>,
): TranslationMap {
  const translations = new Map<string, string>();

  for (const entry of memory.values()) {
    if (source.hashesByKey.get(entry.segment_id) === entry.text_hash) {
      translations.set(entry.segment_id, entry.translated);
    }
  }

  const catalog: TranslationMap = {};
  for (const key of source.hashesByKey.keys()) {
    const translated = translations.get(key);
    if (translated !== undefined) {
      setControlUiCatalogValue(catalog, key, translated);
    }
  }
  return catalog;
}
