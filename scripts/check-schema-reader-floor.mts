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
import type { PortDescriptor } from "../src/infra/database-engine/port-types.ts";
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

function readConstant(source: string, name: string, seen = new Set<string>()): number | undefined {
  // Module-private constants (the fresh-store floor) are read the same way as exported ones.
  if (seen.has(name)) {
    throw new Error(`Circular alias for ${name} in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`);
  }
  const pattern = new RegExp(`^(?:export )?const ${name} = ([^;\\n]+);\\s*$`, "gmu");
  const matches = [...source.matchAll(pattern)];
  if (matches.length > 1) {
    throw new Error(`Expected one ${name} declaration in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`);
  }
  const value = matches[0]?.[1]?.trim();
  if (value === undefined) {
    return undefined;
  }
  if (/^\d+$/u.test(value)) {
    return Number(value);
  }
  if (!/^[A-Za-z_$][\w$]*$/u.test(value)) {
    throw new Error(
      `Cannot resolve ${name}: ${value} is not a constant alias in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`,
    );
  }
  const resolved = readConstant(source, value, new Set([...seen, name]));
  if (resolved === undefined) {
    throw new Error(
      `Cannot resolve ${name}: ${value} has no declaration in ${SCHEMA_READER_FLOOR_VERSION_FILE}.`,
    );
  }
  return resolved;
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
    ...(family === "agent" ? [SCHEMA_READER_FLOOR_VERSION_FILE] : []),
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
  const version = readVersion(versions, family);
  const engine = modules.get(SCHEMA_READER_FLOOR_ENGINE_FILES[family])?.[ENGINE_EXPORTS[family]] as
    | Pick<StoreSchema, "minReader" | "postgresMigrations">
    | undefined;
  return {
    version,
    sql,
    ...(family === "agent"
      ? {
          agentReaderFloor: modules.get(SCHEMA_READER_FLOOR_VERSION_FILE)?.agentReaderFloor as
            | FloorSide["agentReaderFloor"]
            | undefined,
          agentReaderFloors: {
            // Releases before these named constants used schema43 and the current writer.
            strict: readConstant(versions, "AGENT_STRICT_READER_FLOOR") ?? 43,
            fresh: readConstant(versions, "AGENT_SCHEMA_READER_FLOOR") ?? version,
          },
          freshPostgresFloor: engine?.minReader,
          migrationSchema: modules.get("src/state/openclaw-agent-schema-history.ts")
            ?.getOpenClawAgentMigrationSchema as ((version: number) => string) | undefined,
        }
      : {}),
    compatibility: pickCompatibilityExports(
      SCHEMA_READER_FLOOR_ALLOWLIST_FILES[family].map((file) => modules.get(file)),
    ),
    postgresSteps: (engine?.postgresMigrations ?? []).map((step) =>
      step.minReader === undefined
        ? { version: step.version, sql: step.sql }
        : { version: step.version, minReader: step.minReader, sql: step.sql },
    ),
  };
}

/** Agent modules the base history evaluates; anything else resolves to head code. */
const BASE_HISTORY_CLOSURE = /^src\/state\/openclaw-(?:agent-[^/]*|schema-versions)\.ts$/u;

function relativeImports(file: string, source: string): string[] {
  return [...source.matchAll(/(?:from|import)\s*\(?\s*"(\.{1,2}\/[^"]+)"/gu)].map((match) =>
    path.posix.join(path.posix.dirname(file), match[1]!).replace(/\.js$/u, ".ts"),
  );
}

/** The base history's own agent schema helpers, so a helper edit cannot shift both sides. */
function baseHistoryClosure(base: string): string[] {
  const found = new Set<string>();
  const pending = ["src/state/openclaw-agent-schema-history.ts"];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const source = found.has(file) ? undefined : gitShow(base, file);
    if (source === undefined) {
      continue;
    }
    found.add(file);
    pending.push(
      ...relativeImports(file, source).filter((target) => BASE_HISTORY_CLOSURE.test(target)),
    );
  }
  return [...found];
}

/** Load the family's base modules; their imports outside these files resolve to head code. */
async function importBaseModules(
  base: string,
  family: SchemaFamily,
  directory: string,
): Promise<Modules> {
  const files = [
    ...new Set([
      ...familyFiles(family),
      // Before the shared floor owner, the agent engine imported its floor helper here.
      ...(family === "agent"
        ? [
            "src/state/openclaw-agent-member-access-schema.ts",
            ...baseHistoryClosure(base),
            // Base steps derive their SQL from the base generated PostgreSQL schema.
            "src/state/postgres-schema.generated/agent-runtime.ts",
            "src/state/postgres-schema.generated/agent-search-runtime.ts",
          ]
        : []),
    ]),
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
            // Released schemas come from the base history, so a rewritten head history cannot agree with itself.
            db.exec(
              seed.version <= base.version
                ? base.migrationSchema!(seed.version)
                : getOpenClawAgentMigrationSchema(seed.version),
            );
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
          const expected = base.agentReaderFloor
            ? base.agentReaderFloor(
                seed.version > 0
                  ? {
                      version: seed.version,
                      ...(seed.minReader === undefined ? {} : { minReader: seed.minReader }),
                    }
                  : undefined,
                headVersion,
              )
            : Math.min(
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

/**
 * The port copies a store's floor only through the guarded owner functions; a descriptor that
 * drops or replaces them would publish the descriptor version, a raise.
 */
export async function checkAgentPortFloorOwners(
  load?: (version: number) => Promise<PortDescriptor>,
): Promise<string[]> {
  const loadDescriptor =
    load ??
    (await import("../src/infra/database-engine/agent-port-descriptor.ts")).loadAgentPortDescriptor;
  const { readAgentPortMinReader, writeAgentSqliteMinReader } =
    await import("../src/infra/database-engine/agent-port-floor.ts");
  const { agentEngineSchema } = await import("../src/state/openclaw-agent-db-engine.ts");
  const messages: string[] = [];
  const versions = new Set([
    agentEngineSchema.version,
    ...(agentEngineSchema.postgresMigrations ?? []).map((step) => step.version - 1),
  ]);
  for (const version of versions) {
    let descriptor: PortDescriptor;
    try {
      descriptor = await loadDescriptor(version);
    } catch {
      // A version the port refuses has no descriptor that could publish a floor.
      continue;
    }
    if (
      descriptor.readMinReader !== readAgentPortMinReader ||
      descriptor.writeSqliteMinReader !== writeAgentSqliteMinReader
    ) {
      messages.push(
        `schema-reader-floor: the agent port descriptor for schema ${version} does not use \`readAgentPortMinReader\` and \`writeAgentSqliteMinReader\` from \`src/infra/database-engine/agent-port-floor.ts\`, so a port could publish the descriptor version as the floor. Reference those two functions. If the change is intended, a maintainer lands this PR by hand.`,
      );
    }
  }
  return messages;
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
    ...(await checkAgentPortFloorOwners()),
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
