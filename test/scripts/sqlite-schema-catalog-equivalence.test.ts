import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vitest";
import { buildMemoryStorageSchema } from "../../packages/memory-host-sdk/src/host/memory-schema-base.js";
import { readSqliteSchemaCatalog as readNativeCatalog } from "../../scripts/lib/sqlite-schema-catalog.mts";
import { listSqliteSchemaInputs } from "../../scripts/lib/sqlite-schema-inputs.mts";
import { DAEMON_RUNTIME_PIN_SCHEMA_SQL } from "../../src/daemon/runtime-pin-schema.js";
import {
  collectSqliteSchemaIssues,
  createSqliteTableContractReader,
} from "../../src/infra/sqlite-schema-contract.js";
import {
  canonicalSqliteTable,
  fingerprintSqliteSchemaCatalog,
} from "../../src/infra/sqlite-schema-fingerprint.js";
import { extractSqliteTableSchema } from "../../src/infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../src/state/openclaw-agent-db-contract.js";
import {
  AGENT_SCHEMA_BEFORE_COLD_CLEANUP_MARKS,
  AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX,
  AGENT_SCHEMA_BEFORE_TRANSCRIPT_REPORT_RUNS,
  getOpenClawAgentMigrationSchema,
} from "../../src/state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../src/state/openclaw-agent-schema.js";
import { withLegacyWorkspaceBootstrapDeferred } from "../../src/state/openclaw-state-db-schema-v40-lazy-additions.js";
import { withLegacyWorkerProvisionSource } from "../../src/state/openclaw-state-db-schema-v40-worker-provision-source.js";
import {
  getOpenClawStateRuntimeSchema,
  getOpenClawStatePredecessorSchema,
} from "../../src/state/openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "../../src/state/openclaw-state-schema.js";
import {
  readSqliteAgentCatalog,
  readSqliteAgentFingerprint,
} from "../../src/state/postgres-schema.generated/sqlite-agent-catalogs.js";
import {
  readGeneratedSqliteCatalog,
  readGeneratedSqliteFingerprint,
} from "../../src/state/postgres-schema.generated/sqlite-catalogs.js";
import {
  readSqliteStateCatalog,
  readSqliteStateFingerprint,
} from "../../src/state/postgres-schema.generated/sqlite-state-catalogs.js";

const inputs = listSqliteSchemaInputs();
const distinctInputs = [...new Map(inputs.map((input) => [input.sql, input])).values()];
function createDatabase(allowExtension = false) {
  const database = new DatabaseSync(":memory:", { allowExtension });
  onTestFinished(() => database.close());
  return database;
}

function expectHistoricalStateCatalog(hash: string, sql: string): void {
  const current = readGeneratedSqliteFingerprint(sql);
  expect(current).toBeDefined();
  expect(readSqliteStateFingerprint(hash)?.fingerprint).toBe(current?.fingerprint);
  expect(readSqliteStateCatalog(hash)).toEqual(readGeneratedSqliteCatalog(sql));
}

