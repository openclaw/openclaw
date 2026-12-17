import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runnerImport, type Alias, type Plugin } from "vite";
import {
  loadControlUiTranslationMemory,
  materializeControlUiLocaleCatalog,
  setControlUiCatalogValue,
} from "../../scripts/lib/control-ui-i18n-catalog-values.ts";
import { CONTROL_UI_LOCALE_ENTRIES } from "../../scripts/lib/control-ui-i18n-config.ts";
import { flattenTranslations } from "../../scripts/lib/control-ui-i18n-sync-plan.ts";
import type { TranslationMap } from "../../scripts/lib/control-ui-i18n-sync-plan.ts";
import {
  DEFAULT_LOCALE,
  LOCALE_MATCH_RULES,
  RTL_LOCALES,
  SUPPORTED_LOCALES,
} from "../../src/shared/control-ui-locale.ts";
import { CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES } from "./control-ui-chat-locale-preloads.ts";

const localeModulePrefix = "virtual:openclaw-control-ui-locale/";
const localeConfigHintsModulePrefix = "virtual:openclaw-control-ui-locale-config-hints/";
const localeConfigHintKeysModule = `${localeConfigHintsModulePrefix}keys`;
const localeNamespaceModulePrefix = "virtual:openclaw-control-ui-locale-namespace/";
const resolvedLocaleModulePrefix = `\0${localeModulePrefix}`;
export const resolvedLocaleConfigHintsModulePrefix = `\0${localeConfigHintsModulePrefix}`;
export const resolvedLocaleNamespaceModulePrefix = `\0${localeNamespaceModulePrefix}`;
export const controlUiLocaleErrorNamespaces: readonly string[] = [
  "runtimeErrors",
  "notificationErrors",
  "nativeDeviceEditError",
];
const i18nAssetsDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../src/i18n/.i18n",
);
const locales = new Set(CONTROL_UI_LOCALE_ENTRIES.map(({ locale }) => locale));
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const lazyCatalogPath = path.join(repoRoot, "ui/src/i18n/lib/lazy-catalog.ts");
const sourceCatalogPath = path.join(repoRoot, "scripts/lib/control-ui-i18n-catalog.ts");

async function loadCurrentSourceCatalog(aliases: Alias[]): Promise<{
  catalog: TranslationMap;
  startupKeys: Set<string>;
  watchFiles: Set<string>;
}> {
  const { module, dependencies } = await runnerImport<
    typeof import("../../scripts/lib/control-ui-i18n-catalog.ts")
  >(sourceCatalogPath, {
    root: repoRoot,
    resolve: { alias: aliases },
  });
  return {
    catalog: module.loadControlUiSourceCatalog(),
    startupKeys: new Set(flattenTranslations(module.loadControlUiStartupCatalog()).keys()),
    watchFiles: new Set([sourceCatalogPath, ...dependencies]),
  };
}

type ControlUiLocaleCatalogPartition = {
  base: TranslationMap;
  configHints: TranslationMap;
  namespaces: Record<string, TranslationMap>;
};

function partitionControlUiLocaleCatalog(
  catalog: TranslationMap,
  startupKeys: ReadonlySet<string>,
): ControlUiLocaleCatalogPartition {
  const partition: ControlUiLocaleCatalogPartition = { base: {}, configHints: {}, namespaces: {} };
  for (const [key, text] of flattenTranslations(catalog)) {
    const namespace = key.split(".", 1)[0]!;
    const target =
      namespace === "configHints"
        ? partition.configHints
        : startupKeys.has(key)
          ? partition.base
          : (partition.namespaces[namespace] ??= {});
    setControlUiCatalogValue(target, key, text);
  }
  return partition;
}

async function loadControlUiLocaleCatalogPartition(
  locale: string,
  sourceCatalog: TranslationMap,
  startupKeys: ReadonlySet<string>,
  memoryPath: string,
): Promise<ControlUiLocaleCatalogPartition> {
  if (!existsSync(memoryPath)) {
    return partitionControlUiLocaleCatalog(sourceCatalog, startupKeys);
  }
  const memory = loadControlUiTranslationMemory(memoryPath);
  if (memory.size === 0) {
    throw new Error(`Control UI ${locale} translation memory is missing or empty`);
  }
  return partitionControlUiLocaleCatalog(
    materializeControlUiLocaleCatalog(flattenTranslations(sourceCatalog), memory),
    startupKeys,
  );
}

