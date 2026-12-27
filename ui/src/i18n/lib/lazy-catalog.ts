import { getOrCreatePromise } from "../../../../src/shared/lazy-promise.ts";
import { registerLazyLocaleCatalog } from "./locale-catalog.ts";
import { mergeCatalog } from "./merge-catalog.ts";
import type { TranslationMap } from "./types.ts";

type NamespaceLoader = () => Promise<{ default: TranslationMap }>;

export function createLazyLocaleCatalog(
  base: TranslationMap,
  loaders: Record<string, NamespaceLoader>,
): TranslationMap {
  const pending = new Map<string, Promise<void>>();
  const load = (namespace: string) => {
    const loader = loaders[namespace];
    if (!loader) {
      return undefined;
    }
    return getOrCreatePromise(
      pending,
      namespace,
      async () => {
        mergeCatalog(base, (await loader()).default);
        delete loaders[namespace];
      },
      { evictOnSettled: true },
    );
  };
  registerLazyLocaleCatalog(base, {
    load,
    async prepare(english) {
      await Promise.all(
        Object.keys(loaders)
          .filter((namespace) => hasMissingEnglish(english[namespace], base[namespace]))
          .map(load)
          .filter((request) => request !== undefined),
      );
    },
  });
  return base;
}

type CatalogOutline = { [key: string]: 0 | CatalogOutline };

export function expandCatalog(
  outline: CatalogOutline,
  values: ReadonlyArray<string | 0>,
): TranslationMap {
  let index = 0;
  const expand = (node: CatalogOutline): TranslationMap => {
    const catalog: TranslationMap = {};
    for (const [key, child] of Object.entries(node)) {
      const value = child === 0 ? values[index++] : expand(child);
      if (value) {
        catalog[key] = value;
      }
    }
    return catalog;
  };
  return expand(outline);
}

function hasMissingEnglish(
  english: string | TranslationMap | undefined,
  translated: string | TranslationMap | undefined,
): boolean {
  if (typeof english === "string") {
    return typeof translated !== "string";
  }
  return Object.entries(english ?? {}).some(([key, value]) =>
    hasMissingEnglish(value, typeof translated === "object" ? translated[key] : undefined),
  );
}
