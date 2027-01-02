import { expect, it } from "vitest";
import { asConfig, setupSecretsRuntimeSnapshotTestHooks } from "./runtime.test-support.ts";

const { prepareSecretsRuntimeSnapshot } = setupSecretsRuntimeSnapshotTestHooks();

const connection = { source: "env", provider: "default", id: "DATABASE_DSN" };
const readConnection = { ...connection, id: "DATABASE_READER_DSN" };
function prepare(config: unknown, env = {}, allowUnavailableSecretOwners = false) {
  return prepareSecretsRuntimeSnapshot({
    config: asConfig(config),
    env,
    allowUnavailableSecretOwners,
    includeAuthStoreRefs: false,
    loadablePluginOrigins: new Map(),
  });
}

it.each([
  ["omitted default", {}, false],
  ["SQLite default", { engine: "sqlite" }, false],
  ["PostgreSQL default", { engine: "postgres" }, true],
  [
    "PostgreSQL Workboard",
    { engine: "sqlite", families: { workboard: { engine: "postgres" } } },
    true,
  ],
  [
    "all capable families on SQLite",
    {
      engine: "postgres",
      families: Object.fromEntries(
        ["state", "agent", "workboard", "logbook", "team-reports"].map((id) => [
          id,
          { engine: "sqlite" },
        ]),
      ),
    },
    false,
  ],
] as const)(
  "resolves only an effective PostgreSQL connection: %s",
  async (_name, database, active) => {
    const snapshot = await prepare(
      { database: { ...database, postgres: { connection, readConnection } } },
      active
        ? {
            DATABASE_DSN: "postgresql:///fixture",
            DATABASE_READER_DSN: "postgresql:///fixture-reader",
          }
        : {},
    );
    expect(snapshot.config.database?.postgres?.connection).toEqual(
      active ? "postgresql:///fixture" : connection,
    );
    expect(snapshot.config.database?.postgres?.readConnection).toEqual(
      active ? "postgresql:///fixture-reader" : readConnection,
    );
    expect(snapshot.warnings.map(({ path }) => path)).toEqual(
      active ? [] : ["database.postgres.connection", "database.postgres.readConnection"],
    );
  },
);

it.each([
  [readConnection, false],
  [readConnection, true],
  [{ source: "file", provider: "unconfigured", id: "/reader" }, false],
] as const)(
  "isolates an unavailable reader from the writer (%j, isolate=%s)",
  async (reader, isolate) => {
    const snapshot = await prepare(
      { database: { engine: "postgres", postgres: { connection, readConnection: reader } } },
      { DATABASE_DSN: "postgresql:///fixture-writer" },
      isolate,
    );
    expect(snapshot.config.database?.postgres?.connection).toBe("postgresql:///fixture-writer");
    expect(snapshot.warnings).toMatchObject([
      { code: "SECRETS_OWNER_UNAVAILABLE", path: "database.postgres.readConnection" },
    ]);
    expect(JSON.stringify(snapshot.warnings)).not.toMatch(
      /fixture-writer|DATABASE_READER_DSN|\/reader/,
    );
  },
);

it("refuses a missing PostgreSQL connection secret even with owner isolation enabled", async () => {
  await expect(
    prepare({ database: { engine: "postgres", postgres: { connection } } }, {}, true),
  ).rejects.toThrow('Environment variable "DATABASE_DSN" is missing or empty.');
});

it("skips inactive core refs and emits diagnostics", async () => {
  const snapshot = await prepare({
    memory: {
      search: {
        enabled: false,
        remote: { apiKey: { source: "env", provider: "default", id: "DISABLED_MEMORY_API_KEY" } },
      },
    },
    agents: { defaults: {} },
    gateway: {
      auth: {
        mode: "token",
        password: { source: "env", provider: "default", id: "DISABLED_GATEWAY_PASSWORD" },
      },
    },
  });

  expect(snapshot.warnings.map(({ path }) => path)).toEqual(
    expect.arrayContaining(["memory.search.remote.apiKey", "gateway.auth.password"]),
  );
});
