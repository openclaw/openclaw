import fs from "node:fs";
import path from "node:path";
import type { TsdownPlugin } from "tsdown";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "../../src/shared/control-ui-locale.ts";
import { PUBLIC_SESSION_COPY } from "../../src/shared/public-session-copy.ts";
import {
  controlUiTranslationMemoryPath,
  loadControlUiTranslationMemory,
  materializePreparedControlUiLocaleCatalog,
  prepareControlUiCatalogSource,
} from "./control-ui-i18n-catalog-values.ts";
import { flattenTranslations } from "./control-ui-i18n-sync-plan.ts";
import { exactIdFilter } from "./rolldown-id-filter.mts";

const namespace = "publicReader.";

/** Project only verified reader keys; missing or stale keys use runtime English. */
export function loadPublicSessionLocales(
  rootDir = process.cwd(),
  recordInput?: (file: string) => void,
): Record<string, Record<string, string>> {
  recordInput?.(path.join(rootDir, "src/shared/public-session-copy.ts"));
  recordInput?.(path.join(rootDir, "src/shared/control-ui-locale.ts"));
  const source = prepareControlUiCatalogSource(
    new Map(Object.entries(PUBLIC_SESSION_COPY).map(([key, text]) => [namespace + key, text])),
  );
  const locales: Record<string, Record<string, string>> = {};
  for (const locale of SUPPORTED_LOCALES) {
    if (locale === DEFAULT_LOCALE) {
      continue;
    }
    const assetsDir = path.join(rootDir, "ui/src/i18n/.i18n");
    const memoryPath = controlUiTranslationMemoryPath(assetsDir);
    if (fs.existsSync(memoryPath)) {
      recordInput?.(memoryPath);
    }
    const memory = loadControlUiTranslationMemory(assetsDir, locale);
    if (memory?.size === 0) {
      throw new Error("Control UI " + locale + " translation memory is empty");
    }
    locales[locale] = Object.fromEntries(
      [
        ...flattenTranslations(
          materializePreparedControlUiLocaleCatalog(source, memory ?? new Map()),
        ),
      ].map(([key, value]) => [key.slice(namespace.length), value]),
    );
  }
  return locales;
}

/** Share a complete projection within one preparation, preserving each build's input tracking. */
export function createPublicSessionLocalesLoader(rootDir = process.cwd()) {
  const memoryPath = controlUiTranslationMemoryPath(path.join(rootDir, "ui/src/i18n/.i18n"));
  let cached:
    | { locales: ReturnType<typeof loadPublicSessionLocales>; inputs: string[] }
    | undefined;
  return (recordInput?: (file: string) => void) => {
    let projection = cached;
    if (!projection) {
      const inputs: string[] = [];
      const locales = loadPublicSessionLocales(rootDir, (file) => {
        inputs.push(file);
        recordInput?.(file);
      });
      projection = { locales, inputs };
      // Missing memory can appear before a later build; keep discovering it.
      if (inputs.includes(memoryPath)) {
        cached = projection;
      }
      return locales;
    }
    for (const file of projection.inputs) {
      recordInput?.(file);
    }
    return projection.locales;
  };
}

/** Runtime bundles carry dictionaries, never a filesystem or full UI catalog. */
export function createPublicSessionLocalesPlugin(
  rootDir = process.cwd(),
  recordInput?: (file: string) => void,
  loadLocales = (onInput?: (file: string) => void) => loadPublicSessionLocales(rootDir, onInput),
): TsdownPlugin {
  const runtimePath = path.resolve(rootDir, "src/gateway/control-ui-public-session-locales.ts");
  return {
    name: "openclaw:public-session-locales",
    transform: {
      filter: exactIdFilter(runtimePath),
      handler(_code, id) {
        if (path.normalize(id) !== runtimePath) {
          return undefined;
        }
        const locales = loadLocales((file) => {
          recordInput?.(file);
          this.addWatchFile(file);
        });
        return {
          code: "export const PUBLIC_SESSION_LOCALES = " + JSON.stringify(locales) + ";",
          map: null,
        };
      },
    },
  };
}
