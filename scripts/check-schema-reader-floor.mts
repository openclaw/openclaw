#!/usr/bin/env node
// Fails when a PR raises a store's reader floor or makes a non-additive schema change.
// Usage: pnpm check:schema-reader-floor <base-ref>
// The base is the tested merge commit's first parent in CI; head is the working tree.
import childProcess from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDirectRunUrl } from "./lib/direct-run.mjs";
import { isRecord } from "./lib/record-shared.mjs";
import {
  evaluateSchemaReaderFloor,
  SCHEMA_READER_FLOOR_ALLOWLIST_FILES,
  SCHEMA_READER_FLOOR_GUARD_FILES,
  type CompatibilityExports,
  type FloorSide,
  type SchemaFamily,
} from "./lib/schema-reader-floor.mts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SQL_FILES = {
  agent: "src/state/openclaw-agent-schema.sql",
  state: "src/state/openclaw-state-schema.sql",
} as const;
const VERSION_FILE = "src/state/openclaw-schema-versions.ts";
const VERSION_NAMES = {
  agent: "OPENCLAW_AGENT_SCHEMA_VERSION",
  state: "OPENCLAW_STATE_SCHEMA_VERSION",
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
    throw new Error(`Expected one ${VERSION_NAMES[family]} declaration in ${VERSION_FILE}.`);
  }
  return Number(match[1]);
}

function pickCompatibilityExports(
  modules: readonly Record<string, unknown>[],
): CompatibilityExports {
  const picked: Record<string, CompatibilityExports[string]> = {};
  for (const module of modules) {
    for (const [name, value] of Object.entries(module)) {
      if (isRecord(value) && COMPATIBILITY_KEYS.some((key) => key in value)) {
        picked[name] = value;
      }
    }
  }
  return picked;
}

/** Load the base allowlist modules; their imports outside the allowlist resolve to head code. */
async function importBaseAllowlists(
  base: string,
  family: SchemaFamily,
  directory: string,
): Promise<CompatibilityExports> {
  const files: readonly string[] = SCHEMA_READER_FLOOR_ALLOWLIST_FILES[family];
  // `.mts` keeps the copies ES modules outside the repo's package.json scope.
  const copies = new Map(
    files.map((file) => [file, path.join(directory, file.replace(/\.ts$/u, ".mts"))]),
  );
  const modules: Record<string, unknown>[] = [];
  for (const file of files) {
    const source = gitShow(base, file);
    if (source === undefined) {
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
  for (const copy of copies.values()) {
    if (fs.existsSync(copy)) {
      modules.push(await import(pathToFileURL(copy).href));
    }
  }
  return pickCompatibilityExports(modules);
}

export async function readHeadFloorSides() {
  const [agentEngine, stateEngine, ...allowlists] = await Promise.all([
    import("../src/state/openclaw-agent-db-engine.ts"),
    import("../src/state/openclaw-state-db-engine.ts"),
    ...[
      ...SCHEMA_READER_FLOOR_ALLOWLIST_FILES.agent,
      ...SCHEMA_READER_FLOOR_ALLOWLIST_FILES.state,
    ].map((file) => import(pathToFileURL(path.join(repoRoot, file)).href)),
  ]);
  const versions = fs.readFileSync(path.join(repoRoot, VERSION_FILE), "utf8");
  const agentModules = allowlists.slice(0, SCHEMA_READER_FLOOR_ALLOWLIST_FILES.agent.length);
  const stateModules = allowlists.slice(SCHEMA_READER_FLOOR_ALLOWLIST_FILES.agent.length);
  const side = (
    family: SchemaFamily,
    modules: Record<string, unknown>[],
    schema: typeof agentEngine.agentEngineSchema,
  ) => ({
    version: readVersion(versions, family),
    sql: fs.readFileSync(path.join(repoRoot, SQL_FILES[family]), "utf8"),
    compatibility: pickCompatibilityExports(modules),
    postgresSteps: (schema.postgresMigrations ?? []).map(({ version, minReader }) =>
      minReader === undefined ? { version } : { version, minReader },
    ),
  });
  return {
    agent: side("agent", agentModules, agentEngine.agentEngineSchema),
    state: side("state", stateModules, stateEngine.stateEngineSchema),
  };
}

async function readBaseFloorSides(base: string): Promise<Record<SchemaFamily, FloorSide>> {
  const versions = gitShow(base, VERSION_FILE);
  if (versions === undefined) {
    throw new Error(`Cannot read ${VERSION_FILE} at ${base}.`);
  }
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "schema-reader-floor-"));
  try {
    const side = async (family: SchemaFamily): Promise<FloorSide> => ({
      version: readVersion(versions, family),
      sql: gitShow(base, SQL_FILES[family]) ?? "",
      compatibility: await importBaseAllowlists(base, family, directory),
    });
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
  const messages = evaluateSchemaReaderFloor({
    base: await readBaseFloorSides(base),
    head: await readHeadFloorSides(),
    changedGuardFiles,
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