describe("generated SQLite schema catalogs", () => {
  it.each(distinctInputs)(
    "matches native catalog facts and admission for $id",
    async ({ sql, prepare }) => {
      const database = createDatabase(true);
      await prepare?.(database);
      database.exec(sql);
      const generated = readGeneratedSqliteCatalog(sql);
      const fingerprint = readGeneratedSqliteFingerprint(sql);
      const nativeCatalog = readNativeCatalog(database);
      expect(generated).toEqual({
        ...nativeCatalog,
        tables: nativeCatalog.tables.map(canonicalSqliteTable),
      });
      expect(
        createSqliteTableContractReader(database).readCatalog(
          nativeCatalog.views.map((view) => view.name),
          nativeCatalog.tables.map((table) => table.name),
        ),
      ).toEqual(nativeCatalog);
      expect(fingerprintSqliteSchemaCatalog(nativeCatalog)).toBe(fingerprint?.fingerprint);
      expect(collectSqliteSchemaIssues(database, sql)).toEqual([]);
    },
  );

  it("keeps the FTS5 fingerprint stable across SQLite versions without hiding visible column drift", () => {
    const database = createDatabase();
    database.exec("CREATE VIRTUAL TABLE search USING fts5(body)");
    const fingerprint = (name: string, type: string) => {
      const catalog = readNativeCatalog(database);
      const column = catalog.tables
        .find((table) => table.name === "search")
        ?.columns.find((entry) => entry.name === name);
      if (!column) {
        throw new Error(`Missing FTS5 column ${name}`);
      }
      Object.assign(column, { type });
      return fingerprintSqliteSchemaCatalog(catalog);
    };
    expect(fingerprint("search", "BLOB")).toBe(fingerprint("search", ""));
    expect(fingerprint("body", "BLOB")).not.toBe(fingerprint("body", ""));
  });

  it("covers expected definitions for fresh stores and every supported upgrade start", () => {
    const registeredSql = new Set(inputs.map(({ sql }) => sql));
    const expected = [
      OPENCLAW_STATE_SCHEMA_SQL,
      OPENCLAW_AGENT_SCHEMA_SQL,
      DAEMON_RUNTIME_PIN_SCHEMA_SQL,
    ];
    for (let version = 1; version <= OPENCLAW_AGENT_SCHEMA_VERSION; version += 1) {
      expected.push(getOpenClawAgentMigrationSchema(version));
    }
    for (const includeVersionLazyAdditiveTables of [false, true]) {
      for (const includeAgentDeletionJournal of [false, true]) {
        expected.push(
          getOpenClawStateRuntimeSchema({
            includeVersionLazyAdditiveTables,
            includeAgentDeletionJournal,
          }),
        );
      }
    }

    for (const sql of expected) {
      expect(registeredSql.has(sql)).toBe(true);
      expect(readGeneratedSqliteFingerprint(sql)).toBeDefined();
    }
  });

  it.each([
    ["full", "df594c58841a6f289f32aab3f0ff5c0d20f3be8f600a21271f08e7ed21e0cce2"],
    ["runtime 0/0", "42740e063461d52643265d479219da2387ab3fa5e5cc81b4d6246f9aa0d635db"],
    ["runtime 0/1", "5b971c4a36389f5654e0ef2b717fa98d2021f93c0d83871c3a8473a98ac80eb4"],
    ["runtime 1/0", "537b715e8837d0ad7ba5c85a331e69c24f2d4e3594d5b2ce84dffd909f000242"],
    ["runtime 1/1", "df787440d666b59909bf906a96936af7f802c1e747e5928f8863de00aea0b9c1"],
  ])("serves the pre-Workshop-activity %s catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  it.each([
    ["full", "67f44246fa105b4fd3b35c746c90a45cfeb25a2c42267b3167f653249c79d698"],
    ["runtime 0/0", "e6d30202c860978255f4bbf626fbe7e3faf153aa8265209337f96df157283cb0"],
    ["runtime 0/1", "f2e053ad7604ae15e5a34978176ec85d2518032642cce0f2a47d5a669d88caf4"],
    ["runtime 1/0", "70d4911da3a20eea5722d511ecba901aa2b2038fe796e1a08a70526746823ac2"],
    ["runtime 1/1", "bc824158b3f37196bed2b9fdff4845fb8d2f975fd7aff836e48280515dcfe1ec"],
  ])("serves the pre-session-inbox %s catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  it("keeps the pre-report-runs agent catalog readable after a build swap", () => {
    const hash = "19232ec32be2dd5f5b891fa589ce57e969a50b2e38f1a62dfb2a330576a3e9da";
    const preRuns = readGeneratedSqliteFingerprint(AGENT_SCHEMA_BEFORE_TRANSCRIPT_REPORT_RUNS);
    expect(preRuns).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preRuns?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(
      readGeneratedSqliteCatalog(AGENT_SCHEMA_BEFORE_TRANSCRIPT_REPORT_RUNS),
    );
  });

  it("keeps the pre-cleanup-marks agent catalog readable after a build swap", () => {
    const hash = "17c181664b539d35b50016dc2b1ffd8ec42a163ca32de3e58728dc7b5f6ca6ff";
    const preMarks = readGeneratedSqliteFingerprint(AGENT_SCHEMA_BEFORE_COLD_CLEANUP_MARKS);
    expect(preMarks).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preMarks?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(
      readGeneratedSqliteCatalog(AGENT_SCHEMA_BEFORE_COLD_CLEANUP_MARKS),
    );
  });

  it("keeps the pre-cleanup agent catalog readable after a build swap", () => {
    const hash = "c4271ef24258ea0af60ecb090554a6f2c58b3ac00ae648e0a7273f9ba080341e";
    const preIndex = readGeneratedSqliteFingerprint(AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX);
    expect(preIndex).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preIndex?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(
      readGeneratedSqliteCatalog(AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX),
    );
  });

  it("keeps predecessor schemas free of objects introduced after their version", () => {
    const predecessor41 = getOpenClawStatePredecessorSchema(41);
    expectHistoricalStateCatalog(
      "f410ba904b7af3414751f66fa320d9263f708b0eedeecb4cf1f49fa73ef67022",
      predecessor41,
    );
    const predecessor40 = getOpenClawStatePredecessorSchema(40);
    expect(predecessor40).not.toContain("requested_by_profile_id");
    expectHistoricalStateCatalog(
      "fcbb00212b86de19fc5fa0f04654883e4714871ea6417f63645a97c1c9e9457f",
      predecessor40,
    );
    const predecessor39 = getOpenClawStatePredecessorSchema(39);
    expect(predecessor39).not.toContain(
      "CREATE TABLE IF NOT EXISTS device_pairing_browser_requests",
    );
    expect(predecessor39).not.toContain("bootstrap_deferred");
    expect(readGeneratedSqliteFingerprint(predecessor39)).toBeDefined();
    expect(readGeneratedSqliteCatalog(predecessor39)).toBeDefined();
  });

  it.each([
    [false, false, "40222aeec53b8897045719a8d38a4b0658ffd1d21d4fd0fef11458c48ed5625b"],
    [false, true, "5ed7c4627eed8b68ddfcf5b4ffbd98c2085cc17c1ab55a1d69f07aee108f202d"],
    [true, false, "41b7ccaf89f2ce0b2e8898c714693b62ccdeba93e7eea48612a2783d77a97f28"],
    [true, true, "126f5f0137d7c19fb0907ad7f763a83d4b675d38190526623081dff1dad6ab99"],
  ] as const)("retains the pre-browser-request runtime projection %s/%s", (lazy, journal, hash) => {
    const options = {
      includeVersionLazyAdditiveTables: lazy,
      includeAgentDeletionJournal: journal,
    };
    const current = getOpenClawStateRuntimeSchema(options);
    const historical = getOpenClawStateRuntimeSchema(
      options,
      getOpenClawStatePredecessorSchema(39),
    );
    expectHistoricalStateCatalog(hash, historical);
    expect(getOpenClawStateRuntimeSchema(options)).toBe(current);
  });

  it.each([
    [undefined, "f32dcffad8239a4de64de63074202b82a2a8b8671148ade2a5bf66a296a24c94"],
    [[false, false], "1e2662ff71a59cc056f70d661bddb4c6c0e86b36c4151490343ffd787b15891a"],
    [[false, true], "a65a121da4de231f2d96dcf4503136c5f7cc2f80e54aa9d630fb2e5a9de9a97a"],
    [[true, false], "a99f466c73b07f39b54a6711d7e5df7767e45c7c9b2a45943ed96726ba8f4608"],
    [[true, true], "269874b20b213faf7f8c8ecb6cc4c759853ffd1d63b5f6a395180667ffb2a9b3"],
  ] as const)(
    "keeps the pre-provision-source catalog readable after a build swap (%s)",
    (flags, hash) => {
      const predecessor = withLegacyWorkerProvisionSource(getOpenClawStatePredecessorSchema(40));
      const historical = flags
        ? getOpenClawStateRuntimeSchema(
            { includeVersionLazyAdditiveTables: flags[0], includeAgentDeletionJournal: flags[1] },
            predecessor,
          )
        : predecessor;
      expectHistoricalStateCatalog(hash, historical);
    },
  );

  it("retains the runtime between browser pairing and deferred bootstrap", () => {
    const options = { includeVersionLazyAdditiveTables: true, includeAgentDeletionJournal: true };
    const current = getOpenClawStateRuntimeSchema(options);
    const historical = getOpenClawStateRuntimeSchema(
      options,
      withLegacyWorkspaceBootstrapDeferred(
        withLegacyWorkerProvisionSource(getOpenClawStatePredecessorSchema(40)),
      ),
    );
    expect(historical).toContain("CREATE TABLE IF NOT EXISTS device_pairing_browser_requests");
    expectHistoricalStateCatalog(
      "d99906589af97e0bc4e77af6f5e155e6eb689abfde8ef42d8534862f0c0f4d7d",
      historical,
    );
    expect(getOpenClawStateRuntimeSchema(options)).toBe(current);
  });

  it.each([
    ["DEFAULT", "DEFAULT 'memory'", "DEFAULT 'sessions'", "column-definition-drift"],
    ["CHECK", "BETWEEN 1 AND 10", "BETWEEN 1 AND 9", "column-definition-drift"],
    ["unique key", "id TEXT NOT NULL UNIQUE", "id TEXT NOT NULL", "column-definition-drift"],
    ["index terms", "(path, source)", "(source, path)", "missing-or-drifted-index"],
  ])("rejects memory %s drift using the generated fragment", (_name, from, to, code) => {
    const schemaSql = buildMemoryStorageSchema({
      table: "memory_index_chunks",
      chunks: true,
      legacy: false,
      strict: true,
      inlineRecallColumns: ["importance"],
    });
    const database = createDatabase();
    database.exec(schemaSql.replace(from, to));
    expect(collectSqliteSchemaIssues(database, schemaSql)).toContainEqual(
      expect.objectContaining({ code }),
    );
  });

  it("keeps unrelated objects out of fragment fingerprints without hiding foreign uniqueness", () => {
    const sql = extractSqliteTableSchema(OPENCLAW_STATE_SCHEMA_SQL, "schema_meta");
    const fingerprint = readGeneratedSqliteFingerprint(sql);
    const database = createDatabase();
    database.exec(sql);
    database.exec(`
        CREATE TABLE unrelated (id INTEGER PRIMARY KEY);
        CREATE VIEW unrelated_view AS SELECT id FROM unrelated;
        CREATE INDEX unrelated_lookup ON unrelated(id);
        CREATE INDEX metadata_lookup ON schema_meta(role);
      `);
    expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database), fingerprint)).toBe(
      fingerprint?.fingerprint,
    );
    expect(collectSqliteSchemaIssues(database, sql)).toEqual([]);

    database.exec("CREATE UNIQUE INDEX foreign_uniqueness ON schema_meta(role)");
    expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database), fingerprint)).not.toBe(
      fingerprint?.fingerprint,
    );
    expect(collectSqliteSchemaIssues(database, sql)).toContainEqual(
      expect.objectContaining({
        code: "unexpected-unique-index",
        objectName: "foreign_uniqueness",
      }),
    );
  });

  it.each`
    name                         | from                                               | to                                                 | code                            | objectName
    ${"DEFAULT value"}           | ${"snapshot_revision INTEGER NOT NULL DEFAULT 0"}  | ${"snapshot_revision INTEGER NOT NULL DEFAULT 1"}  | ${"column-definition-drift"}    | ${"session_nodes.snapshot_revision"}
    ${"CHECK expression"}        | ${"CHECK (entry_valid IN (-1, 0, 1))"}             | ${"CHECK (entry_valid IN (0, 1))"}                 | ${"column-definition-drift"}    | ${"session_nodes.entry_valid"}
    ${"partial-index predicate"} | ${"WHERE label IS NOT NULL;"}                      | ${"WHERE label IS NULL;"}                          | ${"missing-or-drifted-index"}   | ${"idx_agent_session_nodes_label"}
    ${"trigger body"}            | ${"SET snapshot_revision = snapshot_revision + 1"} | ${"SET snapshot_revision = snapshot_revision + 2"} | ${"missing-or-drifted-trigger"} | ${"session_entry_snapshots_after_insert"}
  `(
    "rejects $name drift through generated admission",
    ({
      from,
      to,
      code,
      objectName,
    }: {
      from: string;
      to: string;
      code: string;
      objectName: string;
    }) => {
      const database = createDatabase();
      const driftedSql = OPENCLAW_AGENT_SCHEMA_SQL.replace(from, to);
      expect(driftedSql).not.toBe(OPENCLAW_AGENT_SCHEMA_SQL);
      database.exec(driftedSql);
      expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database))).not.toBe(
        readGeneratedSqliteFingerprint(OPENCLAW_AGENT_SCHEMA_SQL)?.fingerprint,
      );
      expect(collectSqliteSchemaIssues(database, OPENCLAW_AGENT_SCHEMA_SQL)).toContainEqual(
        expect.objectContaining({ code, objectName }),
      );
    },
  );
});
