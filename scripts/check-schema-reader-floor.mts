#!/usr/bin/env node
// Fails when a PR raises a store's reader floor or makes a non-additive schema change.
// Usage: pnpm check:schema-reader-floor <base-ref>
// The base is the tested merge commit's first parent in CI; head is the working tree.
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { StoreSchema } from "../src/infra/database-engine/contract.ts";
import type { PostgresCatalogFact } from "../src/infra/database-engine/postgres-catalog.ts";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { isRecord } from "./lib/record-shared.mjs";
import {
  SCHEMA_READER_FLOOR_ALLOWLIST_FILES,
  SCHEMA_READER_FLOOR_ENGINE_FILES,
  SCHEMA_READER_FLOOR_GUARD_FILES,
  SCHEMA_READER_FLOOR_SQL_FILES,
  SCHEMA_READER_FLOOR_STEP_FILES,
  SCHEMA_READER_FLOOR_VERSION_FILE,
} from "./lib/schema-reader-floor-files.mjs";
import {
  evaluateSchemaReaderFloor,
  type CompatibilityExports,
  type FloorSide,
  type SchemaFamily,
} from "./lib/schema-reader-floor.mts";

type Modules = Map<string, Record<string, unknown>>;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const POSTGRES_CATALOG_DIR = "src/state/postgres-schema.generated";
const VERSION_NAMES = {
  agent: "OPENCLAW_AGENT_SCHEMA_VERSION",
  state: "OPENCLAW_STATE_SCHEMA_VERSION",
} as const;
const ENGINE_EXPORTS = {
  agent: "agentEngineSchema",
  state: "stateEngineSchema",
} as const;
const POSTGRES_RUNTIMES = {
  agent: { file: `${POSTGRES_CATALOG_DIR}/agent-runtime.ts`, name: "agentPostgresRuntime" },
  state: { file: `${POSTGRES_CATALOG_DIR}/runtime.ts`, name: "statePostgresRuntime" },
} as const;
const COMPATIBILITY_KEYS = [
  "allowCompatibleAdditiveColumns",
  "allowedColumnDefinitions",
  "allowedMissingColumns",
  "allowedMissingIndexes",
  "allowedMissingTables",
  "excludedIndexes",
  "excludedTables",
];

