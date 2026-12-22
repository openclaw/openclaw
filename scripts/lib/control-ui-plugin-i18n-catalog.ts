import { existsSync, lstatSync } from "node:fs";
import { readFile, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { controlUiSource } from "../../src/plugins/package-manifest.ts";
import { collectSourceCheckoutPluginBuildEntries } from "./bundled-plugin-build-entries.mjs";
import {
  materializePreparedControlUiLocaleCatalog,
  mergeControlUiTranslationMaps,
  type PreparedControlUiCatalogSource,
  setControlUiCatalogValue,
} from "./control-ui-i18n-catalog-values.ts";
import {
  flattenTranslations,
  type TranslationMap,
  type TranslationMemoryRow,
} from "./control-ui-i18n-sync-plan.ts";

export async function loadControlUiPluginCatalogs(repoRoot: string) {
  const catalogs: Array<{
    id: string;
    browserRoot: string;
    source: unknown;
    translations: Record<string, unknown>;
  }> = [];
  const plugins = collectSourceCheckoutPluginBuildEntries({ cwd: repoRoot, env: {} });
  for (const plugin of plugins) {
    const entry = isRecord(plugin.packageJson) && controlUiSource(plugin.packageJson);
    if (!entry) {
      continue;
    }
    const pluginRoot = await realpath(path.join(repoRoot, "extensions", plugin.id));
    const browserRoot = path.dirname(
      await resolveCatalogFile(pluginRoot, path.resolve(pluginRoot, entry)),
    );
    const localesRoot = path.join(browserRoot, "i18n/locales");
    const sourcePath = path.join(localesRoot, "en.ts");
    if (!existsSync(sourcePath)) {
      continue;
    }
    const sourceFile = await resolveCatalogFile(pluginRoot, sourcePath);
    const assetsRoot = path.join(browserRoot, "i18n/.i18n");
    if (existsSync(assetsRoot)) {
      await resolveCatalogFile(pluginRoot, assetsRoot);
      for (const file of await readdir(assetsRoot)) {
        if (file.endsWith(".tm.jsonl") || file.endsWith(".meta.json")) {
          await resolveCatalogFile(pluginRoot, path.join(assetsRoot, file));
        }
      }
    }
    const translationsPath = path.join(localesRoot, "translated.json");
    const translations: unknown = lstatSync(translationsPath, { throwIfNoEntry: false })
      ? JSON.parse(await readFile(await resolveCatalogFile(pluginRoot, translationsPath), "utf8"))
      : {};
    if (!isRecord(translations)) {
      throw new Error(`${plugin.id}: translated.json must contain locale catalogs`);
    }
    const source: unknown = (await import(pathToFileURL(sourceFile).href)).default;
    catalogs.push({
      id: plugin.id,
      browserRoot: path.relative(repoRoot, browserRoot).split(path.sep).join("/"),
      source,
      translations,
    });
  }
  return catalogs;
}

export function materializeControlUiPluginTranslations(
  source: PreparedControlUiCatalogSource,
  authored: Readonly<Record<string, TranslationMap>>,
  memories: ReadonlyMap<string, ReadonlyMap<string, TranslationMemoryRow>>,
) {
  const translations = { ...authored };
  const missing: string[] = [];
  let added = 0;
  for (const [locale, memory] of memories) {
    const catalog = mergeControlUiTranslationMaps(authored[locale] ?? {});
    const authoredFlat = flattenTranslations(catalog);
    const materialized = flattenTranslations(
      materializePreparedControlUiLocaleCatalog(source, memory),
    );
    for (const key of source.textByKey.keys()) {
      if (authoredFlat.has(key)) {
        continue;
      }
      const value = materialized.get(key);
      if (value === undefined) {
        missing.push(`${locale}:${key}`);
        continue;
      }
      const parts = key.split(".");
      for (let length = 1; length < parts.length; length += 1) {
        if (authoredFlat.has(parts.slice(0, length).join("."))) {
          throw new Error(`${locale}:${key} would overwrite an authored translation`);
        }
      }
      setControlUiCatalogValue(catalog, key, value);
      added += 1;
    }
    translations[locale] = catalog;
  }
  return { added, missing, translations };
}

async function resolveCatalogFile(pluginRoot: string, filePath: string) {
  const file = await realpath(filePath);
  const relative = path.relative(pluginRoot, file);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error("Control UI locale sources must stay inside the plugin package.");
  }
  return file;
}
