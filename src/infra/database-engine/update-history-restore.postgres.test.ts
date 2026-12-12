import "../../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  capturePostgresBackupInWorker,
  preparePostgresRestoreInWorker,
} from "../../snapshot/database-backup.operations.js";
import { writeConfigMachineState } from "../../state/config-machine-state-write.js";
import { readConfigMachineState } from "../../state/config-machine-state.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  openOpenClawStateDatabase,
} from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createUpdateRun } from "../update-run-ledger.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { withDatabaseEngineSelection } from "./context.js";
import { getPostgresPhysicalFacts } from "./physical-facts.js";
import * as portWorker from "./port.worker.js";
import { resolveDatabaseFamilyEngines } from "./registry.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;

describe.skipIf(!connection)("PostgreSQL update rollback of update history", () => {
  const database = `history_restore_${randomUUID().replaceAll("-", "")}`;
  const databaseUrl = connection ? new URL(connection) : undefined;
  if (databaseUrl) {
    databaseUrl.pathname = `/${database}`;
  }
  const client = new Client({ connectionString: databaseUrl?.href });
  const admin = new Client({ connectionString: connection });
  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${database}"`);
    await client.connect();
    await client.query(
      "CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm; CREATE EXTENSION vector",
    );
  });
  afterAll(async () => {
    try {
      await client.end();
      await admin.query(`DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  function settings(url: string) {
    const config = {
      plugins: { enabled: false },
      database: { engine: "postgres" as const, postgres: { connection: url } },
    };
    return {
      config,
      selection: {
        effectiveEngines: resolveDatabaseFamilyEngines(config),
        postgres: { connection: url, schemaPrefix: "history_restore" },
      },
    };
  }

  async function fixture(state: OpenClawTestState, url: string, opened: Set<string>) {
    const { config } = settings(url);
    const sourcePath = resolveOpenClawStateSqlitePath(state.env);
    opened.add(sourcePath);
    const admitted = <T>(run: () => T) => withEngineStoreAdmission(run);
    const facts = admitted(() =>
      getPostgresPhysicalFacts(openOpenClawStateDatabase({ env: state.env }).db),
    );
    if (!facts) {
      throw new Error("Fixture did not open the canonical PostgreSQL state owner");
    }
    const { namespace, storeId } = facts;
    admitted(() =>
      writeConfigMachineState("history.fixture", { written: "before-capture" }, { env: state.env }),
    );
    await closeOpenClawStateDatabaseByPathAsync(sourcePath);
    const record = async () => {
      const { runId } = admitted(() => createUpdateRun({ trigger: "cli" }, { env: state.env }));
      await closeOpenClawStateDatabaseByPathAsync(sourcePath);
      return runId;
    };
    const capture = async (name: string, carrier?: "postgres-schema") => {
      const directory = state.path(name);
      const manifest = await capturePostgresBackupInWorker({
        sourcePath,
        directory,
        config,
        profile: "exact",
        carrier,
        assertCurrent() {},
      });
      return { directory, manifest };
    };
    type Capture = Awaited<ReturnType<typeof capture>>;
    const anchor = (name: string) => state.path(name, "state", "openclaw.sqlite");
    const restore = async (name: string, image: Capture, restoreUrl = url) => {
      const anchorPath = anchor(name);
      opened.add(anchorPath);
      await fs.mkdir(path.dirname(anchorPath), { recursive: true, mode: 0o700 });
      const target = settings(restoreUrl);
      const result = await withDatabaseEngineSelection(target.selection, () =>
        preparePostgresRestoreInWorker({
          directory: image.directory,
          anchorPath,
          config: target.config,
          profile: "exact",
          expectedSource: { storeId, namespace },
          preserveUpdateHistory: true,
          assertCurrent() {},
        }),
      );
      return { anchorPath, result };
    };
    const refuse = async (
      name: string,
      image: Capture,
      reason: string,
      restoreUrl = url,
      targetClient = client,
    ) => {
      const restoreNamespaces = async () =>
        (
          await targetClient.query(
            "SELECT nspname FROM pg_namespace WHERE nspname ~ '^restore_[a-f0-9]{32}$' ORDER BY nspname",
          )
        ).rows;
      const original = await fs.readFile(sourcePath);
      const before = await restoreNamespaces();
      await expect(restore(name, image, restoreUrl)).rejects.toThrow(reason);
      expect(await fs.readFile(sourcePath)).toEqual(original);
      expect(await restoreNamespaces()).toEqual(before);
      await expect(fs.stat(anchor(name))).rejects.toMatchObject({ code: "ENOENT" });
    };
    return { state, admitted, url, namespace, record, capture, restore, refuse };
  }

  async function withFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
    const url = databaseUrl?.href;
    if (!url) {
      throw new Error("PostgreSQL conformance connection is required");
    }
    const { config, selection } = settings(url);
    await withOpenClawTestState({ label: "history-postgres-restore" }, async (state) => {
      await state.writeConfig(config);
      const opened = new Set<string>();
      try {
        await withDatabaseEngineSelection(selection, async () => {
          await run(await fixture(state, url, opened));
        });
      } finally {
        for (const pathname of opened) {
          await closeOpenClawStateDatabaseByPathAsync(pathname);
        }
      }
    });
  }

  it("restores a state that never recorded an update without creating history", async () => {
    await withFixture(async ({ state, admitted, namespace, capture, restore }) => {
      const historyKind = async (schema: string) =>
        (
          await client.query(
            `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = $1 AND c.relname = 'update_runs'`,
            [schema],
          )
        ).rows;
      expect(await historyKind(namespace)).toEqual([]);
      const restored = await restore("restored", await capture("no-history"));
      const options = { env: state.env, path: restored.anchorPath };
      expect(
        admitted(() => getPostgresPhysicalFacts(openOpenClawStateDatabase(options).db))?.namespace,
      ).toBe(restored.result.namespace);
      expect(admitted(() => readConfigMachineState("history.fixture", options))).toEqual({
        written: "before-capture",
      });
      expect(await historyKind(restored.result.namespace)).toEqual([]);
    });
  });

  it("refuses a portable SQLite capture with a mixed-case update history view", async () => {
    await withFixture(async ({ capture, refuse }) => {
      // Model a non-table history layout while the new fixture is being written. The normal
      // exporter seals these bytes; neither the verified image nor its manifest is edited.
      const materialize = portWorker.materializeDatabasePort;
      const writer = vi
        .spyOn(portWorker, "materializeDatabasePort")
        .mockImplementationOnce(async (params) => {
          const verified = await materialize(params);
          if (params.destination.engine !== "sqlite") {
            throw new Error("Expected a portable SQLite fixture");
          }
          params.destination.db.exec('CREATE VIEW "UpDaTe_RuNs" AS SELECT 1 AS marker');
          return verified;
        });
      const image = await capture("portable-view").finally(() => writer.mockRestore());
      await refuse(
        "portable-view-refused",
        image,
        "PostgreSQL rollback requires captured update_runs to be an ordinary table.",
      );
    });
  });

  it("copies current rows, not the capture, and refuses incompatible table history", async () => {
    await withFixture(async ({ namespace, record, capture, restore, refuse }) => {
      const runId = await record();
      const image = await capture("with-history");
      const live = '{"opaque":"post-capture"}';
      await client.query(
        `UPDATE "${namespace}".update_runs SET origin_json = $1 WHERE run_id = $2`,
        [live, runId],
      );
      const rows = async (schema: string) =>
        (await client.query(`SELECT run_id, origin_json FROM "${schema}".update_runs`)).rows;
      const restored = await restore("restored", image);
      expect(await rows(restored.result.namespace)).toEqual([{ run_id: runId, origin_json: live }]);
      await client.query(`ALTER TABLE "${namespace}".update_runs ADD COLUMN drift TEXT`);
      await refuse("drifted", image, "PostgreSQL catalog differs from its generated contract");
      expect(await rows(namespace)).toEqual([{ run_id: runId, origin_json: live }]);
    });
  });

  it("refuses both one-sided histories and a live view without preparing a replacement", async () => {
    await withFixture(async ({ namespace, record, capture, refuse }) => {
      const empty = await capture("empty");
      await client.query(`CREATE VIEW "${namespace}".update_runs AS SELECT 1 AS marker`);
      await refuse("view", empty, "ordinary table");
      expect((await client.query(`SELECT marker FROM "${namespace}".update_runs`)).rows).toEqual([
        { marker: 1 },
      ]);
      await client.query(`DROP VIEW "${namespace}".update_runs`);
      const runId = await record();
      await refuse("live-only", empty, "present on only one side");
      const full = await capture("full");
      await client.query(`ALTER TABLE "${namespace}".update_runs RENAME TO retained_history`);
      await refuse("captured-only", full, "present on only one side");
      expect(
        (await client.query(`SELECT run_id FROM "${namespace}".retained_history`)).rows,
      ).toEqual([{ run_id: runId }]);
    });
  });

  it("refuses a missing live namespace and a stale server capture", async () => {
    await withFixture(async ({ namespace, capture, refuse }) => {
      const image = await capture("server", "postgres-schema");
      const frozen = image.manifest.schema;
      if (!frozen) {
        throw new Error("Fixture did not create a server capture");
      }
      await client.query(`ALTER SCHEMA "${namespace}" RENAME TO "${namespace}_moved"`);
      await refuse("missing-schema", image, "missing namespace");
      await client.query(`ALTER SCHEMA "${namespace}_moved" RENAME TO "${namespace}"`);
      await client.query(`UPDATE "${namespace}".openclaw_schema_meta SET store = 'agent'`);
      await refuse("different-family", image, "requires its original state store");
      await client.query(`UPDATE "${namespace}".openclaw_schema_meta SET store = 'state'`);
      await client.query(`CREATE VIEW "${frozen}".update_runs AS SELECT 1 AS marker`);
      await refuse("captured-view", image, "ordinary table");
      await client.query(`DROP VIEW "${frozen}".update_runs`);
      await client.query(`CREATE TABLE "${frozen}".update_runs (marker INTEGER)`);
      await refuse("stale-capture", image, "captured update history differs from its manifest");
    });
  });

  it("refuses the same namespace name in a different database belonging to another store", async () => {
    await withFixture(async ({ namespace, url, capture, refuse }) => {
      const image = await capture("empty");
      const other = `wrong_history_${randomUUID().replaceAll("-", "")}`;
      const wrongUrl = new URL(url);
      wrongUrl.pathname = `/${other}`;
      const sibling = new Client({ connectionString: wrongUrl.href });
      await admin.query(`CREATE DATABASE "${other}"`);
      try {
        await sibling.connect();
        await sibling.query(
          `CREATE SCHEMA "${namespace}";
           CREATE TABLE "${namespace}".openclaw_schema_meta (store TEXT, version BIGINT, store_id TEXT)`,
        );
        const otherId = randomUUID();
        await sibling.query(
          `INSERT INTO "${namespace}".openclaw_schema_meta VALUES ('state', 1, $1)`,
          [otherId],
        );
        await refuse(
          "wrong-database",
          image,
          "does not match its store metadata",
          wrongUrl.href,
          sibling,
        );
        expect(
          (await sibling.query(`SELECT store_id FROM "${namespace}".openclaw_schema_meta`)).rows,
        ).toEqual([{ store_id: otherId }]);
      } finally {
        await sibling.end();
        await admin.query(`DROP DATABASE "${other}" WITH (FORCE)`);
      }
    });
  });

  it("does not mistake a different role or denied access for absent history", async (context) => {
    if ((await client.query("SELECT current_setting('is_superuser') AS su")).rows[0]?.su !== "on") {
      context.skip("Temporary role proof requires the conformance cluster superuser");
      return;
    }
    await withFixture(async ({ namespace, url, record, capture, refuse }) => {
      const role = `history_role_${randomUUID().replaceAll("-", "")}`;
      const restricted = new URL(url);
      restricted.username = role;
      restricted.password = "synthetic-history-fixture";
      const empty = await capture("empty");
      await record();
      const full = await capture("full");
      await client.query(`CREATE ROLE "${role}" LOGIN PASSWORD 'synthetic-history-fixture'`);
      try {
        await refuse("wrong-owner", full, "different owner", restricted.href);
        await client.query(`ALTER SCHEMA "${namespace}" OWNER TO "${role}"`);
        await client.query(`REVOKE USAGE ON SCHEMA "${namespace}" FROM "${role}"`);
        await refuse(
          "usage-denied",
          empty,
          "cannot access the expected namespace",
          restricted.href,
        );
        await client.query(
          `GRANT USAGE ON SCHEMA "${namespace}" TO "${role}";
           GRANT SELECT ON "${namespace}".openclaw_schema_meta TO "${role}"`,
        );
        await refuse(
          "select-denied",
          full,
          "permission denied for table update_runs",
          restricted.href,
        );
      } finally {
        await client.query(`ALTER SCHEMA "${namespace}" OWNER TO CURRENT_USER`);
        await client.query(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
      }
    });
  });
});
