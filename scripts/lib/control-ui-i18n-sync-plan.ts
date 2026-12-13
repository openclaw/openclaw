import type { TranslationMap } from "../../ui/src/i18n/lib/types.ts";

export type { TranslationMap };
export type LocaleEntry = {
  locale: string;
  fileName: string;
  exportName: string;
  languageKey: string;
};

export type TranslationMemoryRow = {
  segment_id: string;
  // Aliases share their primary segment's source hash and translated text.
  segment_ids?: string[];
  source_path: string;
  src_lang: string;
  text: string;
  tgt_lang: string;
  translated: string;
  updated_at: string;
  cache_key?: string;
  text_hash?: string;
};

export type TranslationMemoryEntry = TranslationMemoryRow & {
  cache_key: string;
  text_hash: string;
};

export type LocaleMeta = {
  fallbackKeys: string[];
  generatedAt: string;
  locale: string;
  sourceHash: string;
  totalKeys: number;
  translatedKeys: number;
  workflow: number;
};

export type TranslationBatchItem = {
  key: string;
  text: string;
  textHash: string;
  sourcePath?: string;
  sourceContext?: string;
};

export function extractTranslationPlaceholders(text: string): string[] {
  return [...new Set([...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1] ?? ""))]
    .filter(Boolean)
    .toSorted((left, right) => left.localeCompare(right));
}

export function flattenTranslations(
  value: TranslationMap,
  prefix = "",
  out = new Map<string, string>(),
) {
  for (const [key, nested] of Object.entries(value)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof nested === "string") {
      out.set(fullKey, nested);
      continue;
    }
    flattenTranslations(nested, fullKey, out);
  }
  return out;
}

export function indexControlUiTranslationSegments(
  sourceFlat: ReadonlyMap<string, string>,
  memory: ReadonlyMap<string, TranslationMemoryRow>,
  hashText: (text: string) => string,
) {
  const bySegment = new Map<string, TranslationMemoryRow>();
  for (const row of memory.values()) {
    let textHash = row.text_hash;
    for (const key of [row.segment_id, ...(row.segment_ids ?? [])]) {
      // Legacy files can also have an exact record for an alias. Both the
      // catalog and the refresh must prefer that record in either file order.
      if (key !== row.segment_id && bySegment.get(key)?.segment_id === key) {
        continue;
      }
      const current = sourceFlat.get(key);
      if (current === undefined) {
        continue;
      }
      // The public reader requests a small subset of the UI. Only hash a
      // compact row when one of its keys matches, then reuse it for aliases.
      textHash ??= hashText(row.text);
      if (hashText(current) === textHash) {
        bySegment.set(key, row);
      }
    }
  }
  return bySegment;
}

