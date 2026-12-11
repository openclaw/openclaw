import { expect } from "vitest";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { stateTest } from "./plugin-state-fixtures.test-support.js";
import { prepareCorePluginStateReplacement } from "./plugin-state-store.js";
import { replacePluginStateNamespace } from "./plugin-state-store.replacement.worker.js";

const it = stateTest("plugin-state-hybrid-identity-fence");
const entries = (value: string) => new Map([["current", value]]);
const ownerOptions = {
  ownerId: "core:openclaw-id",
  namespace: "claw",
  retention: "retained",
} as const;

async function compatibleFutureStore(header: number, floor: number) {
  const { path } = openOpenClawStateDatabase();
  await closeOpenClawStateDatabaseAsync();
  using writer = openNodeSqliteDatabase(path);
  writer.exec(
    `BEGIN IMMEDIATE; ALTER TABLE config_machine_state ADD COLUMN min_reader INTEGER; PRAGMA user_version = ${header};`,
  );
  writer
    .prepare(
      "UPDATE config_machine_state SET value_json = '44', min_reader = ?, updated_at_ms = 123 WHERE state_key = 'state.schema.contentVersion'",
    )
    .run(floor);
  writer
    .prepare("UPDATE schema_meta SET schema_version = ? WHERE meta_key = 'primary'")
    .run(header);
  writer.exec("COMMIT");
  return path;
}

function physicalMetadata(path: string) {
  using reader = openNodeSqliteDatabase(path, { readOnly: true });
  return {
    header: reader.prepare("PRAGMA user_version").get(),
    writer: reader.prepare("SELECT * FROM schema_meta").all(),
    content: reader
      .prepare("SELECT * FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'")
      .get(),
  };
}

it("publishes the ordinary store's version and identity in the same transaction", async ({
  state: _state,
}) => {
  const original = prepareCorePluginStateReplacement<string>(ownerOptions);
  await original.replace(entries("before"));
  const { path } = openOpenClawStateDatabase();
  const before = physicalMetadata(path);
  expect(before.header).toEqual({ user_version: 42 });
  expect(before.content).toMatchObject({ value_json: "42" });
  expect(before.content).not.toHaveProperty("min_reader");
  const fenced = prepareCorePluginStateReplacement<string>({
    ...ownerOptions,
    hybridIdentityReaderFence: true,
  });
  const input = fenced.prepare(entries("hybrid")).input;
  await closeOpenClawStateDatabaseAsync();
  using db = openNodeSqliteDatabase(path);
  const replace = () =>
    withEngineStoreAdmission(() =>
      runSqliteImmediateTransactionSync(db, () => replacePluginStateNamespace({ db, path }, input)),
    );
  db.exec(
    "CREATE TRIGGER refuse_identity_publication BEFORE UPDATE OF value_json ON config_machine_state WHEN NEW.state_key = 'state.schema.contentVersion' BEGIN SELECT RAISE(IGNORE); END",
  );
  expect(replace).toThrow("Failed to establish shared state owner reader floor.");
  expect(physicalMetadata(path)).toEqual(before);
  db.exec(
    "DROP TRIGGER refuse_identity_publication; CREATE TRIGGER refuse_identity_entry BEFORE INSERT ON plugin_state_entries WHEN NEW.plugin_id = 'core:openclaw-id' AND NEW.namespace = '@retained.claw' BEGIN SELECT RAISE(ABORT, 'identity entry fault'); END",
  );
  expect(replace).toThrow("identity entry fault");
  expect(physicalMetadata(path)).toEqual(before);
  db.exec("DROP TRIGGER refuse_identity_entry");
  replace();
  const after = physicalMetadata(path);
  expect(after.header).toEqual({ user_version: 43 });
  expect(after.content).toMatchObject({ value_json: "43" });
  expect(after.writer).toEqual(
    before.writer.map((row) => Object.assign({}, row, { schema_version: 43 })),
  );
  expect(
    db
      .prepare(
        "SELECT value_json FROM plugin_state_entries WHERE plugin_id = 'core:openclaw-id' AND namespace = '@retained.claw' AND entry_key = 'current'",
      )
      .get(),
  ).toEqual({ value_json: JSON.stringify("hybrid") });
});

it.for([
  { scenario: "later compatible release", header: 44 },
  { scenario: "compatible rollback with deferred header", header: 42 },
])(
  "fences first hybrid opt-in on a $scenario without replacing writer metadata",
  async ({ header }, { state: _state }) => {
    const original = prepareCorePluginStateReplacement<string>(ownerOptions);
    await original.replace(entries("before"));
    const path = await compatibleFutureStore(header, 42);
    const before = physicalMetadata(path);
    const fenced = prepareCorePluginStateReplacement<string>({
      ...ownerOptions,
      hybridIdentityReaderFence: true,
    });
    await fenced.replace(entries("hybrid"));
    expect((await fenced.entries()).map(({ value }) => value)).toEqual(["hybrid"]);
    expect(physicalMetadata(path)).toEqual({
      ...before,
      content: { ...before.content, min_reader: 43 },
    });
    await closeOpenClawStateDatabaseAsync();
    expect(
      (await prepareCorePluginStateReplacement<string>(ownerOptions).entries()).map(
        ({ value }) => value,
      ),
    ).toEqual(["hybrid"]);
    expect(physicalMetadata(path).content).toEqual({ ...before.content, min_reader: 43 });
  },
);

