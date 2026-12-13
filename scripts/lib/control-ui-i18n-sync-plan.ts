import type { TranslationMap } from "../../ui/src/i18n/lib/types.ts";
import { translationMemoryKey } from "./control-ui-i18n-catalog-values.ts";
import type controlUiLocaleEntries from "./control-ui-i18n-config.json";

export type { TranslationMap };
export type LocaleEntry = (typeof controlUiLocaleEntries)[number];

/** One locale's translation of one source key at one English text hash. */
export type TranslationMemoryEntry = {
  segment_id: string;
  text_hash: string;
  translated: string;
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

export function createControlUiLocaleSyncPlan(input: {
  allowTranslate: boolean;
  entry: LocaleEntry;
  existingFlat: ReadonlyMap<string, string>;
  authoredFlat?: ReadonlyMap<string, string>;
  force: boolean;
  refreshKeys?: ReadonlySet<string>;
  hashText: (text: string) => string;
  previousMeta: LocaleMeta | null;
  sourceFlat: ReadonlyMap<string, string>;
  sourceHash: string;
  translationMemory: ReadonlyMap<string, TranslationMemoryEntry>;
}) {
  for (const key of input.refreshKeys ?? []) {
    if (!input.sourceFlat.has(key)) {
      throw new Error(`unknown refresh key: ${key}`);
    }
  }
  const previousFallbackKeys = new Set(input.previousMeta?.fallbackKeys ?? []);
  const translationMemory = new Map(input.translationMemory);
  const translationMemoryByTextHash = new Map(
    [...translationMemory.values()]
      .filter((entry) => entry.translated.trim())
      .map((entry) => [entry.text_hash, entry]),
  );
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
    const cached = translationMemory.get(translationMemoryKey(key, textHash));
    const cachedByText = translationMemoryByTextHash.get(textHash);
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
      translationMemory.set(translationMemoryKey(key, textHash), {
        segment_id: key,
        text_hash: textHash,
        translated: cachedByText.translated,
      });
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
    ): void {
      for (const item of batch) {
        const value = translated.get(item.key);
        if (!value) {
          continue;
        }
        nextFlat.set(item.key, value);
        translationMemory.set(translationMemoryKey(item.key, item.textHash), {
          segment_id: item.key,
          text_hash: item.textHash,
          translated: value,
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
        translationMemory: canonicalTranslationMemory(
          translationMemory,
          input.sourceFlat,
          nextFlat,
          input.hashText,
          input.authoredFlat,
        ),
      };
    },
  };
}

export function compareStringArrays(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

/** Keeps only translations the memory can vouch for, one per current source key. */
function canonicalTranslationMemory(
  entries: ReadonlyMap<string, TranslationMemoryEntry>,
  sourceFlat: ReadonlyMap<string, string>,
  translatedFlat: ReadonlyMap<string, string>,
  hashText: (text: string) => string,
  authoredFlat?: ReadonlyMap<string, string>,
): TranslationMemoryEntry[] {
  const known = new Set(
    [...entries.values()].map((entry) => JSON.stringify([entry.text_hash, entry.translated])),
  );
  const canonical: TranslationMemoryEntry[] = [];
  for (const [key, text] of sourceFlat) {
    const translated = translatedFlat.get(key);
    if (translated === undefined) {
      continue;
    }
    const textHash = hashText(text);
    const verified = entries.get(translationMemoryKey(key, textHash))?.translated === translated;
    // Matching another key's text does not verify an authored translation.
    if (authoredFlat?.has(key) ? !verified : !known.has(JSON.stringify([textHash, translated]))) {
      continue;
    }
    canonical.push({ segment_id: key, text_hash: textHash, translated });
  }
  return canonical;
}

function renderJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
