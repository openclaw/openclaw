import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { afterEach, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import { installDistArtifactScripts } from "./dist-artifact-fixture.js";
import { fixtureFiles } from "./script-fixture-files.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

it("preserves colored SQL guard diagnostics across forward aliases and context-free constructors", () => {
  const root = tempDirs.make("kysely-guardrails-");
  fs.mkdirSync(path.join(root, ".git"));
  installDistArtifactScripts(root, ["check-kysely-guardrails.mts"]);
  fs.writeFileSync(path.join(root, "package.json"), '{"type":"module"}\n');
  const { write } = fixtureFiles(root);
  const violations = {
    "src/constructors.ts": [
      'function nested() { return new Late("first"); }',
      'new namespace.DatabaseSync("second");',
      "const { DatabaseSync: Late } = adapter;",
      'new Late("third");',
      'new namespace.Databa\\u0073eSync("fourth");',
    ].join("\n"),
    "src/imported.ts": [
      'import { DatabaseSync as Renamed } from "node:sqlite";',
      'new Renamed("memory");',
      'db.exec("SELECT 1");',
    ].join("\n"),
    "src/persisted.sqlite.ts": "const value = row.status as RecordStatus;",
    "src/shared-state.ts": [
      'import { openOpenClawStateDatabase } from "./openclaw-state-db.js";',
      "const { db } = openOpenClawStateDatabase();",
      'db.exec("SELECT 1");',
      'db.prepare("SELECT 1");',
    ].join("\n"),
    "src/escaped-import.ts": ['import { sql } from "kys\\x65ly";', "sql<number>`SELECT 1`;"].join(
      "\n",
    ),
    "src/escaped-constructor.ts": [
      'const { "Databa\\x73eSync": Native } = adapter;',
      'new Native("memory");',
    ].join("\n"),
    "src/queries.ts": [
      'import { sql as query, CompiledQuery as Compiled } from "kysely";',
      "query<number>`SELECT 1`;",
      'query.ref("id");',
      "query.dynamic;",
      'Compiled.raw("SELECT 1");',
      'import { executeSqliteQuerySync as run } from "./kysely-sync.js";',
      "run<{ id: string }>(db, query);",
    ].join("\n"),
    "src/transcripts.ts": [
      'import type { DB as Agent } from "../state/openclaw-agent-db.generated.js";',
      'import { getNodeSqliteKysely as open } from "./kysely-sync.js";',
      'type Narrow = Pick<Agent, "session_nodes"> & { extra: Agent["session_windows"] };',
      'type Wide = Pick<Agent, "session_nodes"> & Transcript;',
      'type Transcript = Pick<Agent, "transcript_events">;',
      "open<Narrow>(connection);",
      "open<Wide>(connection);",
      "open<Agent>(connection);",
      "queries.getNodeSqliteKysely<Omit<Agent, 'schema_meta'>>(connection);",
      'const text = `SELECT seq FROM "transcript_event_identities" WHERE ${where}`;',
      "/* transcript-allow-stored-rows: fixture */ open<Agent>(connection);",
    ].join("\n"),
    "extensions/sample/raw.ts": 'new adapter.DatabaseSync("memory");',
    "extensions/sample/escaped.ts": 'new adapter.Databa\\u{73}eSync("memory");',
    "packages/sample/raw.ts": [
      'new Later("memory");',
      "const { DatabaseSync: Later } = adapter;",
    ].join("\n"),
  };
  for (const [file, source] of Object.entries(violations)) {
    write(file, source);
  }
  for (const [file, source] of Object.entries({
    "src/neutral.ts": 'new Date(); db.exec("SELECT 1");',
    "src/allowed.test.ts": 'new adapter.DatabaseSync("memory");',
    "src/infra/node-sqlite.ts": 'new adapter.DatabaseSync("memory");',
    "extensions/sample/allowed.test.ts": 'new adapter.DatabaseSync("memory");',
  })) {
    write(file, source);
  }
  const run = () =>
    spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "scripts/check-kysely-guardrails.mts"],
      { cwd: root, encoding: "utf8", env: { ...process.env, FORCE_COLOR: "1" } },
    );
  const failed = run();
  expect(failed.status, failed.stdout + failed.stderr).toBe(1);
  const stderr = stripVTControlCharacters(failed.stderr);
  const diagnostics = stderr.split("\n").filter((line) => line.startsWith("- "));
  const linesByFile: Record<string, number[]> = {};
  for (const diagnostic of diagnostics) {
    const location = /^- (.+):(\d+): /u.exec(diagnostic);
    expect(location, diagnostic).not.toBeNull();
    (linesByFile[location![1]!] ??= []).push(Number(location![2]));
  }
  expect(linesByFile, stderr).toEqual({
    "src/imported.ts": [3, 2],
    "src/escaped-import.ts": [2],
    "src/persisted.sqlite.ts": [1],
    "src/queries.ts": [2, 3, 4, 5, 7],
    "src/shared-state.ts": [3, 4],
    "src/transcripts.ts": [7, 8, 9, 10],
    "src/constructors.ts": [1, 2, 4, 5],
    "src/escaped-constructor.ts": [2],
    "extensions/sample/escaped.ts": [1],
    "extensions/sample/raw.ts": [1],
    "packages/sample/raw.ts": [1],
  });
  expect(
    diagnostics.slice(14).every((line) => line.endsWith("must use openNodeSqliteDatabase")),
  ).toBe(true);
  for (const file of Object.keys(violations)) {
    write(file, "export {};\n");
  }
  const passed = run();
  expect(passed.status, passed.stdout + passed.stderr).toBe(0);
  expect(passed.stdout.trim()).toBe("Kysely guardrails OK");
});
