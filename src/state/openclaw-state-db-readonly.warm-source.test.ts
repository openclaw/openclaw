import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { getSqliteRuntimeCapabilities } from "../infra/bun-sqlite-library.js";
import * as sqliteBackup from "../infra/sqlite-backup.js";
import * as reads from "./openclaw-state-db-readonly.js";
import * as state from "./openclaw-state-db.js";

const stateKey = "readonly.warm-source.fixture";
const request = { type: "tui.lastSession.read", stateKey } as const;
const insert =
  "INSERT INTO config_machine_state(state_key,value_json,updated_at_ms) VALUES (?,?,?)";
const valueJson = JSON.stringify({ source: "original native owner" });
const expectedReply = {
  ok: true,
  type: "tui.lastSession.read",
  sourceAdmitted: true,
  row: { value_json: valueJson, updated_at_ms: 1 },
};
const expectedSnapshotReply = getSqliteRuntimeCapabilities()
  .explicitSqliteCloseReleasesNativeResources
  ? expectedReply
  : { ...expectedReply, nativeCleanupFailure: { error: undefined } };
const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await state.closeOpenClawStateDatabaseAsync();
    state.closeOpenClawStateDatabaseForTest();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

function createSource() {
  const root = tempDirs.make("openclaw-warm-read-source-");
  vi.stubEnv("XDG_CACHE_HOME", path.join(root, "cache"));
  const options = {
    path: path.join(root, "state", "openclaw.sqlite"),
    env: { OPENCLAW_STATE_DIR: root, OPENCLAW_TEST_FAST: "1" },
  };
  const database = state.openOpenClawStateDatabase(options);
  database.db.prepare(insert).run(stateKey, valueJson, 1);
  const backup = vi.spyOn(sqliteBackup, "backupNodeSqliteDatabase");
  const read = () =>
    reads.withArtifactPreservingStateReads(() =>
      reads.executeExistingOpenClawStateRead(options, request),
    );
  const verifyRead = async (snapshot = false) => {
    await expect(read()).resolves.toEqual(snapshot ? expectedSnapshotReply : expectedReply);
    expect(backup).toHaveBeenCalledTimes(snapshot ? 1 : 0);
    if (snapshot) {
      expect(backup.mock.calls[0]?.[0]).toBe(database.db);
    }
    expect(database.db.isOpen).toBe(true);
  };
  return { options, database, backup, read, verifyRead };
}

it("reads the committed warm owner", () => createSource().verifyRead());

// Windows SQLite handles do not allow renaming the open native database.
it.runIf(process.platform !== "win32")(
  "keeps the original native rows when its pathname has been replaced",
  async () => {
    const { options, database, verifyRead } = createSource();
    // Keep this fixture's committed bytes in its main file before moving the pathname.
    database.db.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE");
    const originalPath = `${options.path}.original`;
    fs.renameSync(options.path, originalPath);
    const successor = "invalid successor; must never be opened or modified by this read";
    fs.writeFileSync(options.path, successor);
    try {
      await verifyRead(true);
      expect(fs.readFileSync(options.path, "utf8")).toBe(successor);
    } finally {
      fs.rmSync(options.path);
      fs.renameSync(originalPath, options.path);
    }
  },
);

it("keeps an independent read separate from its owner's uncommitted rows", async () => {
  const { database, backup, read } = createSource();
  database.db.exec("BEGIN");
  using _ = { [Symbol.dispose]: () => database.db.exec("ROLLBACK") };
  database.db
    .prepare(
      "UPDATE config_machine_state SET value_json = ?, updated_at_ms = 2 WHERE state_key = ?",
    )
    .run(JSON.stringify({ source: "uncommitted owner" }), stateKey);
  await expect(read()).resolves.toEqual(expectedReply);
  expect(database.db.isTransaction).toBe(true);
  expect(backup).not.toHaveBeenCalled();
});