function gitShow(ref: string, file: string): string | undefined {
  const result = childProcess.spawnSync("git", ["show", `${ref}:${file}`], {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return result.status === 0 ? result.stdout : undefined;
}

function readVersion(source: string, family: SchemaFamily): number {
  const pattern = new RegExp(`^export const ${VERSION_NAMES[family]} = (\\d+);\\s*$`, "gmu");
  const [match, ...rest] = source.matchAll(pattern);
  if (!match || rest.length > 0) {
    throw new Error(
      `Expected one ${VERSION_NAMES[family]} declaration in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`,
    );
  }
  return Number(match[1]);
}

function pickCompatibilityExports(
  modules: readonly (Record<string, unknown> | undefined)[],
): CompatibilityExports {
  const picked: Record<string, CompatibilityExports[string]> = {};
  for (const module of modules) {
    for (const [name, value] of Object.entries(module ?? {})) {
      if (isRecord(value) && COMPATIBILITY_KEYS.some((key) => key in value)) {
        picked[name] = value;
      }
    }
  }
  return picked;
}

function familyFiles(family: SchemaFamily): string[] {
  return [
    POSTGRES_RUNTIMES[family].file,
    ...SCHEMA_READER_FLOOR_ALLOWLIST_FILES[family],
    SCHEMA_READER_FLOOR_ENGINE_FILES[family],
    ...SCHEMA_READER_FLOOR_STEP_FILES[family],
  ];
}

function floorSide(
  family: SchemaFamily,
  versions: string,
  sql: string,
  modules: Modules,
): FloorSide {
  const engine = modules.get(SCHEMA_READER_FLOOR_ENGINE_FILES[family])?.[ENGINE_EXPORTS[family]] as
    | Pick<StoreSchema, "postgresMigrations">
    | undefined;
  const runtime = modules.get(POSTGRES_RUNTIMES[family].file)?.[POSTGRES_RUNTIMES[family].name] as
    | { expectedCatalog: readonly PostgresCatalogFact[] }
    | undefined;
  return {
    version: readVersion(versions, family),
    sql,
    postgresCatalog: runtime?.expectedCatalog ?? [],
    compatibility: pickCompatibilityExports(
      SCHEMA_READER_FLOOR_ALLOWLIST_FILES[family].map((file) => modules.get(file)),
    ),
    postgresSteps: (engine?.postgresMigrations ?? []).map(({ version, minReader }) =>
      minReader === undefined ? { version } : { version, minReader },
    ),
  };
}

/** Load the family's base modules; their imports outside these files resolve to head code. */
async function importBaseModules(
  base: string,
  family: SchemaFamily,
  directory: string,
): Promise<Modules> {
  const files = familyFiles(family);
  // `.mts` keeps the copies ES modules outside the repo's package.json scope.
  const copies = new Map(
    files.map((file) => [file, path.join(directory, file.replace(/\.ts$/u, ".mts"))]),
  );
  const modules: Modules = new Map();
  for (const file of files) {
    const source = gitShow(base, file);
    if (source === undefined) {
      copies.delete(file);
      continue;
    }
    const rewritten = source.replace(
      /((?:from|import)\s*\(?\s*)"(\.{1,2}\/[^"]+)"/gu,
      (_match, lead: string, specifier: string) => {
        const target = path.posix.join(path.posix.dirname(file), specifier);
        const typescript = target.replace(/\.js$/u, ".ts");
        const resolved =
          copies.get(typescript) ??
          path.join(repoRoot, fs.existsSync(path.join(repoRoot, target)) ? target : typescript);
        return `${lead}"${pathToFileURL(resolved).href}"`;
      },
    );
    const copy = copies.get(file)!;
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.writeFileSync(copy, rewritten);
  }
  for (const [file, copy] of copies) {
    modules.set(file, await import(pathToFileURL(copy).href));
  }
  return modules;
}

export async function readHeadFloorSides(): Promise<Record<SchemaFamily, FloorSide>> {
  const versions = fs.readFileSync(path.join(repoRoot, SCHEMA_READER_FLOOR_VERSION_FILE), "utf8");
  const side = async (family: SchemaFamily) => {
    const files = familyFiles(family);
    const loaded = await Promise.all(
      files.map((file) => import(pathToFileURL(path.join(repoRoot, file)).href)),
    );
    const sql = fs.readFileSync(path.join(repoRoot, SCHEMA_READER_FLOOR_SQL_FILES[family]), "utf8");
    return floorSide(family, versions, sql, new Map(files.map((file, i) => [file, loaded[i]])));
  };
  return { agent: await side("agent"), state: await side("state") };
}

async function readBaseFloorSides(base: string): Promise<Record<SchemaFamily, FloorSide>> {
  const versions = gitShow(base, SCHEMA_READER_FLOOR_VERSION_FILE);
  if (versions === undefined) {
    throw new Error(`Cannot read ${SCHEMA_READER_FLOOR_VERSION_FILE} at ${base}.`);
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "schema-reader-floor-"));
  try {
    const side = async (family: SchemaFamily) =>
      floorSide(
        family,
        versions,
        gitShow(base, SCHEMA_READER_FLOOR_SQL_FILES[family]) ?? "",
        await importBaseModules(base, family, directory),
      );
    return { agent: await side("agent"), state: await side("state") };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

async function main() {
  const base = process.argv[2];
  if (!base) {
    throw new Error("Usage: pnpm check:schema-reader-floor <base-ref>");
  }
  const started = performance.now();
  const changedGuardFiles = SCHEMA_READER_FLOOR_GUARD_FILES.filter((file) => {
    const before = gitShow(base, file);
    return before !== undefined && before !== fs.readFileSync(path.join(repoRoot, file), "utf8");
  });
  const changedPostgresCatalogFiles = childProcess
    .spawnSync("git", ["diff", "--name-only", base, "--", POSTGRES_CATALOG_DIR], {
      cwd: repoRoot,
      encoding: "utf8",
    })
    .stdout.split("\n")
    .filter(Boolean);
  const messages = evaluateSchemaReaderFloor({
    base: await readBaseFloorSides(base),
    head: await readHeadFloorSides(),
    changedGuardFiles,
    changedPostgresCatalogFiles,
  });
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  if (messages.length === 0) {
    console.log(`schema-reader-floor: every store keeps its reader floor (${seconds}s).`);
    return;
  }
  for (const message of messages) {
    console.error(`::error title=schema-reader-floor::${message}`);
  }
  console.error(`schema-reader-floor: ${messages.length} finding(s) (${seconds}s).`);
  process.exitCode = 1;
}

if (isDirectRunUrl(process.argv[1], import.meta.url)) {
  await main();
}
