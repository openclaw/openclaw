import fs from "node:fs";
import type { Server } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { runStartupConfigPreflight } from "../commands/startup-config-preflight.js";
import { compareValidSemver } from "../infra/semver.js";
import {
  readSqliteCleanCloseSeal,
  writeSqliteCleanCloseSeal,
} from "../infra/sqlite-clean-close-seal.js";
import { retireSqliteDatabaseAdmissionForPath } from "../infra/sqlite-database-admission.js";
import { corruptSqliteIndexKey } from "../infra/sqlite-index-corruption.test-support.js";
import { sqlitePlannerStatisticsNeedRefresh } from "../infra/sqlite-planner-statistics.js";
import { migrateLegacyMediaPersistence } from "../infra/state-migrations.media-persistence.js";
import {
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
} from "../state/openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { createOpenClawDatabaseMaintenanceScope } from "../state/openclaw-state-db-async-lifecycle.js";
import { closeOpenClawStateDatabaseForTest } from "../state/openclaw-state-db.js";
import { VERSION } from "../version.js";
import { createStartupTestState, gatewayStartupOptions } from "./server-startup.test-support.js";
import { acquireGatewayE2ePortBlock, startClaimedGateway } from "./test-helpers.listener.js";

// Appends one line per whole-database integrity statement (integrity_check or quick_check
// without a table argument) on the counted path, in this process and every forked child,
// and a "listen" line when the Gateway's port starts listening. Lines are appended when a
// statement is prepared, so the line order is the order in which checks started relative
// to listen. A startup that rescans a healthy agent database costs time proportional to
// its size.
const counterSource = `
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
const whole = /PRAGMA\\s+(?:\\w+\\.)?(?:integrity_check|quick_check)\\s*(?:\\(\\s*\\d*\\s*\\))?\\s*;?\\s*$/i;
const append = (line) => {
  const out = process.env.OPENCLAW_TEST_INTEGRITY_COUNT_FILE;
  if (out) fs.appendFileSync(out, line + "\\n");
};
const record = (db, sql) => {
  if (whole.test(String(sql).trim()) && db.location() === process.env.OPENCLAW_TEST_INTEGRITY_COUNT_PATH) {
    append("check");
  }
};
for (const method of ["prepare", "exec"]) {
  const original = DatabaseSync.prototype[method];
  if (original.integrityCounted) continue;
  const counted = function (sql, ...rest) {
    record(this, sql);
    return original.call(this, sql, ...rest);
  };
  counted.integrityCounted = true;
  DatabaseSync.prototype[method] = counted;
}
`;
const counterImport = `data:text/javascript,${encodeURIComponent(counterSource)}`;
// Test modules can see wrapped builtins, and under Bun node:http servers carry their own
// listen; patch each real prototype that owns the listen the Gateway binds through.
const listenPrototypes = [
  process.getBuiltinModule("node:net").Server.prototype,
  process.getBuiltinModule("node:http").Server.prototype,
].filter((prototype) => Object.hasOwn(prototype, "listen"));
let listenMarker: { file: string; port: number } | undefined;
const previousNodeOptions = process.env.NODE_OPTIONS;
const originalMethods = (["prepare", "exec"] as const).map(
  (method) => [method, Object.getOwnPropertyDescriptor(DatabaseSync.prototype, method)] as const,
);
const originalListens = listenPrototypes.map(
  (prototype) => [prototype, Object.getOwnPropertyDescriptor(prototype, "listen")] as const,
);

beforeAll(async () => {
  // Children forked after this point load the counter; this process loads it once.
  process.env.NODE_OPTIONS = `${previousNodeOptions ?? ""} --import ${counterImport}`.trim();
  await import(counterImport);
  // The Gateway listens in this process; mark the moment its port starts accepting.
  for (const [prototype, descriptor] of originalListens) {
    // The filter above keeps only prototypes that own listen, so the descriptor holds it.
    const listen: Server["listen"] = descriptor?.value;
    prototype.listen = function (this: Server, ...args: unknown[]) {
      const marker = listenMarker;
      if (marker) {
        this.once("listening", () => {
          const address = this.address();
          if (address && typeof address === "object" && address.port === marker.port) {
            fs.appendFileSync(marker.file, "listen\n");
          }
        });
      }
      return Reflect.apply(listen, this, args) as Server;
    } as typeof listen;
  }
});
afterEach(() => {
  delete process.env.OPENCLAW_TEST_INTEGRITY_COUNT_FILE;
  delete process.env.OPENCLAW_TEST_INTEGRITY_COUNT_PATH;
  listenMarker = undefined;
});
afterAll(() => {
  for (const [method, descriptor] of originalMethods) {
    if (descriptor) {
      Object.defineProperty(DatabaseSync.prototype, method, descriptor);
    }
  }
  for (const [prototype, descriptor] of originalListens) {
    if (descriptor) {
      Object.defineProperty(prototype, "listen", descriptor);
    }
  }
  if (previousNodeOptions === undefined) {
    delete process.env.NODE_OPTIONS;
  } else {
    process.env.NODE_OPTIONS = previousNodeOptions;
  }
});