function parseResolvedLocaleModuleId(id: string): { locale: string; namespace?: string } | null {
  if (id.startsWith(resolvedLocaleNamespaceModulePrefix)) {
    const [locale, namespace, extra] = id
      .slice(resolvedLocaleNamespaceModulePrefix.length)
      .split("/");
    return locale && locales.has(locale) && namespace && /^[\w]+$/.test(namespace) && !extra
      ? { locale, namespace }
      : null;
  }
  const configHints = id.startsWith(resolvedLocaleConfigHintsModulePrefix);
  const prefix = configHints ? resolvedLocaleConfigHintsModulePrefix : resolvedLocaleModulePrefix;
  if (!id.startsWith(prefix)) {
    return null;
  }
  const locale = id.slice(prefix.length);
  return locales.has(locale)
    ? { locale, namespace: configHints ? "configHints" : undefined }
    : null;
}

function namespaceSource(
  partition: ControlUiLocaleCatalogPartition,
  namespace: string,
  named = false,
) {
  const siblings = namespace === "runtimeErrors" ? controlUiLocaleErrorNamespaces.slice(1) : [];
  const declaration = named ? `const ${namespace} =` : "default";
  return `export ${declaration} ${JSON.stringify(partition.namespaces[namespace] ?? {})};\n${siblings
    .map((name) => `export const ${name} = ${JSON.stringify(partition.namespaces[name] ?? {})};`)
    .join("\n")}`;
}

/** The nested keys of one namespace, without the strings that load at startup. */
function keyOutline(
  sourceCatalog: TranslationMap,
  namespace: string,
  startupKeys?: ReadonlySet<string>,
): TranslationMap {
  const outline: TranslationMap = {};
  for (const key of flattenTranslations({ [namespace]: sourceCatalog[namespace] ?? {} }).keys()) {
    if (!startupKeys?.has(key)) {
      setControlUiCatalogValue(outline, key, "");
    }
  }
  return outline;
}

function outlineSource(outline: TranslationMap): string {
  return JSON.stringify(outline, (_key, value: unknown) => (typeof value === "string" ? 0 : value));
}

function catalogValues(outline: TranslationMap, translations: TranslationMap): string {
  const translated = flattenTranslations(translations);
  const keys = [...flattenTranslations(outline).keys()];
  return JSON.stringify(keys.map((key) => translated.get(key) || 0));
}

// Every locale translates the same long setting keys. Ship them once and keep only
// the translated strings, in key order, in each locale's chunk.
function configHintKeysSource(sourceCatalog: TranslationMap): string {
  return `import { expandCatalog } from ${JSON.stringify(lazyCatalogPath)};
const keys = ${outlineSource(keyOutline(sourceCatalog, "configHints"))};
export default (values) => expandCatalog(keys, values);`;
}

function configHintsSource(sourceCatalog: TranslationMap, configHints: TranslationMap): string {
  const values = catalogValues(keyOutline(sourceCatalog, "configHints"), configHints);
  return `import createConfigHints from ${JSON.stringify(localeConfigHintKeysModule)};
export default createConfigHints(${values});`;
}

