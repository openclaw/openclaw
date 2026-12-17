import fs from "node:fs";
import path from "node:path";
import type { TsdownPlugin } from "tsdown";
import { directoryIdFilter } from "./rolldown-id-filter.mts";

const schemaAssetDirectory = "src/state/postgres-schema.generated";
const sqliteCatalogJsonPattern = /^sqlite-[a-z-]+-catalogs\.json$/u;
const postgresCatalogJsonPattern = /^postgres-(?:state|agent)-catalog\.json$/u;
const schemaModuleBasenamePattern = /(?:sqlite-[a-z-]+-catalogs|(?:agent-)?runtime)\.ts/u;
const schemaModuleExactPattern = /^(?:sqlite-[a-z-]+-catalogs|(?:agent-)?runtime)\.ts$/u;
const schemaAssetRequirePattern =
  /createRequire\(\s*import\.meta\.url\s*\)\(\s*["']\.\/((?:sqlite-[\w-]+-catalogs|postgres-(?:state|agent)-catalog)\.json)["']\s*,?\s*\)/gu;

function resolveSchemaAssetInputs(pattern: RegExp, rootDir = process.cwd()): string[] {
  const directory = fs.realpathSync(path.resolve(rootDir, schemaAssetDirectory));
  return fs
    .readdirSync(directory)
    .filter((name) => pattern.test(name))
    .toSorted()
    .map((name) => path.join(directory, name));
}

export function resolveSqliteSchemaAssetInputs(rootDir = process.cwd()): string[] {
  return resolveSchemaAssetInputs(sqliteCatalogJsonPattern, rootDir);
}

export function resolvePostgresSchemaAssetInputs(rootDir = process.cwd()): string[] {
  return resolveSchemaAssetInputs(postgresCatalogJsonPattern, rootDir);
}

export function createSqliteSchemaAssetsPlugin(
  rootDir = process.cwd(),
  recordInput?: (file: string) => void,
  options: { workerChunks?: boolean } = {},
): TsdownPlugin {
  const directory = fs.realpathSync(path.resolve(rootDir, schemaAssetDirectory));
  return {
    name: "openclaw:sqlite-schema-assets",
    transform: {
      filter: directoryIdFilter(directory, schemaModuleBasenamePattern),
      handler(code, id) {
        if (
          path.dirname(path.normalize(id)) !== directory ||
          !schemaModuleExactPattern.test(path.basename(id))
        ) {
          return undefined;
        }
        const transformed = code.replace(schemaAssetRequirePattern, (_reference, name: string) => {
          const source = path.join(directory, name);
          recordInput?.(source);
          this.addWatchFile(source);
          const json = fs.readFileSync(source, "utf8");
          const assetDir = name.startsWith("postgres-")
            ? "assets/postgres-schema"
            : "assets/sqlite-schema";
          const asset = this.emitFile({
            type: "asset",
            fileName: options.workerChunks
              ? `worker/worker-chunk-${name.replace(/\.json$/u, ".mjs")}`
              : `${assetDir}/${name}`,
            source: options.workerChunks ? `export default ${JSON.stringify(json)};\n` : json,
          });
          const load = `createRequire(import.meta.url)(sqliteCatalogFileURLToPath(import.meta.ROLLUP_FILE_URL_${asset}))`;
          return options.workerChunks ? `JSON.parse(${load}.default)` : load;
        });
        return {
          code:
            transformed !== code
              ? `import { fileURLToPath as sqliteCatalogFileURLToPath } from "node:url";\n${transformed}`
              : transformed,
          map: null,
        };
      },
    },
  };
}
