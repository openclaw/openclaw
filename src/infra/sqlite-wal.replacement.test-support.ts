import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { registerNodeSqliteDisposeGuard } from "./kysely-sync-cache-state.js";
import { isPostgresSqlConnection } from "./sql-connection.js";
import { onSqliteWalCheckpoint } from "./sqlite-wal-checkpoint.js";
import { flushLargeSqliteWal } from "./sqlite-wal-flush.js";
import { observeSqliteWalPeriodicWork } from "./sqlite-wal-scheduler.test-support.js";
import { registerDeferredSqliteWalWriteAdmission } from "./sqlite-wal-write-admission.js";
import { configureSqliteWalMaintenance, type SqliteWalMaintenance } from "./sqlite-wal.js";

function watchForCheckpoint(db: DatabaseSync, marker: string) {
  const prepare = db.prepare.bind(db);
  db.prepare = (sql) => {
    if (sql.startsWith("PRAGMA wal_checkpoint(")) {
      fs.writeFileSync(marker, "checkpoint");
    }
    return prepare(sql);
  };
}

const [role, databasePath, staleCloseMarker, action] = process.argv.slice(2);
assert.ok(
  role === "worker" ||
    role === "stale" ||
    role === "current" ||
    role === "startup" ||
    role === "heartbeat" ||
    role === "agent" ||
    role === "shared",
);
assert.ok(databasePath && staleCloseMarker);
if (role === "worker") {
  const worker = new Worker(new URL(import.meta.url), {
    argv: ["stale", databasePath, staleCloseMarker],
  });
  await once(worker, "online");
} else if (role === "stale") {
  const stale = new DatabaseSync(databasePath);
  setTimeout(() => {
    fs.writeFileSync(staleCloseMarker, stale.isOpen ? "open" : "closed");
    process.kill(process.pid, "SIGKILL");
  }, 5_000);
  configureSqliteWalMaintenance(stale, {
    autoCheckpointPages: 0,
    checkpointIntervalMs: 2_500,
    databaseLabel: "replacement-family-test",
    databasePath,
  });
  stale.prepare("INSERT INTO events VALUES (?)").run("stale");
  process.stdout.write("stale-ready\n");
} else if (role === "heartbeat") {
  const { acquireGatewayOwnerLease } = await import("./gateway-owner-lease.js");
  const { resolveOpenClawStateDirForDatabasePath } =
    await import("../state/openclaw-state-db.paths.js");
  const { closeOpenClawStateDatabaseByPathAsync, openOpenClawStateDatabase } =
    await import("../state/openclaw-state-db.js");
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: resolveOpenClawStateDirForDatabasePath(databasePath),
  };
  const managed = openOpenClawStateDatabase({ env });
  assert.equal(managed.path, databasePath);
  const lease = acquireGatewayOwnerLease({
    env,
    port: 18789,
    mode: "foreground",
    supervisor: null,
  });
  await lease.ready;
  await closeOpenClawStateDatabaseByPathAsync(databasePath);
  // Retire the seed writer before replacement. The heartbeat is the last handle
  // and has to close safely before Gateway release opens its own connection.
  {
    using seed = new DatabaseSync(databasePath);
    // sqlite-allow-raw -- Checkpoint only the seed so the worker retains an old WAL frame.
    assert.equal(seed.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    seed.exec("CREATE TABLE events (value TEXT PRIMARY KEY);");
    seed.prepare("INSERT INTO events VALUES (?)").run("base");
    seed.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    seed.prepare("INSERT INTO events VALUES (?)").run("stale");
  }
  const nextMessage = once(process, "message");
  process.stdout.write("stale-ready\n");
  const [message] = await nextMessage;
  assert.equal(message, "close");
  await lease.release();
  process.send?.("survived");
} else if (role === "startup") {
  const { withOpenClawStateStartupMigrationCheckpointDatabase } =
    await import("../state/openclaw-state-db.js");
  withOpenClawStateStartupMigrationCheckpointDatabase(
    (db) => {
      assert.ok(!isPostgresSqlConnection(db));
      // sqlite-allow-raw -- Seed a checkpointed database before dropping the temporary writer's WAL.
      db.exec("PRAGMA journal_mode=WAL; CREATE TABLE events (value TEXT);");
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      fs.copyFileSync(databasePath, `${databasePath}.seed`);
      db.prepare("INSERT INTO events VALUES (?)").run("stale");
      watchForCheckpoint(db, staleCloseMarker);
      fs.unlinkSync(`${databasePath}-wal`);
      fs.unlinkSync(`${databasePath}-shm`);
      if (action === "cleanup") {
        throw new Error("release failed before explicit checkpoint");
      }
    },
    {
      path: databasePath,
      env: { ...process.env, OPENCLAW_STATE_DIR: path.dirname(databasePath) },
      retireOnClose: true,
      singleStatement: true,
    },
  );
  throw new Error("temporary writeback returned");
} else if (role === "agent" || role === "shared") {
  const env = {
    ...process.env,
    OPENCLAW_STATE_DIR: path.join(path.dirname(databasePath), "state"),
  };
  const { closeOpenClawStateDatabaseByPathAsync, openOpenClawStateDatabase } =
    await import("../state/openclaw-state-db.js");
  const agent = role === "agent" ? await import("../state/openclaw-agent-db.js") : undefined;
  if (agent) {
    openOpenClawStateDatabase({ env });
  }
  const scheduled = observeSqliteWalPeriodicWork();
  let stale: DatabaseSync;
  let maintenance: SqliteWalMaintenance;
  try {
    const owner = agent
      ? agent.openOpenClawAgentDatabase({ agentId: "main", path: databasePath, env })
      : openOpenClawStateDatabase({ path: databasePath, env });
    maintenance = owner.walMaintenance;
    const database = owner.db;
    if (isPostgresSqlConnection(database)) {
      throw new Error("WAL replacement fixture requires a SQLite database");
    }
    stale = database;
  } finally {
    scheduled.restore();
  }
  const tick = scheduled.periodic;
  // sqlite-allow-raw -- The replacement must retain the canonical schema and checkpointed seed.
  stale.exec("PRAGMA wal_autocheckpoint=0; CREATE TABLE events (value TEXT PRIMARY KEY);");
  stale.prepare("INSERT INTO events VALUES (?)").run("base");
  stale.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  fs.copyFileSync(databasePath, `${databasePath}.seed`);
  stale.prepare("INSERT INTO events VALUES (?)").run("stale");
  onSqliteWalCheckpoint((checkpoint) => {
    if (checkpoint.databasePath === databasePath) {
      fs.writeFileSync(staleCloseMarker, "checkpointed");
    }
  });
  // Observe admission after the WAL guard, including Symbol.dispose. Entering
  // the wrapped close method itself is still safe until the native call.
  registerNodeSqliteDisposeGuard(stale, (phase) => {
    if (phase === "native") {
      fs.writeFileSync(staleCloseMarker, "native disposal");
    }
  });
  // Natural exit closes registered databases. Without this marker, that disposal
  // guard can impersonate the scheduled scan while a write lease is still pending.
  process.prependOnceListener("exit", () => fs.writeFileSync(staleCloseMarker, "process exit"));
  // Queue while healthy. The parent replaces the files only after this scan
  // finishes, so the queued checkpoint depends on its lease-time check.
  const flush =
    action === "deferred-flush" ? registerDeferredSqliteWalWriteAdmission(stale) : undefined;
  if (flush) {
    watchForCheckpoint(stale, staleCloseMarker);
    await tick();
  }
  const nextMessage = once(process, "message");
  process.stdout.write("stale-ready\n");
  const [message] = await nextMessage;
  if (message === "close") {
    if (agent) {
      await agent.closeOpenClawAgentDatabaseByPathAsync(databasePath, "main");
    } else {
      await closeOpenClawStateDatabaseByPathAsync(databasePath);
    }
  } else if (message === "deferred-flush") {
    assert.ok(flush);
    flush(() => fs.writeFileSync(`${staleCloseMarker}.admission`, "entered"));
  } else if (message === "log-flush") {
    await flushLargeSqliteWal(databasePath);
  } else if (message === "checkpoint") {
    maintenance.checkpoint();
  } else if (message === "dispose") {
    stale[Symbol.dispose]();
  } else {
    if (message === "deferred") {
      // The retained worker can wait for a write lease longer than a full scan interval.
      registerDeferredSqliteWalWriteAdmission(stale);
    } else {
      assert.equal(message, "tick");
    }
    await tick();
  }
  process.send?.("survived");
} else {
  const current = new DatabaseSync(databasePath);
  current.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;");
  current.prepare("INSERT INTO events VALUES (?)").run("current");
  if (action === "log-flush") {
    current.prepare("INSERT INTO events VALUES (hex(zeroblob(?)))").run(4 * 1024 * 1024);
    current.exec("DELETE FROM events WHERE length(value) > 100");
  }
  // Retain the native handle until the parent disconnects. Otherwise GC can
  // checkpoint the replacement and remove its WAL before the byte comparison.
  const disconnected = once(process, "disconnect");
  process.stdout.write("current-ready\n");
  await disconnected;
  current.close();
}
if (role === "worker" || role === "stale") {
  setInterval(() => {}, 1_000);
}