export function controlUiLocaleModulesPlugin(buildInputs?: Set<string>): Plugin {
  let sourceAliases: Alias[] = [];
  let building = false;
  const createCatalogCache = () => ({
    sourceCatalogLoad: null as ReturnType<typeof loadCurrentSourceCatalog> | null,
    partitionLoads: new Map<string, Promise<ControlUiLocaleCatalogPartition>>(),
    // Key files are shared by every locale, so each is emitted once per build.
    keyAssets: new Map<string, string>(),
  });
  let catalogCache = createCatalogCache();
  const invalidateCatalogs = () => {
    catalogCache = createCatalogCache();
  };
  return {
    name: "control-ui-locale-modules",
    enforce: "pre",
    transformIndexHtml: {
      order: "post",
      handler(_html, context) {
        const policy = JSON.stringify([
          SUPPORTED_LOCALES,
          LOCALE_MATCH_RULES,
          RTL_LOCALES,
          DEFAULT_LOCALE,
        ]).replaceAll("<", "\\u003c");
        const namespaces = CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES;
        const files = Object.values(context.bundle ?? {}).map((output) => output.fileName);
        const hashes: Record<string, string> = {};
        for (const locale of locales) {
          const prefixes = [
            locale,
            ...namespaces.map((name) =>
              name === "runtimeErrors"
                ? `locale-errors-${locale}`
                : `locale-namespace-${locale}-${name}`,
            ),
          ];
          const row = prefixes.map((prefix) =>
            files
              .find((file) => file.startsWith(`assets/${prefix}-`) && file.endsWith(".js"))
              ?.slice(`assets/${prefix}-`.length, -3),
          );
          if (row.every(Boolean)) {
            hashes[locale] = row.slice(0, 2).join("");
          }
        }
        const helper = files.find((file) => /^assets\/lazy-catalog-[\w-]+\.js$/.test(file));
        const keys = files.find((file) => /^assets\/locale-keys-chat-[\w-]{8}\.js$/.test(file));
        const hints =
          helper && keys && Object.keys(hashes).length
            ? `const base=document.documentElement.getAttribute("data-openclaw-control-ui-base-path")||"";if(locale!==fallback&&(location.pathname===base+"/chat"||location.pathname.startsWith(base+"/chat/"))){const hashes=(${JSON.stringify(hashes)})[locale];if(hashes){for(const file of ["assets/"+locale+"-"+hashes.slice(0,8)+".js",${JSON.stringify(helper)},${JSON.stringify(keys)},...${JSON.stringify(namespaces)}.map(name=>"assets/"+(name==="runtimeErrors"?"locale-errors-"+locale:"locale-namespace-"+locale+"-"+name)+"-"+hashes.slice(8)+".js")]){const link=document.createElement("link");link.rel="modulepreload";link.crossOrigin="";link.href=base+"/"+file;document.head.append(link)}}}`
            : "";
        return [
          {
            tag: "script",
            attrs: { "data-cfasync": "false" },
            injectTo: "head-prepend",
            children: `(()=>{const [supported,rules,rtl,fallback]=${policy};let saved;try{saved=localStorage.getItem("openclaw.i18n.locale")}catch{}const language=(navigator.language||"").toLowerCase();const locale=supported.includes(saved)?saved:(rules.find(([pattern])=>new RegExp(pattern).test(language))?.[1]||fallback);document.documentElement.dir=rtl.includes(locale)?"rtl":"ltr";${hints ? `document.addEventListener("readystatechange",()=>{${hints}},{once:true});` : ""}})();`,
          },
        ];
      },
    },
    configResolved(config) {
      sourceAliases = config.resolve.alias;
      building = config.command === "build";
    },
    buildStart() {
      invalidateCatalogs();
    },
    watchChange() {
      invalidateCatalogs();
    },
    resolveId: {
      filter: { id: /^virtual:openclaw-control-ui-locale(?:-config-hints|-namespace)?\// },
      handler(id) {
        if (id === localeConfigHintKeysModule || parseResolvedLocaleModuleId(`\0${id}`)) {
          return `\0${id}`;
        }
        return null;
      },
    },
    load: {
      filter: { id: /^\0virtual:openclaw-control-ui-locale(?:-config-hints|-namespace)?\// },
      async handler(id) {
        const request = parseResolvedLocaleModuleId(id);
        const sharedKeys = id === `\0${localeConfigHintKeysModule}`;
        if (!request && !sharedKeys) {
          return null;
        }
        while (true) {
          const activeCache = catalogCache;
          activeCache.sourceCatalogLoad ??= loadCurrentSourceCatalog(sourceAliases).catch(
            (error: unknown) => {
              activeCache.sourceCatalogLoad = null;
              throw error;
            },
          );
          let sourceCatalogResult: Awaited<ReturnType<typeof loadCurrentSourceCatalog>>;
          try {
            sourceCatalogResult = await activeCache.sourceCatalogLoad;
          } catch (error) {
            if (activeCache !== catalogCache) {
              continue;
            }
            throw error;
          }
          if (activeCache !== catalogCache) {
            continue;
          }
          for (const watchFile of sourceCatalogResult.watchFiles) {
            this.addWatchFile(watchFile);
            buildInputs?.add(watchFile);
          }
          if (!request) {
            return configHintKeysSource(sourceCatalogResult.catalog);
          }
          const memoryPath = path.join(i18nAssetsDir, `${request.locale}.tm.jsonl`);
          if (existsSync(memoryPath)) {
            this.addWatchFile(memoryPath);
            buildInputs?.add(memoryPath);
          }
          let partitionLoad = activeCache.partitionLoads.get(request.locale);
          if (!partitionLoad) {
            partitionLoad = loadControlUiLocaleCatalogPartition(
              request.locale,
              sourceCatalogResult.catalog,
              sourceCatalogResult.startupKeys,
              memoryPath,
            );
            activeCache.partitionLoads.set(request.locale, partitionLoad);
          }
          let partition: ControlUiLocaleCatalogPartition;
          try {
            partition = await partitionLoad;
          } catch (error) {
            if (activeCache !== catalogCache) {
              continue;
            }
            throw error;
          }
          if (activeCache !== catalogCache) {
            continue;
          }
          if (request.namespace === "configHints") {
            return configHintsSource(sourceCatalogResult.catalog, partition.configHints);
          }
          if (request.namespace) {
            return namespaceSource(partition, request.namespace);
          }
          const shareErrorImport =
            "runtimeErrors" in partition.namespaces &&
            controlUiLocaleErrorNamespaces.some(
              (namespace) => namespace !== "runtimeErrors" && namespace in partition.namespaces,
            );
          const namespaceImports = Object.fromEntries(
            Object.keys(partition.namespaces).map((namespace) => [
              namespace,
              `import(${JSON.stringify(`${localeNamespaceModulePrefix}${request.locale}/${namespace}`)})`,
            ]),
          );
          if (building) {
            const sources = Object.keys(partition.namespaces)
              .filter(
                (namespace) =>
                  !shareErrorImport || !controlUiLocaleErrorNamespaces.slice(1).includes(namespace),
              )
              .map((namespace) => {
                const source = namespaceSource(partition, namespace);
                const ownFile =
                  CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES.includes(namespace) ||
                  controlUiLocaleErrorNamespaces.includes(namespace) ||
                  Buffer.byteLength(source) > 3 * 1024;
                // Every locale repeats the same keys, so larger files keep only their strings.
                const keys =
                  ownFile && !controlUiLocaleErrorNamespaces.includes(namespace)
                    ? keyOutline(
                        sourceCatalogResult.catalog,
                        namespace,
                        sourceCatalogResult.startupKeys,
                      )
                    : undefined;
                return {
                  namespace,
                  ownFile,
                  keys,
                  source: keys
                    ? `export default ${catalogValues(keys, partition.namespaces[namespace] ?? {})};`
                    : source,
                };
              });
            const hash = createHash("sha256")
              .update(JSON.stringify(sources))
              .digest("base64url")
              .slice(0, 8);
            const emitKeys = (namespace: string) => {
              const chat = CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES.includes(namespace);
              const name = chat ? "chat" : namespace;
              let ref = activeCache.keyAssets.get(name);
              if (!ref) {
                const members = chat
                  ? sources.filter(
                      (entry) =>
                        entry.keys &&
                        CONTROL_UI_CHAT_LOCALE_PRELOAD_NAMESPACES.includes(entry.namespace),
                    )
                  : sources.filter((entry) => entry.namespace === namespace);
                const source = `export default ${outlineSource(Object.assign({}, ...members.map((entry) => entry.keys)))};`;
                const keysHash = createHash("sha256").update(source).digest("base64url");
                ref = this.emitFile({
                  type: "asset",
                  fileName: `assets/locale-keys-${name}-${keysHash.slice(0, 8)}.js`,
                  source,
                });
                activeCache.keyAssets.set(name, ref);
              }
              return ref;
            };
            const groups: Array<Array<readonly [string, string]>> = [];
            let small: Array<readonly [string, string]> = [];
            let smallBytes = 0;
            for (const { namespace, source, ownFile, keys } of sources) {
              if (ownFile) {
                const name =
                  namespace === "runtimeErrors"
                    ? `locale-errors-${request.locale}`
                    : `locale-namespace-${request.locale}-${namespace}`;
                const ref = this.emitFile({
                  type: "asset",
                  fileName: `assets/${name}-${hash}.js`,
                  source,
                });
                const load = `loadLocaleAsset(import.meta.ROLLUP_FILE_URL_${ref})`;
                namespaceImports[namespace] = keys
                  ? `loadLocaleValues(${JSON.stringify(namespace)}, ${load}, loadLocaleAsset(import.meta.ROLLUP_FILE_URL_${emitKeys(namespace)}))`
                  : load;
                continue;
              }
              const namedSource = namespaceSource(partition, namespace, true);
              const bytes = Buffer.byteLength(namedSource);
              if (smallBytes + bytes > 8 * 1024) {
                groups.push(small);
                small = [];
                smallBytes = 0;
              }
              small.push([namespace, namedSource]);
              smallBytes += bytes;
            }
            if (small.length > 0) {
              groups.push(small);
            }
            for (const group of groups) {
              const namespace = group[0]![0];
              const grouped = group.length > 1;
              const source = grouped
                ? group.map((entry) => entry[1]).join("")
                : namespaceSource(partition, namespace);
              const groupHash = grouped
                ? createHash("sha256").update(source).digest("base64url").slice(0, 8)
                : hash;
              const name = grouped
                ? `locale-namespace-${request.locale}-group`
                : `locale-namespace-${request.locale}-${namespace}`;
              const ref = this.emitFile({
                type: "asset",
                fileName: `assets/${name}-${groupHash}.js`,
                source,
              });
              for (const [member] of group) {
                const load = `loadLocaleAsset(import.meta.ROLLUP_FILE_URL_${ref})`;
                namespaceImports[member] = grouped
                  ? `${load}.then((catalog) => ({ default: catalog.${member} }))`
                  : load;
              }
            }
          }
          const sharedErrorImport = shareErrorImport
            ? `import { getOrCreatePromise } from ${JSON.stringify(path.join(repoRoot, "src/shared/lazy-promise.ts"))};
const pendingErrors = new Map();
const loadRuntimeErrors = () => getOrCreatePromise(pendingErrors, "errors", () => ${namespaceImports.runtimeErrors}, { evictOnSettled: true });`
            : "";
          const loaders = [
            ["configHints", `${localeConfigHintsModulePrefix}${request.locale}`],
            ...Object.keys(partition.namespaces).map((namespace) => [
              namespace,
              `${localeNamespaceModulePrefix}${request.locale}/${namespace}`,
            ]),
          ].map(([namespace, specifier]) => {
            const load = namespaceImports[namespace!] ?? `import(${JSON.stringify(specifier)})`;
            if (shareErrorImport && controlUiLocaleErrorNamespaces.includes(namespace!)) {
              return `${JSON.stringify(namespace)}: ${namespace === "runtimeErrors" ? "loadRuntimeErrors" : `() => loadRuntimeErrors().then((catalog) => ({ default: catalog.${namespace} }))`}`;
            }
            return `${JSON.stringify(namespace)}: () => ${load}`;
          });
          const assetLoader = building
            ? `const loadLocaleAsset = (url) => import(/* @vite-ignore */ url);
const loadLocaleValues = async (name, ...assets) => {
  const [values, keys] = await Promise.all(assets);
  return { default: { [name]: expandCatalog(keys.default[name], values.default) } };
};`
            : "";
          return `import { createLazyLocaleCatalog, expandCatalog } from ${JSON.stringify(lazyCatalogPath)};
${assetLoader}
${sharedErrorImport}
export default createLazyLocaleCatalog(${JSON.stringify(partition.base)}, {${loaders.join(",")}});`;
        }
      },
    },
  };
}
