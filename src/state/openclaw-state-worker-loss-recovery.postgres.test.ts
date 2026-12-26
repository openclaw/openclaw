import { getEnvironmentData } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { createPostgresEngineTestFixture } from "../infra/database-engine/engine-store.test-support.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";
import { STATE_CONTINUATION_LINEAGE_TABLES } from "./openclaw-state-db-schema-v44-continuation-lineage.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const directories = useAutoCleanupTempDirTracker(afterEach);
const repository = "session_repository_workspaces";
describe.skipIf(!connection)("PostgreSQL shared-state v42 migration", () => {
  it.each([false, true])(
    "migrates v41 placement and optional repository rows (present=%s)",
    (present) => {
      withEngineStoreAdmission(() => {
        const predecessor = expectDefined(
          stateEngineSchema.postgresMigrations?.find(({ version }) => version === 42)?.fromSchema,
          "v42 migration predecessor",
        );
        const source = {
          ...stateEngineSchema,
          ...predecessor,
          postgresFragments: predecessor.postgresFragments?.map((fragment) =>
            present && fragment.tables.includes(repository)
              ? Object.assign({}, fragment, { activation: "version-additive" as const })
              : fragment,
          ),
          version: 41,
          postgresMigrations: [],
        };
        const refusal = new Error("v42 migration commit refused");
        let refuseCommit = false;
        let migrationChecks = 0;
        using fixture = createPostgresEngineTestFixture({
          directory: directories.make("worker-loss-upgrade-"),
          connection: connection!,
          schemaPrefix: "worker_loss_v41_upgrade",
          schema: source,
          assertMigrationCurrent() {
            if (refuseCommit && ++migrationChecks === 2) {
              throw refusal;
            }
          },
        });
        const old = fixture.open();
        const indexQuery = `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema()
          AND indexname IN ('idx_state_leases_expiry', 'idx_meeting_transcript_sessions_id') ORDER BY indexname`;
        const previousIndexes = old.prepare(indexQuery).all();
        expect(previousIndexes).toHaveLength(2);
        old.exec(`INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 41, 1, 1);
        INSERT INTO operator_approvals (cursor_id, approval_id, resolution_ref, kind, status,
          presentation_json, requested_by_device_id, requested_by_client_id, reviewer_device_ids_json,
          audience_session_keys_json, runtime_epoch, created_at_ms, expires_at_ms, updated_at_ms,
          requested_by_profile_id)
        VALUES (7, 'retained', '${"r".repeat(43)}', 'exec', 'pending', '{}', 'device', 'client',
          '[]', '[]', 'epoch', 1, 100, 1, 'original-profile');
        INSERT INTO worker_session_placements
          (session_id, agent_id, session_key, state, transition_generation, created_at_ms, updated_at_ms, state_changed_at_ms)
        VALUES ('retained', 'main', 'agent:main:retained', 'local', 8, 1, 2, 2);`);
        const approvals = old.prepare("SELECT * FROM operator_approvals").all();
        const placement = old.prepare("SELECT * FROM worker_session_placements").get();
        let savedRepository;
        let savedRepositoryDdl;
        if (present) {
          old.exec(`INSERT INTO session_repository_workspaces
          (workspace_id, agent_id, session_key, url, branch, revision, created_at_ms, updated_at_ms)
          VALUES ('11111111-1111-4111-8111-111111111111', 'main', 'agent:main:retained', 'https://example.invalid/repo.git', 'saved', 7, 1, 2);`);
          savedRepository = old.prepare("SELECT * FROM session_repository_workspaces").get();
          savedRepositoryDdl = old
            .prepare(
              "SELECT attname, atttypid, attnotnull FROM pg_attribute WHERE attrelid = to_regclass(?) AND attnum > 0 ORDER BY attnum",
            )
            .all(repository);
          expect(savedRepositoryDdl.length).toBeGreaterThan(0);
        }
        fixture.invalidate();
        refuseCommit = true;
        expect(() => fixture.open(stateEngineSchema)).toThrow(refusal);
        refuseCommit = false;
        const rolledBack = fixture.open(source);
        expect(rolledBack.prepare(indexQuery).all()).toEqual(previousIndexes);
        expect(rolledBack.prepare("SELECT version FROM openclaw_schema_meta").get()).toEqual({
          version: 41,
        });
        expect(rolledBack.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
          schema_version: 41,
        });
        expect(rolledBack.prepare("SELECT * FROM worker_session_placements").get()).toEqual(
          placement,
        );
        expect(rolledBack.prepare("SELECT * FROM operator_approvals").all()).toEqual(approvals);
        fixture.invalidate();
        const upgraded = fixture.open(stateEngineSchema);
        expect(upgraded.prepare(indexQuery).all()).toEqual([]);
        expect(upgraded.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
          schema_version: OPENCLAW_STATE_SCHEMA_VERSION,
        });
        expect(upgraded.prepare("SELECT * FROM operator_approvals").all()).toEqual(approvals);
        expect(upgraded.prepare("SELECT * FROM worker_session_placements").get()).toEqual({
          ...placement,
          confirmed_loss_recovery_json: null,
        });
        if (present) {
          expect(upgraded.prepare("SELECT * FROM session_repository_workspaces").get()).toEqual(
            savedRepository,
          );
          expect(
            upgraded
              .prepare(
                "SELECT attname, atttypid, attnotnull FROM pg_attribute WHERE attrelid = to_regclass(?) AND attnum > 0 ORDER BY attnum",
              )
              .all(repository),
          ).toEqual(savedRepositoryDdl);
        } else {
          expect(
            upgraded.prepare("SELECT to_regclass(?) IS NULL AS absent").get(repository),
          ).toEqual({ absent: 1 });
        }
        fixture.invalidate();
        expect(() => fixture.open(source)).toThrow(
          new RegExp(`minimum reader ${OPENCLAW_STATE_SCHEMA_VERSION}.*supports 41`, "iu"),
        );
      });
    },
  );

  // Continuation (karmaterminal): upstream's v43 already retired both indexes; its store takes only
  // the continuation step, atomically, and a second open changes nothing.
  it("migrates upstream's v43 store through the continuation step alone", () => {
    withEngineStoreAdmission(() => {
      const predecessor = expectDefined(
        stateEngineSchema.postgresMigrations?.find(
          ({ version }) => version === OPENCLAW_STATE_SCHEMA_VERSION,
        )?.fromSchema,
        "continuation step predecessor",
      );
      const source = {
        ...stateEngineSchema,
        ...predecessor,
        version: 43,
        postgresMigrations: [],
      };
      const refusal = new Error("continuation step commit refused");
      let refuseCommit = false;
      let migrationChecks = 0;
      using fixture = createPostgresEngineTestFixture({
        directory: directories.make("continuation-step-upgrade-"),
        connection: connection!,
        schemaPrefix: "continuation_step_v43_upgrade",
        schema: source,
        assertMigrationCurrent() {
          if (refuseCommit && ++migrationChecks === 2) {
            throw refusal;
          }
        },
      });
      const lineageTables = `SELECT table_name FROM information_schema.tables
        WHERE table_schema = current_schema() AND table_name IN (${STATE_CONTINUATION_LINEAGE_TABLES.map((table) => `'${table}'`).join(", ")})
        ORDER BY table_name`;
      const layout = (db: ReturnType<typeof fixture.open>) => ({
        indexes: db
          .prepare(
            `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = current_schema()
              ORDER BY indexname`,
          )
          .all()
          .map((row) => JSON.stringify(row).replaceAll(db.schema, "fixture")),
        version: db.prepare("SELECT schema_version FROM schema_meta").get(),
        lineage: db.prepare(lineageTables).all(),
        leases: db.prepare("SELECT * FROM state_leases ORDER BY lease_key").all(),
      });
      const old = fixture.open();
      old.exec(`INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 43, 1, 1);
        INSERT INTO state_leases VALUES ('synthetic', 'retained', 'owner', 10000, 100, '{}', 100, 100);`);
      const before = layout(old);
      expect(before.lineage).toEqual([]);
      expect(
        before.indexes.filter((index) =>
          /idx_state_leases_expiry|idx_meeting_transcript_sessions_id/u.test(index),
        ),
      ).toEqual([]);
      fixture.invalidate();
      refuseCommit = true;
      expect(() => fixture.open(stateEngineSchema)).toThrow(refusal);
      refuseCommit = false;
      expect(layout(fixture.open(source))).toEqual(before);
      fixture.invalidate();
      const upgraded = layout(fixture.open(stateEngineSchema));
      expect(upgraded.version).toEqual({ schema_version: OPENCLAW_STATE_SCHEMA_VERSION });
      expect(upgraded.lineage).toHaveLength(STATE_CONTINUATION_LINEAGE_TABLES.length);
      expect(upgraded.indexes.filter((index) => !before.indexes.includes(index))).not.toEqual([]);
      expect(before.indexes.filter((index) => !upgraded.indexes.includes(index))).toEqual([]);
      expect(upgraded.leases).toEqual(before.leases);
      fixture.invalidate();
      expect(layout(fixture.open(stateEngineSchema))).toEqual(upgraded);
    });
  });
});
