import { expect, it, vi } from "vitest";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { readSqliteUserVersion } from "../infra/sqlite-user-version.js";
import { persistAgentSchemaMetadata } from "./openclaw-agent-db-metadata-write.js";
import { finishAgentSchemaMigration } from "./openclaw-agent-db-schema-helpers.js";
import { readExistingAgentSchemaMeta } from "./openclaw-agent-db-schema-read.js";
import { ensureOpenClawAgentSchema } from "./openclaw-agent-db-schema.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import { floorRaisingDatabases } from "./state-upgrade-databases.js";

// A test-only additive step: the next version keeps today's catalog, as an added table would.
const CURRENT = vi.hoisted(() => 45);
const NEXT = CURRENT + 1;
vi.mock("./openclaw-schema-versions.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./openclaw-schema-versions.js")>()),
  OPENCLAW_AGENT_SCHEMA_VERSION: CURRENT + 1,
}));

function seededStore(version: number, minReader?: number) {
  const db = openNodeSqliteDatabase(":memory:");
  db.exec(OPENCLAW_AGENT_SCHEMA_SQL);
  db.exec(`PRAGMA user_version = ${version}`);
  persistAgentSchemaMetadata(db, "main", version, minReader);
  return db;
}

function floorAfterNextStep(version: number, minReader?: number) {
  using db = seededStore(version, minReader);
  finishAgentSchemaMigration(
    db,
    "main",
    "fixture",
    NEXT,
    OPENCLAW_AGENT_SCHEMA_SQL,
    false,
    () => {},
  );
  expect(readSqliteUserVersion(db)).toBe(NEXT);
  const metadata = readExistingAgentSchemaMeta(db);
  return metadata?.minReader ?? metadata?.schemaVersion;
}

it.each([
  { from: 30, floor: undefined, expected: 45 },
  { from: 42, floor: undefined, expected: 45 },
  { from: 43, floor: 43, expected: 43 },
  { from: 44, floor: 43, expected: 43 },
  { from: 44, floor: undefined, expected: 44 },
  { from: CURRENT, floor: undefined, expected: CURRENT },
])(
  "an additive step from v$from (floor $floor) publishes reader floor $expected",
  ({ from, floor, expected }) => {
    expect(floorAfterNextStep(from, floor)).toBe(expected);
  },
);

it("creates a fresh store at the fresh reader floor under an additive step", () => {
  using db = openNodeSqliteDatabase(":memory:");
  ensureOpenClawAgentSchema(db, "main", "fixture", NEXT);
  expect(readSqliteUserVersion(db)).toBe(NEXT);
  expect(readExistingAgentSchemaMeta(db)).toMatchObject({ schemaVersion: NEXT, minReader: 45 });
});

it("needs no rollback image when an additive step keeps every floor", () => {
  const target = (version: number, minReader: number) => ({
    kind: "agent" as const,
    path: `agent-${version}.sqlite`,
    version,
    minReader,
    engine: "sqlite" as const,
  });
  expect(
    floorRaisingDatabases([
      target(43, 43),
      target(44, 44),
      target(CURRENT, 43),
      target(CURRENT, 45),
    ]),
  ).toEqual([]);
  expect(floorRaisingDatabases([target(42, 42)])).toEqual([target(42, 42)]);
});