export function createControlUiLocaleSyncPlan(input: {
  allowTranslate: boolean;
  cacheKeyFor: (key: string, textHash: string) => string;
  entry: LocaleEntry;
  existingFlat: ReadonlyMap<string, string>;
  authoredFlat?: ReadonlyMap<string, string>;
  force: boolean;
  refreshKeys?: ReadonlySet<string>;
  hashText: (text: string) => string;
  previousMeta: LocaleMeta | null;
  sourceFlat: ReadonlyMap<string, string>;
  sourceHash: string;
  sourcePath: string;
  translationMemory: ReadonlyMap<string, TranslationMemoryRow>;
}) {
  for (const key of input.refreshKeys ?? []) {
    if (!input.sourceFlat.has(key)) {
      throw new Error(`unknown refresh key: ${key}`);
    }
  }
  const previousFallbackKeys = new Set(input.previousMeta?.fallbackKeys ?? []);
  const bySegment = indexControlUiTranslationSegments(
    input.sourceFlat,
    input.translationMemory,
    input.hashText,
  );
  const byTextHash = new Map<string, TranslationMemoryRow>();
  // Older files were sorted by cache key. Keep their last-match rule even
  // though compact records are sorted by segment instead.
  const reuseOrder = (row: TranslationMemoryRow, textHash: string) =>
    row.cache_key ?? input.cacheKeyFor(row.segment_id, textHash);
  for (const entry of input.translationMemory.values()) {
    const textHash = entry.text_hash ?? input.hashText(entry.text);
    const previous = byTextHash.get(textHash);
    if (
      entry.tgt_lang === input.entry.locale &&
      textHash &&
      entry.translated.trim() &&
      (!previous || reuseOrder(previous, textHash) < reuseOrder(entry, textHash))
    ) {
      byTextHash.set(textHash, entry);
    }
  }
  const nextFlat = new Map<string, string>();
  const pending: TranslationBatchItem[] = [];
  const fallbackKeys: string[] = [];

  for (const [key, text] of input.sourceFlat.entries()) {
    // Authored plugin copy has no implied TM provenance. Even force/refresh
    // must preserve it; only absent keys belong to the translation worker.
    const authored = input.authoredFlat?.get(key);
    if (authored !== undefined) {
      nextFlat.set(key, authored);
      continue;
    }
    const textHash = input.hashText(text);
    if ((input.force || input.refreshKeys?.has(key)) && input.allowTranslate) {
      pending.push({ key, text, textHash });
      continue;
    }
    const cached = bySegment.get(key);
    const cachedByText = byTextHash.get(textHash);
    const existing = input.existingFlat.get(key);
    const shouldRefreshFallback = previousFallbackKeys.has(key);
    const shouldReuse = !shouldRefreshFallback || (!input.allowTranslate && !input.force);

    if (cached && shouldReuse) {
      nextFlat.set(key, cached.translated);
      if (shouldRefreshFallback) {
        fallbackKeys.push(key);
      }
      continue;
    }

    if (cachedByText && (shouldRefreshFallback || existing === undefined)) {
      nextFlat.set(key, cachedByText.translated);
      bySegment.set(key, { ...cachedByText, source_path: input.sourcePath });
      continue;
    }

    if (existing !== undefined && shouldReuse) {
      nextFlat.set(key, existing);
      if (shouldRefreshFallback) {
        fallbackKeys.push(key);
      }
      continue;
    }

    pending.push({ key, text, textHash });
  }

  return {
    newFallbackCount: pending.filter((item) => !previousFallbackKeys.has(item.key)).length,
    pending,
    recordTranslations(
      batch: readonly TranslationBatchItem[],
      translated: ReadonlyMap<string, string>,
      metadata: {
        sourceLocale: string;
        updatedAt: () => string;
      },
    ): void {
      for (const item of batch) {
        const value = translated.get(item.key);
        if (!value) {
          continue;
        }
        nextFlat.set(item.key, value);
        const previous = bySegment.get(item.key);
        bySegment.set(item.key, {
          segment_id: item.key,
          source_path: input.sourcePath,
          src_lang: metadata.sourceLocale,
          text: item.text,
          text_hash: item.textHash,
          tgt_lang: input.entry.locale,
          translated: value,
          updated_at: previous?.translated === value ? previous.updated_at : metadata.updatedAt(),
        });
      }
    },
    render(options: { generatedAt: string; workflow: number }) {
      for (const item of pending) {
        if (nextFlat.has(item.key)) {
          continue;
        }
        const existing = input.existingFlat.get(item.key);
        if (existing !== undefined && !input.force) {
          nextFlat.set(item.key, existing);
          if (previousFallbackKeys.has(item.key)) {
            fallbackKeys.push(item.key);
          }
          continue;
        }
        nextFlat.set(item.key, item.text);
        fallbackKeys.push(item.key);
      }

      const sortedFallbackKeys = [...new Set(fallbackKeys)].toSorted((left, right) =>
        left.localeCompare(right),
      );
      const translatedKeys = input.sourceFlat.size - sortedFallbackKeys.length;
      const previousMeta = input.previousMeta;
      const semanticMetaChanged =
        !previousMeta ||
        previousMeta.locale !== input.entry.locale ||
        previousMeta.sourceHash !== input.sourceHash ||
        previousMeta.totalKeys !== input.sourceFlat.size ||
        previousMeta.translatedKeys !== translatedKeys ||
        previousMeta.workflow !== options.workflow ||
        !compareStringArrays(previousMeta.fallbackKeys, sortedFallbackKeys);
      const nextMeta: LocaleMeta = {
        fallbackKeys: sortedFallbackKeys,
        generatedAt: semanticMetaChanged ? options.generatedAt : previousMeta.generatedAt,
        locale: input.entry.locale,
        sourceHash: input.sourceHash,
        totalKeys: input.sourceFlat.size,
        translatedKeys,
        workflow: options.workflow,
      };
      return {
        fallbackCount: sortedFallbackKeys.length,
        meta: renderJson(nextMeta),
        nextFlat,
        translationMemory: renderTranslationMemory(
          bySegment,
          input.sourceFlat,
          nextFlat,
          input.hashText,
        ),
      };
    },
  };
}

export function compareStringArrays(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function renderTranslationMemory(
  bySegment: ReadonlyMap<string, TranslationMemoryRow>,
  sourceFlat: ReadonlyMap<string, string>,
  translatedFlat: ReadonlyMap<string, string>,
  hashText: (text: string) => string,
): string {
  const canonical = new Map<string, TranslationMemoryRow>();

  for (const [key, text] of sourceFlat) {
    const source = bySegment.get(key);
    if (!source || source.translated !== translatedFlat.get(key)) {
      continue;
    }
    const groupKey = JSON.stringify([source.text_hash ?? hashText(text), source.translated]);
    const existing = canonical.get(groupKey);
    if (existing) {
      (existing.segment_ids ??= []).push(key);
      continue;
    }
    canonical.set(groupKey, {
      segment_id: key,
      source_path: source.source_path,
      src_lang: source.src_lang,
      text,
      tgt_lang: source.tgt_lang,
      translated: source.translated,
      updated_at: source.updated_at,
    });
  }

  return serializeControlUiTranslationMemory(canonical.values());
}

export function serializeControlUiTranslationMemory(rows: Iterable<TranslationMemoryRow>): string {
  const ordered = [...rows].toSorted((left, right) =>
    left.segment_id < right.segment_id ? -1 : left.segment_id > right.segment_id ? 1 : 0,
  );
  const lines: string[] = [];
  let previous: TranslationMemoryRow | undefined;
  for (const row of ordered) {
    const { source_path, src_lang, tgt_lang } = row;
    if (
      !previous ||
      previous.source_path !== source_path ||
      previous.src_lang !== src_lang ||
      previous.tgt_lang !== tgt_lang
    ) {
      lines.push(JSON.stringify({ source_path, src_lang, tgt_lang }));
    }
    lines.push(
      JSON.stringify([
        row.segment_id,
        row.text,
        row.translated,
        row.updated_at,
        ...(row.segment_ids ?? []),
      ]),
    );
    previous = row;
  }
  return lines.length ? `${lines.join("\n")}\n` : "";
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