/** Change the closed store's bytes, then re-publish its seal for the new file state. */
function editSealedStore(databasePath: string, edit: (database: DatabaseSync) => void) {
  const proof = readSqliteCleanCloseSeal(databasePath, fs.statSync(databasePath, { bigint: true }));
  expect(proof).toBeDefined();
  const database = new DatabaseSync(databasePath);
  try {
    edit(database);
    database.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  } finally {
    database.close();
  }
  for (const suffix of ["-wal", "-shm"]) {
    fs.rmSync(`${databasePath}${suffix}`, { force: true });
  }
  expect(
    writeSqliteCleanCloseSeal(
      databasePath,
      proof!.schemaIdentity,
      fs.statSync(databasePath, { bigint: true }),
      proof!,
    ),
  ).toBe(true);
}

/**
 * Rows whose leftmost table b-tree path is far denser than the rest: SQLite's row estimate
 * for the table stays over ten times its real row count, so `PRAGMA optimize` reanalyzes it
 * on every pass and records the same count again. Large transcripts produce this shape.
 */
function addSkewedRows(database: DatabaseSync) {
  const insert = database.prepare(
    "INSERT INTO cache_entries(scope, key, value_json, updated_at) VALUES (?, ?, ?, 1)",
  );
  database.exec("BEGIN");
  for (let index = 0; index < 1_000; index++) {
    insert.run(
      "synthetic",
      `entry-${String(index).padStart(4, "0")}`,
      index < 400 ? "{}" : JSON.stringify({ text: "y".repeat(3_000) }),
    );
  }
  database.exec("COMMIT");
}

const CORRUPT_KEY = "synthetic-corrupt-key-0001";

type StoreShape =
  | "settled"
  | "seal-missing"
  | "statistics-reanalyzed-every-pass"
  | "written-by-previous-release"
  | "canonical-index-missing"
  | "seal-missing-statistics-corrupt-index"
  | "sealed-then-corrupt-index-statistics";

// Before SQLite 3.46 the statistics condition always answers work, and on Windows the planner
// rewrites modes on every pass (`permissions: work`); the planner test gates the same facts.
const sqliteAlwaysAnalyzes =
  (compareValidSemver(
    String(new DatabaseSync(":memory:").prepare("SELECT sqlite_version() AS v").get()?.v),
    "3.46.0",
  ) ?? -1) < 0;
const permissionsAlwaysWork = process.platform === "win32";

const shapes: Array<{ shape: StoreShape; wholeChecksBeforeListen: number }> = [
  // A permissions repair on every Windows pass sends even a sealed store through the writing pass.
  { shape: "settled", wholeChecksBeforeListen: permissionsAlwaysWork ? 1 : 0 },
  // Negative controls: no clean-close proof, or a genuine repair, keep today's single check.
  { shape: "seal-missing", wholeChecksBeforeListen: 1 },
  { shape: "canonical-index-missing", wholeChecksBeforeListen: 1 },
  // Damage behind a refresh: without reusable proof the store keeps main's writing pass, whose
  // check, index repair and recheck run before listen; a changed file never matches its seal.
  { shape: "seal-missing-statistics-corrupt-index", wholeChecksBeforeListen: 4 },
  { shape: "sealed-then-corrupt-index-statistics", wholeChecksBeforeListen: 4 },
  // Refreshes the running Gateway owns are not a reason to rescan a sealed store.
  {
    shape: "statistics-reanalyzed-every-pass",
    wholeChecksBeforeListen: permissionsAlwaysWork ? 1 : 0,
  },
  { shape: "written-by-previous-release", wholeChecksBeforeListen: permissionsAlwaysWork ? 1 : 0 },
];

