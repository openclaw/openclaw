#!/usr/bin/env node
// Fails when a PR raises a store's reader floor or makes a non-additive schema change.
// Usage: pnpm check:schema-reader-floor <base-ref>
// The base is the tested merge commit's first parent in CI; head is the working tree.
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { StoreSchema } from "../src/infra/database-engine/contract.ts";
import { collectSqliteSchemaIssues } from "../src/infra/sqlite-schema-contract.ts";
import { withAgentDatabaseMaintenanceLease } from "../src/state/openclaw-agent-db-maintenance-lease.ts";
import { persistAgentSchemaMetadata } from "../src/state/openclaw-agent-db-metadata-write.ts";
import { ensureOpenClawAgentDatabaseSchema } from "../src/state/openclaw-agent-db-schema.ts";
import { getOpenClawAgentMigrationSchema } from "../src/state/openclaw-agent-schema-history.ts";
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
import { readSqliteSchemaCatalog } from "./lib/sqlite-schema-catalog.mts";
import { classifyValidationPaths } from "./lib/typecheck-inert.mts";

type Modules = Map<string, Record<string, unknown>>;

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const VERSION_NAMES = {
  agent: "OPENCLAW_AGENT_SCHEMA_VERSION",
  state: "OPENCLAW_STATE_SCHEMA_VERSION",
} as const;
const ENGINE_EXPORTS = {
  agent: "agentEngineSchema",
  state: "stateEngineSchema",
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

function readConstant(source: string, name: string): number | undefined {
  // Module-private constants (the fresh-store floor) are read the same way as exported ones.
  const pattern = new RegExp(`^(?:export )?const ${name} = (\\d+);\\s*$`, "gmu");
  const matches = [...source.matchAll(pattern)];
  if (matches.length > 1) {
    throw new Error(`Expected one ${name} declaration in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`);
  }
  return matches[0] ? Number(matches[0][1]) : undefined;
}

function readVersion(source: string, family: SchemaFamily): number {
  const version = readConstant(source, VERSION_NAMES[family]);
  if (version === undefined) {
    throw new Error(`Missing ${VERSION_NAMES[family]} in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`);
  }
  return version;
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
    ...SCHEMA_READER_FLOOR_ALLOWLIST_FILES[family],
    SCHEMA_READER_FLOOR_ENGINE_FILES[family],
    ...SCHEMA_READER_FLOOR_STEP_FILES[family],
    ...(family === "agent"
      ? ["src/state/openclaw-agent-schema-history.ts", "src/state/openclaw-agent-schema.ts"]
      : []),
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
  return {
    version: readVersion(versions, family),
    sql,
    ...(family === "agent"
      ? {
          agentReaderFloors: {
            // Releases before these named constants used schema43 and the current writer.
            strict: readConstant(versions, "AGENT_STRICT_READER_FLOOR") ?? 43,
            fresh:
              readConstant(versions, "AGENT_SCHEMA_READER_FLOOR") ?? readVersion(versions, family),
          },
          migrationSchema: modules.get("src/state/openclaw-agent-schema-history.ts")
            ?.getOpenClawAgentMigrationSchema as ((version: number) => string) | undefined,
        }
      : {}),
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
  const files = [
    ...familyFiles(family),
    // Before the shared floor owner, the agent engine imported its floor helper here.
    ...(family === "agent" ? ["src/state/openclaw-agent-member-access-schema.ts"] : []),
  ];
  // `.mts` keeps the copies ES modules outside the repo's package.json scope.
  const copies = new Map(
    files.map((file) => [file, path.join(directory, file.replace(/\.ts$/u, ".mts"))]),
  );
  const modules: Modules = new Map();
  for (const file of files) {
    const source =
      file === "src/state/openclaw-agent-schema.ts"
        ? `export const OPENCLAW_AGENT_SCHEMA_SQL = ${JSON.stringify(gitShow(base, SCHEMA_READER_FLOOR_SQL_FILES.agent))};`
        : gitShow(base, file);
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

/** Exercise head's real admission path; only the expected policy and reader catalog come from base. */
export async function simulateAgentReaderFloors(base: FloorSide, headVersion: number) {
  const started = performance.now();
  if (!base.agentReaderFloors || !base.migrationSchema) {
    throw new Error("Missing base agent floor policy or historical catalog.");
  }
  const { strict, fresh } = base.agentReaderFloors;
  const seeds = [
    { name: "fresh", version: 0 },
    { name: "base-recorded", version: base.version, minReader: fresh },
    { name: "base-implicit", version: base.version },
    { name: "pre-strict", version: 42 },
    { name: "strict-recorded", version: 43, minReader: 43 },
    { name: "head-predecessor", version: headVersion - 1, minReader: headVersion - 1 },
  ];
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "schema-reader-floor-simulation-"));
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: directory,
    OPENCLAW_CONFIG_PATH: path.join(directory, "openclaw.json"),
  };
  const messages: string[] = [];
  try {
    await withAgentDatabaseMaintenanceLease({ env }, async () => {
      for (const seed of seeds) {
        const pathname = path.join(directory, `${seed.name}.sqlite`);
        const db = new DatabaseSync(pathname);
        try {
          if (seed.version > 0) {
            db.exec(getOpenClawAgentMigrationSchema(seed.version));
            db.exec(`PRAGMA user_version = ${seed.version}`);
            persistAgentSchemaMetadata(db, "main", seed.version, seed.minReader ?? seed.version);
          }
          ensureOpenClawAgentDatabaseSchema(db, {
            agentId: "main",
            path: pathname,
            env,
            register: false,
          });
          const hasFloor = db
            .prepare("SELECT 1 FROM pragma_table_info('schema_meta') WHERE name = 'min_reader'")
            .get();
          const row = db
            .prepare(
              `SELECT schema_version, ${hasFloor ? "min_reader" : "NULL AS min_reader"} FROM schema_meta WHERE meta_key = 'primary'`,
            )
            .get() as { schema_version: number; min_reader: number | null };
          const floor = row.min_reader ?? row.schema_version;
          const expected = Math.min(
            headVersion,
            Math.max(seed.version >= 43 ? (seed.minReader ?? seed.version) : fresh, strict),
          );
          if (row.schema_version !== headVersion || floor !== expected) {
            messages.push(
              `schema-reader-floor: agent SQLite simulation (${seed.name}) publishes schema ${row.schema_version}, floor ${floor}; expected schema ${headVersion}, floor ${expected} under the base reader-floor policy.`,
            );
          }
          using reader = new DatabaseSync(":memory:");
          reader.exec(base.migrationSchema!(floor));
          const issues = collectSqliteSchemaIssues(
            db,
            readSqliteSchemaCatalog(reader),
            base.compatibility.AGENT_SCHEMA_COMPATIBILITY,
          );
          if (issues.length > 0) {
            messages.push(
              `schema-reader-floor: agent SQLite simulation (${seed.name}) fails the base classifier at published floor ${floor}: ${issues.map((issue) => issue.message).join("; ")}.`,
            );
          }
        } catch (error) {
          messages.push(
            `schema-reader-floor: agent SQLite simulation (${seed.name}) failed: ${error instanceof Error ? error.message : String(error)}.`,
          );
        } finally {
          db.close();
        }
      }
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  return { messages, seconds: (performance.now() - started) / 1000 };
}

async function main() {
  const base = process.argv[2];
  if (!base) {
    throw new Error("Usage: pnpm check:schema-reader-floor <base-ref>");
  }
  const started = performance.now();
  const { remaining: changedGuardFiles } = classifyValidationPaths(
    base,
    SCHEMA_READER_FLOOR_GUARD_FILES,
    "src/state/openclaw-agent-db-schema-helpers.ts",
    repoRoot,
  );
  const baseSides = await readBaseFloorSides(base);
  const headSides = await readHeadFloorSides();
  const simulation = await simulateAgentReaderFloors(baseSides.agent, headSides.agent.version);
  console.log(`schema-reader-floor: agent SQLite simulation (${simulation.seconds.toFixed(3)}s).`);
  const messages = [
    ...evaluateSchemaReaderFloor({ base: baseSides, head: headSides, changedGuardFiles }),
    ...simulation.messages,
  ];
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