it("refuses a higher physical floor before changing the retained namespace", async ({
  state: _state,
}) => {
  await prepareCorePluginStateReplacement<string>(ownerOptions).replace(entries("before"));
  const path = await compatibleFutureStore(44, 44);
  const before = physicalMetadata(path);
  const fenced = prepareCorePluginStateReplacement<string>({
    ...ownerOptions,
    hybridIdentityReaderFence: true,
  });
  await expect(fenced.replace(entries("forbidden"))).rejects.toThrow();
  expect(physicalMetadata(path)).toEqual(before);
  using reader = openNodeSqliteDatabase(path, { readOnly: true });
  expect(
    reader
      .prepare(
        "SELECT value_json FROM plugin_state_entries WHERE plugin_id = 'core:openclaw-id' AND namespace = '@retained.claw' AND entry_key = 'current'",
      )
      .get(),
  ).toEqual({ value_json: JSON.stringify("before") });
});

it("refuses a suppressed floor write and rolls back a later namespace failure", async ({
  state: _state,
}) => {
  await prepareCorePluginStateReplacement<string>(ownerOptions).replace(entries("before"));
  const path = await compatibleFutureStore(44, 42);
  const before = physicalMetadata(path);
  const fenced = prepareCorePluginStateReplacement<string>({
    ...ownerOptions,
    hybridIdentityReaderFence: true,
  });
  expect((await fenced.entries()).map(({ value }) => value)).toEqual(["before"]);
  const input = fenced.prepare(entries("forbidden")).input;
  await closeOpenClawStateDatabaseAsync();
  using db = openNodeSqliteDatabase(path);
  const replace = () =>
    withEngineStoreAdmission(() =>
      runSqliteImmediateTransactionSync(db, () => replacePluginStateNamespace({ db, path }, input)),
    );
  const rows = () =>
    db
      .prepare(
        "SELECT * FROM plugin_state_entries WHERE plugin_id = 'core:openclaw-id' AND namespace = '@retained.claw'",
      )
      .all();
  const beforeRows = rows();
  db.exec(
    "CREATE TRIGGER refuse_identity_floor BEFORE UPDATE OF min_reader ON config_machine_state WHEN NEW.state_key = 'state.schema.contentVersion' BEGIN SELECT RAISE(IGNORE); END",
  );
  expect(replace).toThrow("Failed to establish shared state reader floor.");
  expect(rows()).toEqual(beforeRows);
  expect(physicalMetadata(path)).toEqual(before);
  db.exec(
    "DROP TRIGGER refuse_identity_floor; CREATE TRIGGER refuse_identity_entry BEFORE INSERT ON plugin_state_entries WHEN NEW.plugin_id = 'core:openclaw-id' AND NEW.namespace = '@retained.claw' BEGIN SELECT RAISE(ABORT, 'identity entry fault'); END",
  );
  expect(replace).toThrow("identity entry fault");
  expect(rows()).toEqual(beforeRows);
  expect(physicalMetadata(path)).toEqual(before);
});

it("rejects other owners and physical namespaces before changing rows or the reader floor", async ({
  state: _state,
}) => {
  const options = [
    { ownerId: "core:other-owner", namespace: "claw", retention: "retained" },
    { ownerId: "core:openclaw-id", namespace: "other", retention: "retained" },
    { ownerId: "core:openclaw-id", namespace: "claw", maxEntries: 10 },
  ] as const;
  const floor = () => {
    const { db } = openOpenClawStateDatabase();
    return withEngineStoreAdmission(() =>
      db
        .prepare(
          "SELECT * FROM config_machine_state WHERE state_key = 'state.schema.contentVersion'",
        )
        .get(),
    );
  };

  for (const option of options) {
    const owner = prepareCorePluginStateReplacement<string>(option);
    await owner.replace(entries("before"));
    const before = await owner.entries();
    expect(floor()).toMatchObject({ value_json: "42" });

    const fenced = prepareCorePluginStateReplacement<string>({
      ...option,
      hybridIdentityReaderFence: true,
    });
    await expect(fenced.replace(entries("forbidden"))).rejects.toMatchObject({
      message: "Failed to replace plugin state namespace.",
      cause: { message: "hybrid identity reader fence requires the OpenClaw ID SQLite owner" },
    });
    expect(await owner.entries()).toEqual(before);
    expect(floor()).toMatchObject({ value_json: "42" });
    await closeOpenClawStateDatabaseAsync();
    expect(await prepareCorePluginStateReplacement<string>(option).entries()).toEqual(before);
    expect(floor()).toMatchObject({ value_json: "42" });
  }
});
