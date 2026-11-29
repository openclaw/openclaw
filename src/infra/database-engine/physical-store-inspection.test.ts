import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import * as readOnlyLocation from "../sqlite-readonly-location.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../sqlite-schema-facts.js";
import { openEngineStore } from "./open.js";
import { readBackupEngineInProcess } from "./physical-store-inspection.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);
afterEach(() => vi.restoreAllMocks());

const schema = { id: "fixture", version: 1, sqlite: "CREATE TABLE fixture_rows (id TEXT)" };

/** Creates an anchor through the engine store opener, the writer every fresh store uses. */
function writeAnchorThroughOpener(file: string) {
  const anchor = openNodeSqliteDatabase(file);
  try {
    openEngineStore({
      anchor,
      schema: { ...schema, postgres: "CREATE TABLE fixture_rows (id TEXT)" },
      input: { connection: "postgresql://127.0.0.1:1/unreachable", schemaPrefix: "fixture" },
      prepareAnchor: () => {},
      openSqlite: () => {
        throw new Error("Must not bootstrap SQLite");
      },
      inspectSqlite: () => {
        admitSqliteSchema(anchor);
        const tables = getAdmittedSqliteSchemaFacts(anchor)?.tables ?? new Set<string>();
        return {
          hasExistingData: [...tables].some((name) => name !== "openclaw_engine_anchor"),
          hasEngineAnchor: tables.has("openclaw_engine_anchor"),
        };
      },
    });
  } catch {
    // The unreachable server fails the connection after the anchor transaction committed.
  } finally {
    anchor.close();
  }
}

it("probes a real anchor and skips the private copy only for a versioned store", async () => {
  const root = fs.realpathSync(dirs.make("physical-store-probe-"));
  const anchor = path.join(root, "anchor.sqlite");
  writeAnchorThroughOpener(anchor);
  {
    using db = new DatabaseSync(anchor, { readOnly: true });
    expect(db.prepare("SELECT engine FROM openclaw_engine_anchor").all()).toEqual([
      { engine: "postgres" },
    ]);
    // The writer's guarantee the probe relies on: anchors keep header version zero.
    expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: 0 });
  }
  const versioned = path.join(root, "versioned.sqlite");
  {
    using db = new DatabaseSync(versioned);
    db.exec("PRAGMA user_version = 17; CREATE TABLE payload(value BLOB);");
    db.exec("INSERT INTO payload VALUES (zeroblob(2097152));");
  }
  const copies = vi.spyOn(readOnlyLocation, "prepareSqliteReadOnlyCopyInProcess");
  const before = [anchor, versioned].map((file) => fs.readFileSync(file));

  await expect(readBackupEngineInProcess(versioned, true)).resolves.toEqual({ engine: "sqlite" });
  expect(copies).not.toHaveBeenCalled();
  await expect(readBackupEngineInProcess(anchor, true)).resolves.toMatchObject({
    engine: "postgres",
    namespace: expect.stringMatching(/^fixture_/u),
  });
  expect(copies.mock.calls.map(([file]) => file)).toEqual([anchor]);
  expect([anchor, versioned].map((file) => fs.readFileSync(file))).toEqual(before);
});

it.each([
  ["schema page", 100, 400],
  ["table page", 4096 * 3 + 8, 4096 * 3 + 512],
] as const)(
  "leaves a versioned store with a corrupt %s to the capture's check and removes Doctor's copy",
  async (_page, from, to) => {
    const root = fs.realpathSync(dirs.make("physical-store-corrupt-"));
    const stateDir = path.join(root, "state");
    const shared = path.join(stateDir, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(shared), { recursive: true, mode: 0o700 });
    {
      using db = new DatabaseSync(shared);
      db.exec("PRAGMA user_version = 17; CREATE TABLE payload(value TEXT);");
      const insert = db.prepare("INSERT INTO payload VALUES (?)");
      for (let index = 0; index < 2000; index++) {
        insert.run(`row-${index}-${"x".repeat(200)}`);
      }
    }
    // The 100-byte header stays intact. On main the probe noticed schema-page damage first;
    // now the capture's integrity check reports both, and Doctor removes its incomplete copy.
    const bytes = fs.readFileSync(shared);
    bytes.fill(0xa5, from, to);
    fs.writeFileSync(shared, bytes);
    const registry = await import("../../plugins/doctor-contract-preparation.js");
    vi.spyOn(registry, "preparePluginDoctorMigrationBackupResources").mockResolvedValue({
      resources: [],
      deferredPluginIds: new Set(),
      notices: [],
      assertCurrent: () => {},
    });
    const { createOpenClawDatabaseMaintenanceScope } =
      await import("../../state/openclaw-state-db-async-lifecycle.js");
    const { captureUpdateRecoveryBaseline } =
      await import("../update-recovery-baseline-capture.js");
    const { resolveUpdateCaptureRoot } = await import("../update-capture-paths.js");
    const scope = createOpenClawDatabaseMaintenanceScope({
      schemaMaintenance: true,
      assertOwnerCurrent: () => {},
      assertDatabaseAccess: () => {},
    });
    const env = {
      ...process.env,
      HOME: root,
      OPENCLAW_HOME: root,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    };
    let failure: unknown;
    try {
      failure = await scope
        .run(() =>
          captureUpdateRecoveryBaseline({
            runId: "doctor-corrupt",
            installRoot: root,
            env,
            drivers: [],
            assertCurrent: () => {},
            acquisition: { mode: "maintenance-owner" },
            discardIncompleteOnFailure: { assertCurrent: () => {} },
          }),
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
    } finally {
      await scope.close();
    }
    const messages = collectNestedErrorCandidates(failure).map((error) => String(error));
    expect(messages[0]).toContain("incomplete copy removed");
    expect(messages.some((message) => /malformed|integrity/iu.test(message))).toBe(true);
    expect(fs.existsSync(path.join(resolveUpdateCaptureRoot(stateDir), "doctor-corrupt"))).toBe(
      false,
    );
    expect(fs.readFileSync(shared)).toEqual(bytes);
  },
);
