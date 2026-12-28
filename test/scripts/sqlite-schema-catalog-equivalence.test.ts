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
import { fingerprintSqliteSchemaCatalog } from "../../src/infra/sqlite-schema-fingerprint.js";
import { extractSqliteTableSchema } from "../../src/infra/sqlite-schema-sql.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "../../src/state/openclaw-agent-db-contract.js";
import {
  AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX,
  getOpenClawAgentMigrationSchema,
} from "../../src/state/openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "../../src/state/openclaw-agent-schema.js";
import { withoutAgentColdCleanupMarks } from "../../src/state/openclaw-agent-session-transcript-archive-schema.js";
import { withoutAgentOptionalReferencesIndex } from "../../src/state/openclaw-agent-storage-schema.js";
import { withoutAgentTranscriptReportRuns } from "../../src/state/openclaw-agent-transcript-report-runs-schema.js";
import {
  AGENT_CACHE_PROJECTION_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
} from "../../src/state/openclaw-schema-versions.js";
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
      expect(generated).toEqual(nativeCatalog);
      expect(
        createSqliteTableContractReader(database).readCatalog(
          nativeCatalog.views.map((view) => view.name),
          nativeCatalog.tables.map((table) => table.name),
        ),
      ).toEqual(generated);
      expect(fingerprintSqliteSchemaCatalog(nativeCatalog)).toBe(fingerprint?.fingerprint);
      expect(collectSqliteSchemaIssues(database, sql)).toEqual([]);
    },
  );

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

  // Continuation (karmaterminal): the full v42 layout of the fork builds before the fold-cohort
  // tables (059b2f7b and earlier), which an installed updater from those builds still hashes.
  it("serves the pre-fold-cohort full catalog after a build swap", () => {
    const hash = "266234081c8fa458c13e15287df86c2b09aa1c2bf14a9ca4dc8f33c68eedfc92";
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  // Continuation (karmaterminal): these layouts also carry the continuation custody block; without
  // it each is upstream's pinned layout byte for byte (full df594c58…).
  it.each([
    ["full", "918e87a3f3d7238aaa7648da8003238a8143c488bcfb573da9b61902c043d02c"],
    ["runtime 0/0", "801336312c38a9d7f4a0ab2f4288f43bf342b0fab705ebc9346e2152ad7b5e16"],
    ["runtime 0/1", "720f7c8632b80f864fb79d2251eec62b02d883ea1c819d04a342800a7e0ad9a1"],
    ["runtime 1/0", "9d396aded6e2fa35a95a0afc99d378753bd0098f3469947f6394bf7862fadf3b"],
    ["runtime 1/1", "d6f0f60fb24c0863aec9905f93c397c6e7a6bbf4d0dfb1f451ec13ceb7ae8dbf"],
  ])("serves the pre-Workshop-activity %s catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  // Continuation (karmaterminal): as above, the custody block rides along; without it each is
  // upstream's pinned layout byte for byte (full 67f44246…).
  it.each([
    ["full", "b0e9ce74dbfe63722acc9d3104933edcc89398b8f1b7d6d9f6631258cc39aa68"],
    ["runtime 0/0", "403c0d0e08ef125c7fdf718eb8f454a26fd06ba4b04c7b3ed4199fff83ed2efc"],
    ["runtime 0/1", "b0391eed6617fe749ef59b7fbcab2862e6db0c799afd9b0b08d2b15eaeb1a6e0"],
    ["runtime 1/0", "fe150e1ffb18f117ed2478f2d386608ab61002241b235de48db956a5a9874040"],
    ["runtime 1/1", "dfbc3abeb58f85b7b09233eb2e71052671ba7d5158bb8622e1d3bf5279dc977a"],
  ])("serves the pre-session-inbox %s catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    expect(readSqliteStateCatalog(hash)).toBeDefined();
  });

  it("keeps the pre-report-runs agent catalog readable after a build swap", () => {
    const hash = "19232ec32be2dd5f5b891fa589ce57e969a50b2e38f1a62dfb2a330576a3e9da";
    // Continuation (karmaterminal): the fork's pre-report-runs layout carries its own tables, so
    // upstream's published hash is its v49 layout.
    const upstreamSql = getOpenClawAgentMigrationSchema(AGENT_CACHE_PROJECTION_SCHEMA_VERSION);
    const preRuns = readGeneratedSqliteFingerprint(upstreamSql);
    expect(preRuns).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preRuns?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(readGeneratedSqliteCatalog(upstreamSql));
  });

  // Continuation (karmaterminal): upstream's own layouts, beside the fork's, for an installed
  // upstream build that still hashes them. The names count from upstream's v43.
  it.each([
    ["current", "e1ff1030b77a07a3f0c7d579c19b5a1c04863f1f69d5a978c9a9146f3e35452e"],
    [
      "current without maintenance_protected",
      "2e7a12afe7e4f21bea87f70d759e39485bb160b9d3cd4b6caee1c4bea22c1382",
    ],
    [
      "pre-Workshop-activity full",
      "df594c58841a6f289f32aab3f0ff5c0d20f3be8f600a21271f08e7ed21e0cce2",
    ],
    [
      "pre-Workshop-activity runtime 0/0",
      "42740e063461d52643265d479219da2387ab3fa5e5cc81b4d6246f9aa0d635db",
    ],
    [
      "pre-Workshop-activity runtime 0/1",
      "5b971c4a36389f5654e0ef2b717fa98d2021f93c0d83871c3a8473a98ac80eb4",
    ],
    [
      "pre-Workshop-activity runtime 1/0",
      "537b715e8837d0ad7ba5c85a331e69c24f2d4e3594d5b2ce84dffd909f000242",
    ],
    [
      "pre-Workshop-activity runtime 1/1",
      "df787440d666b59909bf906a96936af7f802c1e747e5928f8863de00aea0b9c1",
    ],
    ["pre-session-inbox full", "67f44246fa105b4fd3b35c746c90a45cfeb25a2c42267b3167f653249c79d698"],
    [
      "pre-session-inbox runtime 0/0",
      "e6d30202c860978255f4bbf626fbe7e3faf153aa8265209337f96df157283cb0",
    ],
    [
      "pre-session-inbox runtime 0/1",
      "f2e053ad7604ae15e5a34978176ec85d2518032642cce0f2a47d5a669d88caf4",
    ],
    [
      "pre-session-inbox runtime 1/0",
      "70d4911da3a20eea5722d511ecba901aa2b2038fe796e1a08a70526746823ac2",
    ],
    [
      "pre-session-inbox runtime 1/1",
      "bc824158b3f37196bed2b9fdff4845fb8d2f975fd7aff836e48280515dcfe1ec",
    ],
    ["v41", "f410ba904b7af3414751f66fa320d9263f708b0eedeecb4cf1f49fa73ef67022"],
  ])("serves upstream's %s state catalog after a build swap", (_layout, hash) => {
    expect(readSqliteStateFingerprint(hash)).toBeDefined();
    const catalog = readSqliteStateCatalog(hash);
    expect(catalog).toBeDefined();
    expect(catalog?.tables.filter(({ name }) => name.startsWith("continuation_"))).toEqual([]);
  });

  it("serves upstream's pre-cleanup-marks agent catalog after a build swap", () => {
    const hash = "17c181664b539d35b50016dc2b1ffd8ec42a163ca32de3e58728dc7b5f6ca6ff";
    expect(readSqliteAgentFingerprint(hash)).toBeDefined();
    expect(readSqliteAgentCatalog(hash)).toBeDefined();
  });

  // Continuation (karmaterminal): the fork's v48 and recipient-authority builds (fork v49, numbered
  // since renumbered above upstream's) shipped without both same-version additions; no fork build carried
  // the index without the cleanup marks.
  it.each([
    [48, "c4271ef24258ea0af60ecb090554a6f2c58b3ac00ae648e0a7273f9ba080341e"],
    [
      AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
      "a335fc03bc5916153a5740ab8efa3015c972982c7abfc797e7ec98e33cb430a9",
    ],
  ])(
    "keeps the fork's pre-cleanup v%s agent catalog readable after a build swap",
    (version, hash) => {
      const sql = withoutAgentTranscriptReportRuns(
        withoutAgentColdCleanupMarks(
          withoutAgentOptionalReferencesIndex(getOpenClawAgentMigrationSchema(version)),
        ),
      );
      const preCleanup = readGeneratedSqliteFingerprint(sql);
      expect(preCleanup).toBeDefined();
      expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preCleanup?.fingerprint);
      expect(readSqliteAgentCatalog(hash)).toEqual(readGeneratedSqliteCatalog(sql));
    },
  );

  it("keeps the pre-cleanup agent catalog readable after a build swap", () => {
    // Continuation (karmaterminal): the fork's current layout before both additions; upstream's own
    // pre-cleanup v48 layout hashes to c4271ef2….
    const hash = "c6f979bbc73b1aa00bf901114c9acbc1a373bd93f599462bfd59e55db4bc445a";
    const preIndex = readGeneratedSqliteFingerprint(AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX);
    expect(preIndex).toBeDefined();
    expect(readSqliteAgentFingerprint(hash)?.fingerprint).toBe(preIndex?.fingerprint);
    expect(readSqliteAgentCatalog(hash)).toEqual(
      readGeneratedSqliteCatalog(AGENT_SCHEMA_BEFORE_OPTIONAL_REFERENCES_INDEX),
    );
  });

  it("keeps predecessor schemas free of objects introduced after their version", () => {
    const predecessor41 = getOpenClawStatePredecessorSchema(41);
    // Continuation (karmaterminal): the v41 schema of the preceding build (a329243b), which also
    // carries the continuation tables; upstream's own v41 hashes to f410ba90….
    expectHistoricalStateCatalog(
      "a4fc61e3b76f699587decb5ecb41e8995fb4e4b06a4a7854d50698160d854b0f",
      predecessor41,
    );
    const predecessor40 = getOpenClawStatePredecessorSchema(40);
    expect(predecessor40).not.toContain("requested_by_profile_id");
    // Continuation (karmaterminal): the v40 schema of the preceding build (16541aa5a8), which also
    // carries the continuation tables; upstream's own v40 hashes to fcbb0021….
    expectHistoricalStateCatalog(
      "e44990102d313dc828cc00df8516fc48ed88e22220a360590cda900c8b56fe35",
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

  // Continuation (karmaterminal): the fork's state schema also carries the continuation tables, so
  // each historical projection hashes differently from upstream's. The browser-to-deferred runtime
  // below is byte-identical to the runtime of bc7e568a, the pure candidate's preceding build.
  it.each([
    [false, false, "687760588dc693e66cb48d950a4ae8b51417eb03e2452885cea613f4f51988d1"],
    [false, true, "a3bcac79284646968953a403e67220f39e42de8820b8d567050a07cc3675719c"],
    [true, false, "764748c089a87d796b6e56f2004a2db9b36327efa5b6acd6e5ca617878f7a96d"],
    [true, true, "576c513fad56bbc76b30c02526f93ba2ca987c86d3ba68f179e5a8764ceb7a3d"],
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
    [undefined, "366afdc558c9d87ea9673c7d73b91272aa98725439858610dace8ea6ece15deb"],
    [[false, false], "c176dae2ea8e1ba6422d6b5611736afeb9b16be8a3489e39a1d961027524d34e"],
    [[false, true], "f1162d0c39e8451d2460b7ff6ed8ec7435e05def696b909a0882be4a43dd6f27"],
    [[true, false], "fae5baec48054d5067c84636cfa282848043ff315f885529b4e277fb6cc6f785"],
    [[true, true], "3e6714720e0ddf6518ca2b8caa7a95723be61b8ce1e1ce63f727c2a3d29080dc"],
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
      "dcde1d20a7336914b9d4362632eb6da03a83cccf7aa67ade676dd9d83e7a1fa3",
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

  it.each`
    name                       | from                                                                                            | to                                                                            | code                          | objectName
    ${"fold membership FK"}    | ${"cohort_id TEXT NOT NULL REFERENCES continuation_fold_cohorts(cohort_id) ON DELETE CASCADE,"} | ${"cohort_id TEXT NOT NULL REFERENCES continuation_fold_cohorts(cohort_id),"} | ${"column-definition-drift"}  | ${"continuation_fold_cohort_members.cohort_id"}
    ${"fold composite PK"}     | ${"PRIMARY KEY (record_id, cohort_id)"}                                                         | ${"PRIMARY KEY (record_id)"}                                                  | ${"table-constraint-drift"}   | ${"continuation_fold_cohort_members"}
    ${"fold target_chain_id"}  | ${"target_chain_id TEXT,"}                                                                      | ${""}                                                                         | ${"missing-column"}           | ${"continuation_fold_cohorts.target_chain_id"}
    ${"fold membership index"} | ${"ON continuation_fold_cohort_members(cohort_id, record_id);"}                                 | ${"ON continuation_fold_cohort_members(record_id, cohort_id);"}               | ${"missing-or-drifted-index"} | ${"idx_continuation_fold_cohort_members_cohort"}
  `(
    "rejects $name drift on the shared-state fold-cohort tables",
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
      const driftedSql = OPENCLAW_STATE_SCHEMA_SQL.replace(from, to);
      expect(driftedSql).not.toBe(OPENCLAW_STATE_SCHEMA_SQL);
      database.exec(driftedSql);
      expect(fingerprintSqliteSchemaCatalog(readNativeCatalog(database))).not.toBe(
        readGeneratedSqliteFingerprint(OPENCLAW_STATE_SCHEMA_SQL)?.fingerprint,
      );
      expect(collectSqliteSchemaIssues(database, OPENCLAW_STATE_SCHEMA_SQL)).toContainEqual(
        expect.objectContaining({ code, objectName }),
      );
    },
  );
});
