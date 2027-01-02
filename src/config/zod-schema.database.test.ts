import { describe, expect, it } from "vitest";
import { REDACTED_SENTINEL, redactConfigObject } from "./redact-snapshot.js";
import { buildConfigSchemaCore } from "./schema.js";
import { validateConfigObjectRaw } from "./validation-core.js";
import { OpenClawSchema } from "./zod-schema.js";

const familyEngines = (engines: string[]) =>
  Object.fromEntries(
    ["state", "agent", "workboard", "logbook", "team-reports"].map((name, index) => [
      name,
      { engine: engines[index] },
    ]),
  );

describe("database config", () => {
  it.each([
    { source: "env", provider: "default", id: "OPENCLAW_DATABASE_DSN" },
    { source: "file", provider: "database", id: "/dsn" },
    { source: "exec", provider: "database", id: "dsn" },
  ])("accepts writer and reader connections from $source", (connection) => {
    const database = { engine: "postgres", postgres: { connection, readConnection: connection } };
    expect(OpenClawSchema.parse({ database }).database).toEqual(database);
  });

  it.each(["sqlite", "postgres"])(
    "reports a store-backed DSN for Doctor with %s selected",
    (engine) => {
      const connection = { source: "store", provider: "default", id: "OPENCLAW_DATABASE_DSN" };
      const result = validateConfigObjectRaw({
        database: { engine, postgres: { connection, readConnection: connection } },
      });
      expect(result).toMatchObject({
        ok: false,
        issues: [
          {
            path: "database.postgres.connection",
            message: expect.stringMatching(/use an env, file or exec SecretRef/),
          },
          {
            path: "database.postgres.readConnection",
            message: expect.stringMatching(/use an env, file or exec SecretRef/),
          },
        ],
      });
    },
  );

  it("accepts an optional engine and a sensitive SecretRef connection", () => {
    expect(OpenClawSchema.parse({}).database).toBeUndefined();
    const database = {
      engine: "postgres",
      postgres: {
        connection: { source: "file", provider: "database", id: "/dsn" },
        schemaPrefix: "test_prefix",
      },
    };
    expect(OpenClawSchema.parse({ database }).database).toEqual(database);
    const hints = buildConfigSchemaCore().uiHints;
    expect(
      redactConfigObject(
        {
          database: {
            postgres: {
              connection: "postgresql:///fixture-writer",
              readConnection: "postgresql:///fixture-reader",
            },
          },
        },
        hints,
      ),
    ).toEqual({
      database: {
        postgres: {
          connection: REDACTED_SENTINEL,
          readConnection: REDACTED_SENTINEL,
        },
      },
    });
    expect(hints.database?.label).toBe("Database");
    expect(hints.database?.docsUrl).toBe("https://docs.openclaw.ai/gateway/postgresql");
  });

  it.each([
    {},
    { engine: "sqlite" },
    { engine: "postgres" },
    { engine: "postgres", postgres: { schemaPrefix: "pgopenclaw" } },
    {
      engine: "postgres",
      postgres: {
        readConnection: "postgresql:///fixture-reader",
        readMaxLagMs: 1,
        readTimeoutMs: 2,
      },
    },
    { families: familyEngines(Array.from({ length: 5 }, () => "postgres")) },
    { families: {} },
    {
      engine: "postgres",
      families: familyEngines(["sqlite", "sqlite", "postgres", "sqlite", "postgres"]),
    },
    { engine: "sqlite", postgres: { ownership: "state-directory" } },
    { engine: "postgres", postgres: { ownership: "installation" } },
    { engine: "postgres", postgres: { ownership: "installation", recoveryCaptures: "server" } },
    {
      engine: "postgres",
      postgres: {
        recoveryCaptures: "server",
        recoveryCaptureRetention: { maxEntries: 3, maxAgeDays: 30 },
      },
    },
    {
      engine: "postgres",
      postgres: { ownership: "state-directory", recoveryCaptures: "server" },
      families: familyEngines(["postgres", "sqlite", "postgres", "postgres", "postgres"]),
    },
    {
      engine: "postgres",
      postgres: { ownership: "installation" },
      families: familyEngines(Array.from({ length: 5 }, () => "postgres")),
    },
  ])("preserves optional database config %j for runtime admission", (database) => {
    expect(OpenClawSchema.parse({ database }).database).toEqual(database);
  });

  it.each(["pg", "pg_openclaw"])("reports reserved PostgreSQL schema prefix %s", (schemaPrefix) => {
    const result = validateConfigObjectRaw({
      database: { engine: "postgres", postgres: { schemaPrefix } },
    });
    expect(result).toMatchObject({
      ok: false,
      issues: [
        {
          path: "database.postgres.schemaPrefix",
          message: expect.stringContaining("reserved PostgreSQL schema names"),
        },
      ],
    });
  });

  it.each([
    { engine: "unknown" },
    { postgres: { connection: 123 } },
    { postgres: { readConnection: 123 } },
    { postgres: { readMaxLagMs: 0 } },
    { postgres: { readMaxLagMs: 1.5 } },
    { postgres: { readTimeoutMs: -1 } },
    { postgres: { readTimeoutMs: 1.5 } },
    { postgres: { schemaPrefix: 'bad"prefix' } },
    { postgres: { schemaPrefix: "a".repeat(28) } },
    { families: { state: {} } },
    { families: { state: "postgres" } },
    { families: { state: { engine: "unknown" } } },
    { families: { state: { engine: "postgres", postgres: { schemaPrefix: "state" } } } },
    { families: { quarantine: { engine: "sqlite" } } },
    { postgres: { ownership: "installation" } },
    { engine: "sqlite", postgres: { ownership: "installation" } },
    {
      families: familyEngines(Array.from({ length: 5 }, () => "postgres")),
      postgres: { ownership: "installation" },
    },
    { engine: "postgres", postgres: { ownership: "none" } },
    { postgres: { recoveryCaptureRetention: { maxEntries: 1 } } },
    { postgres: { recoveryCaptureRetention: { maxAgeDays: 1.5 } } },
    { postgres: { recoveryCaptureRetention: { keep: 3 } } },
    {
      engine: "postgres",
      postgres: { ownership: "installation" },
      families: familyEngines(["postgres", "postgres", "postgres", "postgres", "sqlite"]),
    },
    {
      engine: "postgres",
      postgres: { ownership: "installation", recoveryCaptures: "server" },
      families: familyEngines(["postgres", "sqlite", "postgres", "postgres", "postgres"]),
    },
  ])("rejects invalid database config %j", (database) => {
    expect(OpenClawSchema.safeParse({ database }).success).toBe(false);
  });
});
