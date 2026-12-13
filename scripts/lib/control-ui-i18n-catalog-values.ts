import { hash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type {
  TranslationMap,
  TranslationMemoryEntry,
  TranslationMemoryRow,
} from "./control-ui-i18n-sync-plan.ts";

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

export function loadControlUiTranslationMemory(
  filePath: string,
): Map<string, TranslationMemoryRow> {
  return existsSync(filePath)
    ? parseControlUiTranslationMemory(readFileSync(filePath, "utf8"))
    : new Map();
}

type MemoryHeader = Pick<TranslationMemoryRow, "source_path" | "src_lang" | "tgt_lang">;

export function parseControlUiTranslationMemory(raw: string): Map<string, TranslationMemoryRow> {
  const entries = new Map<string, TranslationMemoryRow>();
  let header: MemoryHeader | undefined;
  for (const line of raw.split("\n")) {
    if (!line.trim()) {
      continue;
    }
    const row: MemoryHeader | TranslationMemoryEntry | unknown[] = JSON.parse(line);
    if (Array.isArray(row)) {
      if (!header || !row.every((field) => typeof field === "string")) {
        throw new Error("Invalid Control UI translation memory row");
      }
      const [segment_id, text, translated, updated_at, ...aliases] = row;
      if (
        !segment_id ||
        entries.has(segment_id) ||
        text === undefined ||
        !translated?.trim() ||
        !updated_at
      ) {
        throw new Error("Invalid Control UI translation memory row");
      }
      entries.set(segment_id, {
        source_path: header.source_path,
        src_lang: header.src_lang,
        tgt_lang: header.tgt_lang,
        segment_id,
        text,
        translated,
        updated_at,
        segment_ids: aliases.length ? aliases : undefined,
      });
    } else if ("cache_key" in row && !header) {
      if (row.cache_key && row.text_hash && row.translated.trim()) {
        entries.set(row.cache_key, row);
      }
    } else if (
      (header || entries.size === 0) &&
      typeof row.source_path === "string" &&
      typeof row.src_lang === "string" &&
      typeof row.tgt_lang === "string" &&
      !("segment_id" in row) &&
      !("cache_key" in row)
    ) {
      header = row;
    } else {
      throw new Error("Invalid Control UI translation memory header");
    }
  }
  return entries;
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
  memory: ReadonlyMap<string, TranslationMemoryRow>,
): TranslationMap {
  return materializePreparedControlUiLocaleCatalog(
    prepareControlUiCatalogSource(sourceFlat),
    memory,
  );
}

export type PreparedControlUiCatalogSource = {
  readonly textByKey: ReadonlyMap<string, string>;
  readonly hashText: (text: string) => string;
};

export function prepareControlUiCatalogSource(
  sourceFlat: ReadonlyMap<string, string>,
): PreparedControlUiCatalogSource {
  const hashes = new Map<string, string>();
  for (const text of sourceFlat.values()) {
    if (!hashes.has(text)) {
      hashes.set(text, hashControlUiTranslationText(text));
    }
  }
  return {
    textByKey: sourceFlat,
    hashText: (text) => hashes.get(text) ?? hashControlUiTranslationText(text),
  };
}

export function materializePreparedControlUiLocaleCatalog(
  source: PreparedControlUiCatalogSource,
  memory: ReadonlyMap<string, TranslationMemoryRow>,
): TranslationMap {
  const translations = new Map<string, string>();

  for (const entry of memory.values()) {
    for (const key of [entry.segment_id, ...(entry.segment_ids ?? [])]) {
      const expectedText = source.textByKey.get(key);
      if (expectedText === undefined) {
        continue;
      }
      if ((entry.text_hash ?? source.hashText(entry.text)) !== source.hashText(expectedText)) {
        continue;
      }
      translations.set(key, entry.translated);
    }
  }

  const catalog: TranslationMap = {};
  for (const key of source.textByKey.keys()) {
    const translated = translations.get(key);
    if (translated !== undefined) {
      setControlUiCatalogValue(catalog, key, translated);
    }
  }
  return catalog;
}