it.each(shapes)(
  "starts a $shape agent database beside an unrelated legacy import after $wholeChecksBeforeListen whole-database checks",
  async ({ shape, wholeChecksBeforeListen }) => {
    const skewed = shape.includes("statistics");
    const corrupt = shape.includes("corrupt");
    await using state = await createStartupTestState("gateway-startup-agent-integrity");
    const token = "synthetic-agent-integrity-gateway-token";
    const claim = await acquireGatewayE2ePortBlock();
    await state.writeConfig({
      gateway: {
        mode: "local",
        auth: { mode: "token", token },
        port: claim.port,
        controlUi: { enabled: false },
      },
      plugins: { enabled: false },
      discovery: { mdns: { mode: "off" } },
    });
    state.applyEnv();
    const env = state.env;
    const databasePath = resolveOpenClawAgentSqlitePath({ agentId: "main", env });
    const countFile = path.join(state.stateDir, "integrity-statements.log");
    // Set before any store opens, so every child the startup forks inherits the counter.
    process.env.OPENCLAW_TEST_INTEGRITY_COUNT_FILE = countFile;
    process.env.OPENCLAW_TEST_INTEGRITY_COUNT_PATH = databasePath;
    listenMarker = { file: countFile, port: claim.port };

    // A healthy store as explicit Doctor leaves it, closed after a full check with its seal.
    const sealAfterFullCheck = async () => {
      const maintenance = createOpenClawDatabaseMaintenanceScope({ sqliteIntegrityCheck: "full" });
      try {
        maintenance.run(() => openOpenClawAgentDatabase({ agentId: "main", env }));
        closeOpenClawAgentDatabasesForTest();
      } finally {
        await maintenance.close();
      }
      closeOpenClawStateDatabaseForTest();
      retireSqliteDatabaseAdmissionForPath(databasePath);
    };
    await sealAfterFullCheck();
    if (skewed || corrupt) {
      const database = new DatabaseSync(databasePath);
      try {
        if (skewed) {
          addSkewedRows(database);
        }
        if (corrupt) {
          database
            .prepare("INSERT INTO memory_index_meta(key, value) VALUES (?, '{}')")
            .run(CORRUPT_KEY);
        }
      } finally {
        database.close();
      }
    }
    // Doctor's writing pass leaves the media receipt and planner statistics a settled store has.
    expect(
      await migrateLegacyMediaPersistence({
        env,
        configuredAgentDatabaseTargets: [{ agentId: "main", path: databasePath }],
      }),
    ).toMatchObject({ warnings: [] });
    closeOpenClawAgentDatabasesForTest();
    await sealAfterFullCheck();
    expect(
      readSqliteCleanCloseSeal(databasePath, fs.statSync(databasePath, { bigint: true })),
    ).toBeDefined();
    {
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try {
        // Doctor's own refresh does not settle this shape; every other shape is settled.
        expect(sqlitePlannerStatisticsNeedRefresh(database)).toBe(skewed || sqliteAlwaysAnalyzes);
      } finally {
        database.close();
      }
    }
    if (corrupt) {
      // Damage one index key in place; the file changes, so any earlier seal no longer matches.
      corruptSqliteIndexKey(
        databasePath,
        "sqlite_autoindex_memory_index_meta_1",
        CORRUPT_KEY,
        `${CORRUPT_KEY.slice(0, -1)}~`,
      );
    }
    if (shape === "seal-missing" || shape === "seal-missing-statistics-corrupt-index") {
      fs.unlinkSync(`${databasePath}.seal`);
    } else if (shape === "written-by-previous-release") {
      editSealedStore(databasePath, (database) =>
        database.exec("UPDATE schema_meta SET app_version = '2026.1.1' WHERE meta_key = 'primary'"),
      );
    } else if (shape === "canonical-index-missing") {
      editSealedStore(databasePath, (database) =>
        database.exec("DROP INDEX idx_agent_cache_updated"),
      );
    }
    // An unrelated legacy import sends boot through Doctor's migration graph.
    const legacy = path.join(state.stateDir, "tui", "last-session.json");
    fs.mkdirSync(path.dirname(legacy));
    fs.writeFileSync(
      legacy,
      JSON.stringify({ terminal: { sessionKey: "agent:main:tui-123", updatedAt: 100 } }),
    );
    // Only the measured start counts; the fixture's own sealing checks came before.
    fs.rmSync(countFile, { force: true });

    const server = await startClaimedGateway(claim, async () => {
      const preflight = await runStartupConfigPreflight({ gateway: true, observe: false });
      try {
        const { startGatewayServer } = await import("./server.js");
        return await startGatewayServer(claim.port, {
          ...gatewayStartupOptions(token),
          startupConfigSnapshotRead: preflight,
        });
      } finally {
        await preflight.pluginCache?.[Symbol.asyncDispose]();
      }
    });
    try {
      const lines = fs.readFileSync(countFile, "utf8").split("\n").filter(Boolean);
      const listen = lines.indexOf("listen");
      expect(listen).toBeGreaterThanOrEqual(0);
      expect(lines.slice(0, listen).filter((line) => line === "check")).toHaveLength(
        wholeChecksBeforeListen,
      );
      expect(fs.existsSync(legacy)).toBe(false);
      expect((await fetch(`http://127.0.0.1:${claim.port}/readyz`)).status).toBe(200);
      // The serving Gateway's own open rewrote the writer version that boot left to it.
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(
          database.prepare("SELECT app_version FROM schema_meta WHERE meta_key = 'primary'").get(),
        ).toEqual({ app_version: VERSION });
      } finally {
        database.close();
      }
    } finally {
      await server.close();
    }
  },
);
