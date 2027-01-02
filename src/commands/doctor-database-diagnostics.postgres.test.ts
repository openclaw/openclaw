import "../test-utils/prepare-compiled-subprocesses.js";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveDatabaseEngineSelection } from "../infra/database-engine/config.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import type { PortDescriptor } from "../infra/database-engine/port-descriptor.js";
import { withPostgresWriter } from "../infra/database-engine/writer-operation.js";
import {
  createDiagnosticStores,
  diagnosticOutput,
  inspectDiagnosticStores as inspect,
  diagnosticConfig,
  diagnosticPaths,
  matrixRoot,
  retainedAgentRoot,
  portDiagnosticStore,
} from "./doctor-database-diagnostics.test-support.js";

const configured = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const tempDirs = useAutoCleanupTempDirTracker(afterAll);

async function snapshot(...args: Parameters<typeof diagnosticOutput>) {
  const output = await diagnosticOutput(...args);
  expect({ text: output.text }).toMatchSnapshot();
}

describe.skipIf(!connection)("Doctor physical PostgreSQL output", () => {
  const client = new Client({ connectionString: connection });
  const namespaces = new Set<string>();
  let sqliteRoot: string;
  let postgresRoot: string;
  let descriptors: Map<string, PortDescriptor>;

  function port(root: string, relative: string, family: string) {
    return portDiagnosticStore({
      file: path.join(root, relative),
      descriptor: descriptors.get(family)!,
      client,
      connection: connection!,
      namespaces,
    });
  }

  beforeAll(async () => {
    await client.connect();
    sqliteRoot = tempDirs.make("doctor-output-sqlite-");
    descriptors = await createDiagnosticStores(sqliteRoot);
    postgresRoot = tempDirs.make("doctor-output-postgres-");
    fs.cpSync(sqliteRoot, postgresRoot, { recursive: true });
    for (const [family, relative] of Object.entries(diagnosticPaths)) {
      await port(postgresRoot, relative, family);
    }
    await port(postgresRoot, matrixRoot, "state");
    await port(postgresRoot, retainedAgentRoot, "agent");
  });

  afterAll(async () => {
    for (const namespace of namespaces) {
      await client.query(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
    }
    await client.end();
  });

  it("reports each PostgreSQL family and Matrix namespace while safety stores stay local", async () => {
    const stores = await inspect(postgresRoot, diagnosticConfig(connection));
    const physical = stores.filter((store) => store.observed === "postgres");
    for (const store of physical) {
      expect(store.namespace).toMatch(/^doctor_proof_/);
    }
    expect(new Set(physical.map((store) => store.namespace)).size).toBe(physical.length);
    await snapshot(
      postgresRoot,
      diagnosticConfig(connection),
      descriptors,
      stores,
      ["postgres"],
      connection,
    );
  });

  it("inspects all PostgreSQL stores through the configured reader only", async () => {
    const replica = getEnvironmentData("openclaw.test.state.conformance.reader");
    const config = diagnosticConfig(connection);
    const checkReader = async (readConnection: string, reason: string, readMaxLagMs?: number) => {
      const stores = await inspect(postgresRoot, {
        ...config,
        database: { ...config.database, postgres: { connection, readConnection, readMaxLagMs } },
      });
      const available = reason === "available";
      for (const relative of Object.values(diagnosticPaths)) {
        const store = stores.find((entry) => entry.path === path.join(postgresRoot, relative));
        expect(store).toMatchObject({
          reader: { configured: true, routing: available ? "reader" : "blocked", reason },
        });
        if (available) {
          expect(store?.reader?.lagMs).toBe(0);
        } else {
          expect(store?.schema.version).toBeNull();
        }
      }
    };
    await checkReader(
      "postgresql://localhost/test?host=/nonexistent&sslmode=disable",
      "unreachable",
    );
    await checkReader(connection!, "wrong-role");
    const offline = "postgresql://localhost/test?host=/nonexistent&sslmode=disable";
    const selected = await resolveDatabaseEngineSelection({
      ...config,
      database: { ...config.database, postgres: { connection, readConnection: offline } },
    });
    await withDatabaseEngineSelection(selected, () =>
      withPostgresWriter(() => checkReader(offline, "unreachable")),
    );
    if (typeof replica === "string") {
      const standby = new Client({ connectionString: replica });
      await standby.connect();
      try {
        await expect
          .poll(async () => {
            const result = await standby.query(
              "SELECT pg_last_wal_receive_lsn() = pg_last_wal_replay_lsn() AS caught_up, clock_timestamp()-pg_last_xact_replay_timestamp() > interval '1 millisecond' AS quiet",
            );
            return result.rows[0];
          })
          .toMatchObject({ caught_up: true, quiet: true });
        await checkReader(replica, "available", 1);
        await checkReader(replica, "available", 60_000);
      } finally {
        await standby.end();
      }
    }
  });

  it.each(["state", "agent"] as const)(
    "reports mixed mode with only %s on PostgreSQL",
    async (postgresFamily) => {
      const root = tempDirs.make(`doctor-output-mixed-${postgresFamily}-`);
      fs.cpSync(sqliteRoot, root, { recursive: true });
      const relatives =
        postgresFamily === "state"
          ? [diagnosticPaths.state, matrixRoot]
          : [diagnosticPaths.agent, retainedAgentRoot];
      for (const relative of relatives) {
        fs.copyFileSync(path.join(postgresRoot, relative), path.join(root, relative));
      }
      const config = diagnosticConfig();
      config.database = {
        engine: "sqlite",
        families: { [postgresFamily]: { engine: "postgres" } },
        postgres: { connection },
      };
      const stores = await inspect(root, config);
      await snapshot(root, config, descriptors, stores, ["sqlite", postgresFamily], connection);
    },
  );

  it("preserves physical identity but reports unknown schema and ownership when PostgreSQL is unreachable", async () => {
    const unreachableConnection =
      "postgresql://synthetic-user:synthetic-password@127.0.0.1:1/unreachable";
    const config = diagnosticConfig(unreachableConnection);
    const stores = await inspect(postgresRoot, config);
    await snapshot(
      postgresRoot,
      config,
      descriptors,
      stores,
      ["postgres"],
      connection,
      unreachableConnection,
    );
  });

  it("reports keyword-only capability and the administrator grant when pgvector is missing", async () => {
    const database = `doctor_no_vector_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE DATABASE "${database}"`);
    const url = new URL(connection!);
    url.pathname = `/${database}`;
    const isolatedConnection = url.toString();
    const isolated = new Client({ connectionString: isolatedConnection });
    try {
      await isolated.connect();
      await isolated.query("CREATE EXTENSION unaccent; CREATE EXTENSION pg_trgm");
      const root = tempDirs.make("doctor-output-no-vector-");
      fs.cpSync(sqliteRoot, root, { recursive: true });
      await portDiagnosticStore({
        file: path.join(root, diagnosticPaths.agent),
        descriptor: descriptors.get("agent")!,
        client: isolated,
        connection: isolatedConnection,
        namespaces: new Set(),
      });
      const config = diagnosticConfig();
      config.database = {
        engine: "sqlite",
        families: { agent: { engine: "postgres" } },
        postgres: { connection: isolatedConnection },
      };
      const stores = await inspect(root, config);
      const agent = stores.find((store) => store.family === "agent")!;
      await snapshot(root, config, descriptors, agent, ["sqlite", "agent"], isolatedConnection);
    } finally {
      await isolated.end();
      await client.query(`DROP DATABASE "${database}"`);
    }
  });
});
