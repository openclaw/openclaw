import { getEnvironmentData } from "node:worker_threads";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { afterEach, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { createPostgresEngineTestFixture } from "../infra/database-engine/engine-store.test-support.js";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import { stateEngineSchema } from "./openclaw-state-db-engine.js";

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
        expect(upgraded.prepare("SELECT schema_version FROM schema_meta").get()).toEqual({
          schema_version: 42,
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

  it("takes a database at the withdrawn v43 back to v42, also after a refused commit", () => {
    withEngineStoreAdmission(() => {
      const retired = ["idx_meeting_transcript_sessions_id", "idx_state_leases_expiry"];
      const withdrawn = {
        ...stateEngineSchema,
        ...stateEngineSchema.postgresWithdrawal?.fromSchema,
        version: 43,
        postgresWithdrawal: undefined,
      };
      const mainSchema = {
        ...withdrawn,
        postgresMigrations: [
          {
            version: 43,
            fromSchema: stateEngineSchema,
            schema: withdrawn,
            sql: `DROP INDEX IF EXISTS idx_meeting_transcript_sessions_id; DROP INDEX IF EXISTS idx_state_leases_expiry;
              UPDATE schema_meta SET schema_version = 43 WHERE meta_key = 'primary';
              INSERT INTO config_machine_state (state_key, value_json, updated_at_ms)
              VALUES ('state.schema.contentVersion', '43', 1)
              ON CONFLICT (state_key) DO UPDATE SET value_json = EXCLUDED.value_json;`,
          },
        ],
      };
      const refusal = new Error("withdrawal commit refused");
      let refuseCommit = false;
      let checks = 0;
      using fixture = createPostgresEngineTestFixture({
        directory: directories.make("state-withdrawal-"),
        connection: connection!,
        schemaPrefix: "state_withdrawn_v43",
        schema: stateEngineSchema,
        assertMigrationCurrent() {
          if (refuseCommit && ++checks === 2) {
            throw refusal;
          }
        },
      });
      type Database = ReturnType<typeof fixture.open>;
      const versions = (db: Database) => [
        db.prepare("SELECT version FROM openclaw_schema_meta").get(),
        db.prepare("SELECT schema_version FROM schema_meta").get(),
        db
          .prepare(
            "SELECT value_json FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'",
          )
          .get(),
        retired.map(
          (name) => db.prepare("SELECT to_regclass(?) IS NOT NULL AS present").get(name)?.present,
        ),
      ];
      const at = (version: number, present: number) => [
        { version },
        { schema_version: version },
        { value_json: String(version) },
        [present, present],
      ];
      fixture.open()
        .exec(`INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 42, 1, 1)`);
      fixture.invalidate();
      expect(versions(fixture.open(mainSchema))).toEqual(at(43, 0));
      fixture.invalidate();
      refuseCommit = true;
      expect(() => fixture.open(stateEngineSchema)).toThrow(refusal);
      refuseCommit = false;
      expect(versions(fixture.open(mainSchema))).toEqual(at(43, 0));
      fixture.invalidate();
      const inspected = fixture.open(stateEngineSchema, true);
      expect(getPostgresPhysicalFacts(inspected)).toMatchObject({ version: 43, minReader: 42 });
      expect(versions(inspected)).toEqual(at(43, 0));
      for (let pass = 0; pass < 2; pass++) {
        expect(versions(fixture.open(stateEngineSchema))).toEqual(at(42, 1));
        fixture.invalidate();
      }
    });
  });
});
