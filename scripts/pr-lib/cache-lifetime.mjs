import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";

const deferCacheCollection = process.env.OPENCLAW_PR_DEFER_CACHE_COLLECTION;
if (deferCacheCollection !== undefined && deferCacheCollection !== "1") {
  throw new Error("OPENCLAW_PR_DEFER_CACHE_COLLECTION must be 1 or unset.");
}

// Older frozen collectors recognize neither namespace. Their PID-only policy
// cannot safely collect an operation whose supervisor exited before its children.
export const ANCHOR_PREFIX = "openclaw-pr-anchor-v3.";
export const dependencyCacheRoot = () => {
  let path = join(realpathSync(homedir()), ".cache/openclaw/pr-dependencies");
  const missing = [];
  while (!existsSync(path)) {
    missing.unshift(basename(path));
    path = dirname(path);
  }
  const cache = join(realpathSync(path), ...missing, "v3");
  const present = lstatSync(cache, { throwIfNoEntry: false });
  // Ancestor aliases are supported, but aliasing the namespace itself would
  // rebase legacy-cache recognition and let an unheld donor look external.
  if (present && (!present.isDirectory() || realpathSync(cache) !== cache)) {
    throw new Error(`Unsafe PR dependency cache namespace: ${cache}`);
  }
  return cache;
};

function directory(path) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isDirectory() ||
    realpathSync(path) !== resolve(path) ||
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o7777n) !== 0o700n
  ) {
    throw new Error(`Unsafe PR lifetime directory: ${path}`);
  }
  return stat;
}

function same(left, right) {
  return ["dev", "ino", "uid", "mode"].every((key) => left[key] === right[key]);
}

export function claimCreatedAnchor(path, creatorPid) {
  const current = directory(path);
  const held = fstatSync(9, { bigint: true });
  if (!basename(path).startsWith(`${ANCHOR_PREFIX}${creatorPid}.`) || !same(current, held)) {
    throw new Error("PR anchor creation descriptor differs");
  }
  return { path: resolve(path), dev: held.dev, ino: held.ino, uid: held.uid, mode: held.mode };
}

function assertAnchor(anchor) {
  if (!same(directory(anchor.path), anchor) || !same(fstatSync(9, { bigint: true }), anchor)) {
    throw new Error("PR anchor creation evidence changed");
  }
}

// This owner runs before selecting/installing package dependencies. Kysely here
// would create a bootstrap cycle; use only node:sqlite's synchronous primitives.
const ledgers = new WeakMap();
const ledgerName = "lifetime.sqlite";
const identityKeys = ["dev", "ino", "uid", "mode"];
const identityValues = (stat) => identityKeys.map((key) => String(stat[key]));
const anchorKey = (row) => JSON.stringify([row.anchor_path, row.anchor_dev, row.anchor_ino]);
const rowMatches = (row, prefix, stat) =>
  identityKeys.every((key) => row[`${prefix}${key}`] === String(stat[key]));

const ledgerSchema = `
          CREATE TABLE owner (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            cache_dev TEXT NOT NULL, cache_ino TEXT NOT NULL,
            cache_uid TEXT NOT NULL, cache_mode TEXT NOT NULL,
            db_dev TEXT NOT NULL, db_ino TEXT NOT NULL,
            db_uid TEXT NOT NULL, db_mode TEXT NOT NULL,
            sequence INTEGER NOT NULL DEFAULT 0
          ) STRICT;
          CREATE TABLE installations (
            key TEXT PRIMARY KEY,
            dev TEXT NOT NULL, ino TEXT NOT NULL, uid TEXT NOT NULL, mode TEXT NOT NULL,
            settled INTEGER NOT NULL CHECK (settled IN (0, 1)),
            last_used INTEGER NOT NULL
          ) STRICT;
          CREATE TABLE holds (
            entry_key TEXT NOT NULL REFERENCES installations(key),
            anchor_path TEXT NOT NULL, anchor_dev TEXT NOT NULL, anchor_ino TEXT NOT NULL,
            anchor_uid TEXT NOT NULL, anchor_mode TEXT NOT NULL,
            PRIMARY KEY (entry_key, anchor_path, anchor_dev, anchor_ino)
          ) STRICT;
        `;

// Additive, same-version bookkeeping: frozen v3 readers still own their holds.
const lifetimeSchema = `
  CREATE TABLE IF NOT EXISTS pending_lifetimes (
    anchor_path TEXT NOT NULL, anchor_dev TEXT NOT NULL, anchor_ino TEXT NOT NULL,
    anchor_uid TEXT NOT NULL, anchor_mode TEXT NOT NULL,
    lease_path TEXT NOT NULL, creator_pid INTEGER NOT NULL, created_ms INTEGER NOT NULL,
    PRIMARY KEY (anchor_path, anchor_dev, anchor_ino)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS operation_lifetimes (
    anchor_path TEXT NOT NULL, anchor_dev TEXT NOT NULL, anchor_ino TEXT NOT NULL,
    anchor_uid TEXT NOT NULL, anchor_mode TEXT NOT NULL,
    lease_path TEXT NOT NULL, dev TEXT NOT NULL, ino TEXT NOT NULL,
    uid TEXT NOT NULL, mode TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (anchor_path, anchor_dev, anchor_ino)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dependency_transitions (
    path TEXT PRIMARY KEY, entry_key TEXT NOT NULL, kind TEXT NOT NULL,
    anchor_path TEXT, anchor_dev TEXT, anchor_ino TEXT,
    dev TEXT, ino TEXT, uid TEXT, mode TEXT
  ) STRICT;
`;

// Creator retirement can remove this module's source tree before settlement.
const lifetimeProcessSource = readFileSync(
  new URL("./cache-lifetime-process.py", import.meta.url),
  "utf8",
);

const lifetimeTimeoutMs = 60_000;

function retirementOperation(timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw Object.assign(new Error("Expected a positive selected retirement timeout"), {
      retirement: { reason: "invalid-timeout" },
    });
  }
  // Ordinary readers wait at most one lifetime inspection for a live owner.
  const total = Math.min(timeoutMs, lifetimeTimeoutMs);
  return {
    deadline: performance.now() + total,
    teardownMs: Math.min(1_000, Math.max(1, Math.floor(total / 10))),
    workerUncertain: false,
    committed: false,
    stage: "not-detached",
    ownerRelease: "not-attempted",
    mutexClosed: false,
  };
}

function retirementRemaining(operation) {
  const remaining = Math.floor(operation.deadline - performance.now() - operation.teardownMs);
  if (remaining < 1) {
    throw Object.assign(new Error("PR dependency retirement deadline expired"), {
      retirement: { reason: "operation-timeout", committed: operation.committed },
    });
  }
  return remaining;
}

function processLifetime(command, payload, mutexFd, selected) {
  const stdio = ["pipe", "pipe", "pipe"];
  if (mutexFd !== undefined) {
    while (stdio.length < 6) {
      stdio.push("ignore");
    }
    stdio.push(mutexFd);
  }
  const remaining = selected ? retirementRemaining(selected) : undefined;
  const result = spawnSync(
    "python3",
    ["-I", "-B", "-c", lifetimeProcessSource, ...(Array.isArray(command) ? command : [command])],
    {
      // Shared-lock acquisition reads only its inherited FD. Writing "null"
      // can race that short-lived helper's exit and turn success into EPIPE.
      input:
        payload === null
          ? undefined
          : JSON.stringify(
              selected
                ? {
                    ...payload,
                    timeoutMs: remaining,
                    ...(mutexFd === undefined ? {} : { mutexFd: 6 }),
                  }
                : payload,
            ),
      encoding: "utf8",
      stdio,
      timeout: selected ? remaining + selected.teardownMs : lifetimeTimeoutMs,
      ...(selected ? { killSignal: "SIGKILL" } : {}),
    },
  );
  if (result.error || result.signal || result.status !== 0) {
    if (selected) {
      selected.workerUncertain = true;
      throw Object.assign(new Error("PR dependency retirement worker unavailable"), {
        retirement: {
          workerUncertain: true,
          reason: "process-census-unavailable",
          census: { phase: "capture", category: "worker-unavailable" },
        },
      });
    }
    throw new Error(
      `PR dependency lifetime inspection failed: ${result.stderr || result.error || result.status}`,
    );
  }
  try {
    const response = JSON.parse(result.stdout || "null");
    if (selected && response?.incompleteChild === true) {
      selected.workerUncertain = true;
    }
    return response;
  } catch (error) {
    if (selected) {
      selected.workerUncertain = true;
      throw Object.assign(
        new Error("PR dependency retirement worker reply is invalid", { cause: error }),
        {
          retirement: { reason: "process-census-unavailable", workerUncertain: true },
        },
      );
    }
    throw error;
  }
}

function recordLifetime(context, anchor) {
  const path = process.env.OPENCLAW_PR_LIFETIME_FILE;
  if (!path) {
    return;
  }
  if (dirname(path) !== context.cache || !/^lifetime-[0-9]+-[a-f0-9-]+$/.test(basename(path))) {
    throw new Error("PR lifetime file is outside the cache");
  }
  const file = physicalFile(path);
  if (!same(file, fstatSync(7, { bigint: true }))) {
    throw new Error("PR lifetime descriptor changed");
  }
  const existing = context.db
    .prepare(
      "SELECT * FROM operation_lifetimes WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
    )
    .get(anchor.path, String(anchor.dev), String(anchor.ino));
  if (existing) {
    if (existing.lease_path !== path || !rowMatches(existing, "", file) || existing.retired) {
      throw new Error("PR operation lifetime changed");
    }
    return;
  }
  context.db
    .prepare("INSERT INTO operation_lifetimes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)")
    .run(anchor.path, ...identityValues(anchor), path, ...identityValues(file));
}

function localLease(anchor) {
  return join(anchor.path, ".pr-bootstrap", "lifetime");
}

class CacheDeviceChanged extends Error {}

function createDependencyLifetime(anchor, creatorPid, localCleanup) {
  try {
    return createLedgerLifetime(anchor, creatorPid);
  } catch (error) {
    if (!localCleanup || !(error instanceof CacheDeviceChanged)) {
      throw error;
    }
    assertAnchor(anchor);
    const path = localLease(anchor);
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    console.error(
      "PR dependency cache device changed; using installed dependencies only. To restore the cache, see scripts/pr dependency-cache-recover.",
    );
    return path;
  }
}

function createLedgerLifetime(anchor, creatorPid) {
  const cache = dependencyCacheRoot();
  return withDependencyCacheLock(cache, (lock) => {
    assertAnchor(anchor);
    const context = ledger(lock);
    const path = join(cache, `lifetime-${creatorPid}-${randomUUID()}`);
    // Commit before creating the file: SIGKILL on either side leaves replayable
    // bootstrap intent. No dependency operation starts before shared-lock registration.
    transaction(context, () => {
      context.db
        .prepare("INSERT INTO pending_lifetimes VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(anchor.path, ...identityValues(anchor), path, creatorPid, Date.now());
    });
    closeSync(openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600));
    return path;
  });
}

function registerDependencyLifetime(anchor) {
  if (process.env.OPENCLAW_PR_LIFETIME_FILE === localLease(anchor)) {
    if (!same(physicalFile(localLease(anchor)), fstatSync(7, { bigint: true }))) {
      throw new Error("PR lifetime descriptor changed");
    }
    return;
  }
  withDependencyCacheLock(dependencyCacheRoot(), (lock) => {
    assertAnchor(anchor);
    const context = ledger(lock);
    transaction(context, () => {
      const pending = context.db
        .prepare(
          "SELECT * FROM pending_lifetimes WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
        )
        .get(anchor.path, String(anchor.dev), String(anchor.ino));
      if (
        !pending ||
        pending.lease_path !== process.env.OPENCLAW_PR_LIFETIME_FILE ||
        !rowMatches(pending, "anchor_", anchor)
      ) {
        throw new Error("PR pending lifetime changed");
      }
      recordLifetime(context, anchor);
      context.db
        .prepare("DELETE FROM pending_lifetimes WHERE lease_path = ?")
        .run(pending.lease_path);
    });
  });
}

function physicalFile(path) {
  const stat = lstatSync(path, { bigint: true });
  if (
    !stat.isFile() ||
    stat.uid !== BigInt(process.getuid()) ||
    (stat.mode & 0o7777n) !== 0o600n ||
    stat.nlink !== 1n ||
    realpathSync(path) !== resolve(path)
  ) {
    throw new Error(`Unsafe PR dependency ledger file: ${path}`);
  }
  return stat;
}

function assertLedgerFiles(cache, identity, path, file, fd) {
  if (
    !same(directory(cache), identity) ||
    !same(physicalFile(path), file) ||
    !same(fstatSync(fd, { bigint: true }), file)
  ) {
    throw new Error("PR dependency ledger identity changed; retain installations");
  }
  for (const name of readdirSync(cache).filter((entry) => entry.startsWith(`${ledgerName}-`))) {
    if (name !== `${ledgerName}-journal`) {
      throw new Error(`Unknown PR dependency ledger auxiliary file: ${name}`);
    }
    physicalFile(join(cache, name));
  }
}

function transaction(context, operation, initialize = false, selected) {
  const { db } = context;
  db.exec("BEGIN IMMEDIATE");
  const committed = selected?.committed;
  try {
    if (!initialize) {
      assertLedgerOwner(context);
    }
    const result = operation();
    if (selected && selected.committed !== true) selected.committed = "unknown";
    db.exec("COMMIT");
    if (selected) selected.committed = true;
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
      if (selected) selected.committed = committed;
    } catch (rollback) {
      // oxlint-disable-next-line preserve-caught-error -- Aggregate cause preserves both the operation and rollback failures.
      throw new Error("PR dependency ledger rollback failed; retain installations", {
        cause: new AggregateError([error, rollback]),
      });
    }
    throw error;
  }
}

function openLedger(
  cache,
  cacheIdentity,
  create,
  readOnly,
  recovery = false,
  existingOnly = false,
) {
  const path = join(cache, ledgerName);
  // Opening a hot journal could repair the database before the sealed preimage
  // is checked. Explicit maintenance never adopts unfinished SQL work.
  if (
    (recovery || existingOnly) &&
    readdirSync(cache).some((name) => name.startsWith(`${ledgerName}-`))
  ) {
    const operation = recovery ? "recovery" : "retirement";
    throw new Error(`PR dependency ${operation} requires a journal-free ledger`);
  }
  const fd = openSync(
    path,
    (create ? constants.O_RDWR | constants.O_CREAT | constants.O_EXCL : constants.O_RDONLY) |
      constants.O_NOFOLLOW,
    0o600,
  );
  let db;
  try {
    const file = physicalFile(path);
    assertLedgerFiles(cache, cacheIdentity, path, file, fd);
    db = new DatabaseSync(path, { timeout: 0, allowExtension: false, readOnly });
    assertLedgerFiles(cache, cacheIdentity, path, file, fd);
    if (create) {
      db.exec("PRAGMA journal_mode=DELETE");
    }
    if (db.prepare("PRAGMA journal_mode").get().journal_mode !== "delete") {
      throw new Error("PR dependency ledger requires DELETE journaling");
    }
    db.exec("PRAGMA synchronous=EXTRA");
    if (db.prepare("PRAGMA synchronous").get().synchronous !== 3) {
      throw new Error("PR dependency ledger requires EXTRA synchronization");
    }
    const context = { cache, cacheIdentity, path, file, fd, db };
    if (create) {
      transaction(
        context,
        () => {
          db.exec(ledgerSchema);
          db.prepare("INSERT INTO owner VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, 0)").run(
            ...identityValues(cacheIdentity),
            ...identityValues(file),
          );
        },
        true,
      );
    }
    // Only the explicit sealed recovery path may admit a mismatched owner.
    // It validates the complete preimage inside its synchronous transaction.
    if (!recovery) {
      assertLedgerOwner(context);
      if (!readOnly && !existingOnly) {
        db.exec(lifetimeSchema);
      }
    }
    assertLedgerFiles(cache, cacheIdentity, path, file, fd);
    return context;
  } catch (error) {
    try {
      db?.close();
    } finally {
      closeSync(fd);
    }
    throw error;
  }
}

function closeLedger(context) {
  try {
    context.db.close();
  } finally {
    try {
      assertLedgerFiles(
        context.cache,
        context.cacheIdentity,
        context.path,
        context.file,
        context.fd,
      );
    } finally {
      closeSync(context.fd);
    }
  }
}

function ledger(lock) {
  const context = ledgers.get(lock);
  if (
    !context ||
    !same(directory(context.lockPath), context.lockIdentity) ||
    !same(directory(context.owner), context.ownerIdentity)
  ) {
    throw new Error("PR cache metadata lock ownership changed");
  }
  assertLedgerFiles(context.cache, context.cacheIdentity, context.path, context.file, context.fd);
  return context;
}

function installation(context, entry) {
  const identity = entryIdentity(context.cache, entry);
  const row = context.db.prepare("SELECT * FROM installations WHERE key = ?").get(basename(entry));
  if (!row || !rowMatches(row, "", identity)) {
    throw new Error("PR dependency installation ledger differs; retain installation");
  }
  return { identity, row };
}

function anchorRows(db, anchor) {
  return db
    .prepare(
      "SELECT * FROM holds WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ? ORDER BY entry_key",
    )
    .all(anchor.path, String(anchor.dev), String(anchor.ino));
}

function assertHold(row, anchor) {
  if (row.anchor_path !== anchor.path || !rowMatches(row, "anchor_", anchor)) {
    throw new Error("PR dependency hold identity changed; retain it");
  }
}

function acquire(context, entry, anchor, fresh, stage) {
  const identity = entryIdentity(context.cache, entry);
  assertAnchor(anchor);
  if (!fresh) {
    installation(context, entry);
  }
  transaction(context, () => {
    recordLifetime(context, anchor);
    if (fresh) {
      context.db
        .prepare("INSERT INTO installations VALUES (?, ?, ?, ?, ?, 0, 0)")
        .run(basename(entry), ...identityValues(identity));
    } else {
      const row = context.db
        .prepare("SELECT * FROM installations WHERE key = ?")
        .get(basename(entry));
      if (!row || !rowMatches(row, "", identity)) {
        throw new Error("PR dependency installation ledger changed");
      }
    }
    const existing = context.db
      .prepare(
        "SELECT * FROM holds WHERE entry_key = ? AND anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
      )
      .get(basename(entry), anchor.path, String(anchor.dev), String(anchor.ino));
    if (existing) {
      assertHold(existing, anchor);
    } else {
      context.db
        .prepare("INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)")
        .run(basename(entry), anchor.path, ...identityValues(anchor));
    }
    context.db.exec("UPDATE owner SET sequence = sequence + 1 WHERE id = 1");
    context.db
      .prepare(
        "UPDATE installations SET settled = 0, last_used = (SELECT sequence FROM owner WHERE id = 1) WHERE key = ?",
      )
      .run(basename(entry));
    if (stage) {
      context.db.prepare("DELETE FROM dependency_transitions WHERE path = ?").run(stage);
    }
  });
}

function assertLedgerOwner(context) {
  // Earlier PR-format ledgers cannot distinguish a retained path from a later
  // anchor reusing its inode. Refuse that layout rather than adopting its holds.
  const expectedHoldKey = ["entry_key", "anchor_path", "anchor_dev", "anchor_ino"];
  const holdKey = context.db
    .prepare("PRAGMA table_info(holds)")
    .all()
    .filter((column) => column.pk > 0)
    .toSorted((left, right) => left.pk - right.pk);
  if (
    holdKey.length !== expectedHoldKey.length ||
    holdKey.some(
      (column, index) => column.pk !== index + 1 || column.name !== expectedHoldKey[index],
    )
  ) {
    throw new Error("PR dependency hold ledger layout differs; retain installations");
  }
  const owner = context.db.prepare("SELECT * FROM owner WHERE id = 1").get();
  const { cacheIdentity, file } = context;
  const mismatch = "PR dependency ledger owner differs; retain installations";
  if (
    !owner ||
    context.db.prepare("PRAGMA user_version").get().user_version !== 0 ||
    context.db.prepare("PRAGMA foreign_keys").get().foreign_keys !== 1
  ) {
    throw new Error(mismatch);
  }
  if (!rowMatches(owner, "cache_", cacheIdentity) || !rowMatches(owner, "db_", file)) {
    const dev = owner.cache_dev;
    if (
      /^[0-9]+$/.test(dev) &&
      dev === owner.db_dev &&
      cacheIdentity.dev === file.dev &&
      rowMatches(owner, "cache_", { ...cacheIdentity, dev }) &&
      rowMatches(owner, "db_", { ...file, dev })
    ) {
      throw new CacheDeviceChanged(`${mismatch}. See scripts/pr dependency-cache-recover.`);
    }
    throw new Error(mismatch);
  }
}

export function withDependencyCacheLock(cache, operation) {
  return withCacheOwner(cache, operation, true);
}

const identityRecord = (stat) =>
  Object.fromEntries(identityKeys.map((key) => [key, String(stat[key])]));

const lifetimeRecoveryTables = {
  pending_lifetimes: "anchor_path, anchor_dev, anchor_ino",
  operation_lifetimes: "anchor_path, anchor_dev, anchor_ino",
  dependency_transitions: "path",
};

function recoverySnapshot(db) {
  const rows = (sql) =>
    db
      .prepare(sql)
      .all()
      .map((row) => Object.assign({}, row));
  const additional = db
    .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_lifetimes'")
    .get()
    ? Object.fromEntries(
        Object.entries(lifetimeRecoveryTables).map(([table, order]) => [
          table,
          rows(`SELECT * FROM ${table} ORDER BY ${order}`),
        ]),
      )
    : {};
  return {
    ...(Object.values(additional).some((items) => items.length) ? additional : {}),
    owner: rows("SELECT * FROM owner ORDER BY id"),
    installations: rows("SELECT * FROM installations ORDER BY key"),
    holds: rows("SELECT * FROM holds ORDER BY entry_key, anchor_path, anchor_dev, anchor_ino"),
  };
}

function assertRecoverySchema(db, operation = "recovery") {
  const schema = (database) =>
    database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").all();
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec(ledgerSchema);
    const additional = Boolean(
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_lifetimes'").get(),
    );
    if (additional) {
      expected.exec(lifetimeSchema);
    }
    const integrity = db.prepare("PRAGMA quick_check").all();
    if (
      !isDeepStrictEqual(schema(db), schema(expected)) ||
      db.prepare("PRAGMA user_version").get().user_version !== 0 ||
      db.prepare("PRAGMA foreign_keys").get().foreign_keys !== 1 ||
      integrity.length !== 1 ||
      integrity[0].quick_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").all().length !== 0
    ) {
      throw new Error(`PR dependency ${operation} ledger schema or integrity differs`);
    }
    return additional;
  } finally {
    expected.close();
  }
}

// Device numbers are not durable volume identities. Only an operator-reviewed
// exact-state adoption may change them; ordinary opens must still reject drift.
export function recoverDependencyCache(planPath, planSha256) {
  const bytes = readFileSync(planPath);
  if (
    !/^[a-f0-9]{64}$/.test(planSha256) ||
    createHash("sha256").update(bytes).digest("hex") !== planSha256
  ) {
    throw new Error("PR dependency recovery plan seal differs");
  }
  const plan = JSON.parse(bytes);
  const cache = dependencyCacheRoot();
  if (
    plan.version !== 1 ||
    plan.cache !== cache ||
    typeof plan.reason !== "string" ||
    !plan.reason.trim() ||
    !Array.isArray(plan.before?.owner) ||
    plan.before.owner.length !== 1 ||
    !Array.isArray(plan.before.installations) ||
    !Array.isArray(plan.before.holds)
  ) {
    throw new Error("Invalid PR dependency recovery plan");
  }
  return withCacheOwner(
    cache,
    (lock) => {
      const context = ledger(lock);
      const beforeOwner = plan.before.owner[0];
      const oldDevice = beforeOwner.cache_dev;
      const newDevice = String(context.cacheIdentity.dev);
      // Operator plans retain stage custody outside SQL. Device adoption must
      // neither restore nor drain them, including after a lost reply.
      const stages = Object.hasOwn(plan, "operatorStages") ? plan.operatorStages : [];
      if (
        !Array.isArray(stages) ||
        !isDeepStrictEqual(
          stages.map((stage) => stage.path),
          [...new Set(stages.map((stage) => stage.path))].toSorted((left, right) =>
            left.localeCompare(right),
          ),
        )
      ) {
        throw new Error("Invalid PR recovery operator-stage inventory");
      }
      const previous = {
        cache,
        cacheIdentity: Object.fromEntries(
          identityKeys.map((key) => [key, beforeOwner[`cache_${key}`]]),
        ),
        file: Object.fromEntries(identityKeys.map((key) => [key, beforeOwner[`db_${key}`]])),
      };
      const displaced = new Map();
      const generations = new Set();
      const stageInodes = new Set();
      for (const stage of stages) {
        const reviewed = stage.plan;
        if (
          !reviewed ||
          !/^[a-f0-9]{64}$/.test(reviewed.key) ||
          !Number.isSafeInteger(reviewed.lastUsed) ||
          reviewed.lastUsed < 1 ||
          !Number.isSafeInteger(beforeOwner.sequence) ||
          reviewed.lastUsed > beforeOwner.sequence
        ) {
          throw new Error("Invalid PR recovery retirement plan");
        }
        const canonical = retirementPlan(
          previous,
          reviewed.key,
          reviewed.installation,
          reviewed.lastUsed,
        );
        const path = retirementStage(context, canonical);
        if (Object.hasOwn(reviewed, "stage")) canonical.stage = path;
        const generation = reviewed.key + ":" + reviewed.lastUsed;
        if (
          !isDeepStrictEqual(canonical, reviewed) ||
          path !== stage.path ||
          reviewed.installation.dev !== oldDevice ||
          generations.has(generation) ||
          stageInodes.has(reviewed.installation.ino)
        ) {
          throw new Error("PR recovery operator-stage plan or identity differs");
        }
        generations.add(generation);
        stageInodes.add(reviewed.installation.ino);
        const row = plan.before.installations.find(({ key }) => key === reviewed.key);
        const precommit =
          row && rowMatches(row, "", reviewed.installation) && row.last_used === reviewed.lastUsed;
        if (precommit) {
          if (
            row.settled !== 1 ||
            stage.counterpart !== null ||
            displaced.has(row.key) ||
            stage.side !== "precommit" ||
            plan.before.holds.some(({ entry_key }) => entry_key === row.key) ||
            plan.before.dependency_transitions?.some(({ entry_key }) => entry_key === row.key)
          ) {
            throw new Error(
              "PR recovery precommit retirement is not the identical unused installation",
            );
          }
          displaced.set(row.key, path);
        } else if (stage.side !== "committed") {
          throw new Error("PR recovery committed retirement has an ambiguous counterpart");
        }
      }
      const stageKeys = new Set(stages.map(({ plan: reviewed }) => reviewed.key));
      const transitionInodes = new Set();
      for (const row of plan.before.dependency_transitions ?? []) {
        if (!stageKeys.has(row.entry_key)) continue;
        assertTransitionPath(cache, row);
        // A completed ordinary retirement may retain only its durable row.
        // Adoption seals that separate generation without replaying its removal.
        if (
          row.kind !== "retire" ||
          row.anchor_path !== null ||
          row.anchor_dev !== null ||
          row.anchor_ino !== null ||
          identityKeys.some((key) => typeof row[key] !== "string" || !/^[0-9]+$/.test(row[key])) ||
          row.uid !== beforeOwner.cache_uid ||
          row.mode !== beforeOwner.cache_mode ||
          stageInodes.has(row.ino) ||
          transitionInodes.has(row.ino) ||
          plan.before.installations.some(({ ino }) => ino === row.ino)
        ) {
          throw new Error("PR recovery operator stage conflicts with an ordinary transition");
        }
        transitionInodes.add(row.ino);
      }
      // Resolve both registered displacements and ordinary pre-rename retirements
      // before older operator stages. Neither inventory order nor a lost reply
      // may discard the separately sealed keyed incarnation.
      const ordinaryCounterparts = new Map();
      for (const stage of stages.filter(({ side }) => side === "committed")) {
        const row = plan.before.installations.find(({ key }) => key === stage.plan.key);
        let counterpart =
          row && !displaced.has(row.key) ? { ...identityRecord(row), dev: newDevice } : null;
        if (!row && stage.counterpart !== null) {
          const matches = (plan.before.dependency_transitions ?? []).filter(
            (transition) =>
              transition.entry_key === stage.plan.key &&
              transition.dev === oldDevice &&
              isDeepStrictEqual(stage.counterpart, {
                ...identityRecord(transition),
                dev: newDevice,
              }),
          );
          const [transition] = matches;
          if (matches.length !== 1 || !transition) {
            throw new Error("PR recovery keyed retirement counterpart is ambiguous");
          }
          assertRetirementPath(cache, transition.path);
          ordinaryCounterparts.set(stage.path, transition);
          counterpart = { ...identityRecord(transition), dev: newDevice };
        }
        if (
          !isDeepStrictEqual(stage.counterpart, counterpart) ||
          (row
            ? row.last_used <= stage.plan.lastUsed || row.ino === stage.plan.installation.ino
            : plan.before.holds.some(({ entry_key }) => entry_key === stage.plan.key))
        ) {
          throw new Error("PR recovery committed retirement has an ambiguous counterpart");
        }
      }
      const installationPath = (key) => displaced.get(key) ?? join(cache, key);
      const inspectStages = () =>
        stages.map((stage) => {
          const entry = join(cache, stage.plan.key);
          const ordinary = ordinaryCounterparts.get(stage.path);
          if (ordinary) assertRetirementPath(cache, ordinary.path);
          assertRetirementPath(cache, stage.path, stage.identity);
          assertRetirementPath(cache, entry, stage.counterpart);
          const observed = {
            plan: stage.plan,
            path: stage.path,
            identity: identityRecord(directory(stage.path)),
            side: stage.side,
            counterpart: lstatSync(entry, { throwIfNoEntry: false })
              ? identityRecord(entryIdentity(cache, entry))
              : null,
          };
          if (
            !isDeepStrictEqual(observed, stage) ||
            !isDeepStrictEqual(observed.identity, { ...stage.plan.installation, dev: newDevice })
          ) {
            throw new Error("PR recovery operator-stage physical identities differ");
          }
          return observed;
        });
      const additional = Object.keys(lifetimeRecoveryTables).some((table) => plan.before[table]);
      const resourceKinds = new Map();
      if (additional) {
        for (const table of Object.keys(lifetimeRecoveryTables)) {
          if (!Array.isArray(plan.before[table])) {
            throw new Error("Incomplete PR lifetime recovery preimage");
          }
          for (const row of plan.before[table]) {
            if (row.anchor_path) {
              if (!basename(row.anchor_path).startsWith(ANCHOR_PREFIX)) {
                throw new Error("Invalid PR recovery anchor");
              }
              resourceKinds.set(row.anchor_path, "directory");
            }
            if (row.lease_path) {
              if (
                dirname(row.lease_path) !== cache ||
                !/^lifetime-[0-9]+-[a-f0-9-]+$/.test(basename(row.lease_path))
              ) {
                throw new Error("Invalid PR recovery lifetime");
              }
              resourceKinds.set(row.lease_path, "file");
            }
            if (row.path) {
              if (
                dirname(row.path) !== cache ||
                !/^(?:install-[0-9]+-[A-Za-z0-9]+|retired-[a-f0-9-]+)$/.test(basename(row.path)) ||
                !/^[a-f0-9]{64}$/.test(row.entry_key)
              ) {
                throw new Error("Invalid PR recovery transition");
              }
              resourceKinds.set(row.path, "directory");
              if (!plan.before.installations.some(({ key }) => key === row.entry_key)) {
                resourceKinds.set(join(cache, row.entry_key), "directory");
              }
            }
          }
        }
      }
      const resources = () =>
        [...resourceKinds]
          .toSorted(([left], [right]) => left.localeCompare(right))
          .map(([path, kind]) => ({
            path,
            identity: lstatSync(path, { throwIfNoEntry: false })
              ? identityRecord(kind === "file" ? physicalFile(path) : directory(path))
              : null,
          }));
      const physical = () => {
        inspectStages();
        const installations = plan.before.installations.map(({ key }) => ({
          key,
          ...identityRecord(
            displaced.has(key)
              ? directory(installationPath(key))
              : entryIdentity(cache, installationPath(key)),
          ),
        }));
        const observedResources = resources();
        const names = [
          ledgerName,
          ".metadata-lock",
          ...installations.filter(({ key }) => !displaced.has(key)).map(({ key }) => key),
          ...stages.map(({ path }) => basename(path)),
          ...observedResources
            .filter(({ path, identity }) => identity && dirname(path) === cache)
            .map(({ path }) => basename(path)),
        ];
        if (
          !isDeepStrictEqual(
            readdirSync(cache).toSorted((left, right) => left.localeCompare(right)),
            names.toSorted((left, right) => left.localeCompare(right)),
          )
        ) {
          throw new Error("PR dependency recovery namespace inventory differs");
        }
        return {
          cache: identityRecord(directory(cache)),
          database: identityRecord(physicalFile(context.path)),
          ...(additional ? { resources: observedResources } : {}),
          installations,
        };
      };
      const observed = physical();
      if (!isDeepStrictEqual(observed, plan.physical)) {
        throw new Error("PR dependency recovery physical identities differ");
      }
      const postimage = {
        owner: [{ ...beforeOwner, cache_dev: newDevice, db_dev: newDevice }],
        installations: plan.before.installations.map((row) => ({ ...row, dev: newDevice })),
        holds: plan.before.holds,
      };
      if (additional) {
        const identities = new Map(
          observed.resources.map(({ path, identity }) => [path, identity]),
        );
        const adopt = (row, prefix, path) => {
          const identity = identities.get(path);
          if (!identity) {
            return row;
          }
          const migrated =
            row[`${prefix}dev`] === oldDevice ? { ...row, [`${prefix}dev`]: newDevice } : row;
          if (!rowMatches(migrated, prefix, identity)) {
            throw new Error("PR dependency recovery resource identity differs");
          }
          return migrated;
        };
        for (const table of Object.keys(lifetimeRecoveryTables)) {
          postimage[table] = plan.before[table].map((row) => {
            let migrated =
              row.anchor_path && table !== "dependency_transitions"
                ? adopt(row, "anchor_", row.anchor_path)
                : row;
            if (table === "operation_lifetimes") {
              migrated = adopt(migrated, "", row.lease_path);
            }
            if (table === "dependency_transitions" && row.dev !== null) {
              const matched = [...ordinaryCounterparts.values()].some(
                ({ path }) => path === row.path,
              );
              if (
                stageKeys.has(row.entry_key) &&
                (identities.get(row.path) || matched) &&
                row.dev !== oldDevice
              ) {
                throw new Error("PR recovery operator transition device differs");
              }
              // Only the matched pre-rename generation owns the keyed path.
              // Preserve drained rows, including older device values, for native
              // replay. Absence grants no authority to rebind another generation.
              const path =
                identities.get(row.path) ||
                (stageKeys.has(row.entry_key) && row.kind === "retire" && !matched)
                  ? row.path
                  : join(cache, row.entry_key);
              migrated = adopt(migrated, "", path);
            }
            if (table === "dependency_transitions" && row.anchor_path) {
              for (const owner of ["pending_lifetimes", "operation_lifetimes"]) {
                const index = plan.before[owner].findIndex(
                  (item) =>
                    item.anchor_path === row.anchor_path &&
                    item.anchor_dev === row.anchor_dev &&
                    item.anchor_ino === row.anchor_ino,
                );
                if (index !== -1) {
                  migrated = { ...migrated, anchor_dev: postimage[owner][index].anchor_dev };
                }
              }
            }
            return migrated;
          });
        }
        postimage.holds = plan.before.holds.map((row) => adopt(row, "anchor_", row.anchor_path));
      }
      if (
        !/^[0-9]+$/.test(oldDevice) ||
        oldDevice === newDevice ||
        beforeOwner.db_dev !== oldDevice ||
        observed.database.dev !== newDevice ||
        !rowMatches(postimage.owner[0], "cache_", observed.cache) ||
        !rowMatches(postimage.owner[0], "db_", observed.database) ||
        plan.before.installations.some(
          (row, index) =>
            row.dev !== oldDevice ||
            !rowMatches(postimage.installations[index], "", observed.installations[index]),
        )
      ) {
        throw new Error("PR dependency recovery permits only one device-number adoption");
      }
      const result = transaction(
        context,
        () => {
          assertRecoverySchema(context.db);
          const current = recoverySnapshot(context.db);
          if (!isDeepStrictEqual(physical(), observed)) {
            throw new Error("PR dependency recovery identities changed before adoption or replay");
          }
          if (isDeepStrictEqual(current, postimage)) {
            assertLedgerOwner(context);
            return "already-recovered";
          }
          if (!isDeepStrictEqual(current, plan.before)) {
            throw new Error("PR dependency recovery preimage differs; reconcile before retrying");
          }
          // The metadata mutex excludes native owners; BEGIN IMMEDIATE makes the
          // complete row comparison and these updates one SQLite writer section.
          ledger(lock);
          const ownerUpdate = context.db
            .prepare(
              "UPDATE owner SET cache_dev = ?, db_dev = ? WHERE id = 1 AND cache_dev = ? AND db_dev = ?",
            )
            .run(newDevice, newDevice, oldDevice, oldDevice);
          if (ownerUpdate.changes !== 1) {
            throw new Error("PR dependency recovery owner changed");
          }
          const update = context.db.prepare(
            "UPDATE installations SET dev = ? WHERE key = ? AND dev = ?",
          );
          for (const { key } of plan.before.installations) {
            if (update.run(newDevice, key, oldDevice).changes !== 1) {
              throw new Error("PR dependency recovery installation changed");
            }
          }
          if (additional) {
            for (const table of ["holds", ...Object.keys(lifetimeRecoveryTables)]) {
              for (let index = 0; index < plan.before[table].length; index++) {
                const before = plan.before[table][index];
                const after = postimage[table][index];
                const changed = Object.keys(before).filter((key) => before[key] !== after[key]);
                if (!changed.length) {
                  continue;
                }
                const keys =
                  table === "holds"
                    ? ["entry_key", "anchor_path", "anchor_dev", "anchor_ino"]
                    : lifetimeRecoveryTables[table].split(", ");
                const lifetimeUpdate = context.db.prepare(
                  `UPDATE ${table} SET ${changed.map((key) => `${key} = ?`).join(", ")} WHERE ${keys.map((key) => `${key} = ?`).join(" AND ")}`,
                );
                if (
                  lifetimeUpdate.run(
                    ...changed.map((key) => after[key]),
                    ...keys.map((key) => before[key]),
                  ).changes !== 1
                ) {
                  throw new Error("PR dependency recovery lifetime changed");
                }
              }
            }
          }
          if (!isDeepStrictEqual(recoverySnapshot(context.db), postimage)) {
            throw new Error("PR dependency recovery postimage differs");
          }
          assertLedgerOwner(context);
          ledger(lock);
          // Our own DELETE journal exists until COMMIT; compare the sealed
          // objects directly rather than rejecting that transaction artifact.
          if (
            !same(directory(cache), context.cacheIdentity) ||
            (additional && !isDeepStrictEqual(resources(), observed.resources)) ||
            !isDeepStrictEqual(inspectStages(), stages) ||
            observed.installations.some(
              (entry) =>
                !rowMatches(
                  entry,
                  "",
                  displaced.has(entry.key)
                    ? directory(installationPath(entry.key))
                    : entryIdentity(cache, installationPath(entry.key)),
                ),
            )
          ) {
            throw new Error("PR dependency recovery physical identities changed");
          }
          return "recovered";
        },
        true,
      );
      return {
        state: result,
        installations: plan.before.installations.length,
        planSha256,
        ...(stages.length
          ? {
              retirementPlans: stages.map((stage) => ({
                ...retirementPlan(context, stage.plan.key, stage.identity, stage.plan.lastUsed),
                stage: stage.path,
              })),
            }
          : {}),
      };
    },
    false,
    false,
    true,
  );
}

function withCacheOwner(
  cache,
  operation,
  initialize,
  readOnly = false,
  recovery = false,
  existingOnly = false,
  selected,
) {
  if (selected) retirementRemaining(selected);
  let created = false;
  if (initialize) {
    mkdirSync(dirname(cache), { recursive: true, mode: 0o700 });
    try {
      mkdirSync(cache, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (error.code !== "EEXIST") {
        throw error;
      }
    }
  }
  const cacheIdentity = directory(cache);
  const path = join(cache, ".metadata-lock");
  const started = performance.now();
  const workDeadline = selected ? selected.deadline - selected.teardownMs : Infinity;
  let deadline = Math.min(started + 1_000, workDeadline);
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const assertCache = () => {
    try {
      if (same(directory(cache), cacheIdentity)) {
        return;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw error;
      }
    }
    throw new Error(`PR dependency cache directory changed; retain ${cache}`);
  };
  // Only the atomic namespace creator may initialize. Peers wait for its DB
  // while it holds the mutex; a crashed empty namespace is never adopted.
  for (;;) {
    if (selected) retirementRemaining(selected);
    assertCache();
    const admissible = created || lstatSync(join(cache, ledgerName), { throwIfNoEntry: false });
    if (admissible) {
      try {
        mkdirSync(path, { mode: 0o700 });
        break;
      } catch (error) {
        if (error.code !== "EEXIST") {
          throw error;
        }
      }
    }
    // Validation or a completed retirement may consume the wait budget without
    // contention. Bound failed acquisition, not the first admissible attempt.
    if (performance.now() >= deadline) {
      const reason = lstatSync(join(cache, ledgerName), { throwIfNoEntry: false })
        ? `metadata is busy after ${Math.round(performance.now() - started)} ms`
        : "ledger is missing";
      throw Object.assign(
        new Error(`PR dependency cache ${reason}; retain ${path}`),
        selected ? { retirement: { reason: "cache-owner-unavailable" } } : {},
      );
    }
    deadline = Math.min(deadline, performance.now() + 1_000);
    if (admissible) {
      let owners;
      try {
        owners = readdirSync(path);
      } catch (missing) {
        if (missing.code === "ENOENT") {
          continue;
        }
        throw missing;
      }
      const ownerName = owners.find((name) => /^owner-[0-9]+-[a-f0-9-]+$/.test(name));
      if (ownerName && owners.every((name) => name === ownerName || name === "lifetime")) {
        const pid = Number(ownerName.split("-")[1]);
        let gone = false;
        try {
          process.kill(pid, 0);
          deadline = Math.min(started + lifetimeTimeoutMs, workDeadline);
        } catch (failure) {
          gone = failure.code === "ESRCH";
        }
        if (gone) {
          // The metadata helper inherits this separate lock too: a killed JS
          // owner cannot release the mutex while its deletion child still runs.
          const leasePath = join(path, "lifetime");
          let lockIdentity;
          let leaseIdentity;
          try {
            lockIdentity = identityRecord(directory(path));
            if (owners.length === 1) {
              const owner = join(path, ownerName);
              directory(owner);
              if (readdirSync(path).length === 1) {
                rmdirSync(owner);
                rmdirSync(path);
              }
              continue;
            }
            leaseIdentity = identityRecord(physicalFile(leasePath));
          } catch (inspectionError) {
            if (inspectionError.code !== "ENOENT") {
              throw inspectionError;
            }
            // The previous owner can finish releasing after our directory read.
            assertCache();
            continue;
          }
          const checked = processLifetime(
            "retire",
            {
              candidates: [
                {
                  id: path,
                  path,
                  identity: lockIdentity,
                  lease: { path: leasePath, ...leaseIdentity },
                  targets: [],
                },
              ],
              limit: 1,
            },
            undefined,
            selected,
          );
          if (checked.results[0].state === "retired") {
            continue;
          }
        }
      }
    }
    const now = performance.now();
    const pollMs = now - started < 1_000 ? 10 : 100;
    Atomics.wait(pause, 0, 0, Math.max(0, Math.min(pollMs, deadline - now)));
  }
  assertCache();
  const identity = directory(path);
  const owner = join(path, `owner-${process.pid}-${randomUUID()}`);
  mkdirSync(owner, { mode: 0o700 });
  const ownerIdentity = directory(owner);
  const mutexPath = join(path, "lifetime");
  const mutexFd = openSync(
    mutexPath,
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR,
    0o600,
  );
  const lock = { cache, path, identity, owner };
  let context;
  let completed = false;
  let failure;
  const cleanupFailures = [];
  const cleanup = (reason, action) => {
    try {
      action();
    } catch (error) {
      if (!selected) throw error;
      cleanupFailures.push({ reason, error });
    }
  };
  try {
    processLifetime(["shared", "6"], null, mutexFd, selected);
    if (created && readdirSync(cache).some((name) => name !== ".metadata-lock")) {
      throw new Error("New PR dependency namespace changed before initialization");
    }
    context = openLedger(cache, cacheIdentity, created, readOnly, recovery, existingOnly);
    Object.assign(context, {
      lockPath: path,
      lockIdentity: identity,
      owner,
      ownerIdentity,
      mutexFd,
    });
    ledgers.set(lock, context);
    if (selected) retirementRemaining(selected);
    const result = operation(lock);
    completed = true;
    return result;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    ledgers.delete(lock);
    try {
      if (context) {
        cleanup("ledger-close-failed", () => closeLedger(context));
      }
    } finally {
      // A changed-owner release failure wins even when the operation failed:
      // uncertain ownership must stay visible and retain the lock.
      try {
        // A killed worker may leave a census child holding the inherited lease.
        // Keep the namespace evidence until the native owner can prove it idle.
        if (!selected?.workerUncertain) {
          cleanup("owner-release-failed", () =>
            releaseDependencyCacheLock(
              path,
              identity,
              owner,
              ownerIdentity,
              mutexPath,
              mutexFd,
              selected,
            ),
          );
        }
      } finally {
        cleanup("owner-close-failed", () => {
          closeSync(mutexFd);
          if (selected) selected.mutexClosed = true;
        });
      }
      if (selected) {
        const state = {
          committed: selected.committed,
          stage: selected.stage,
          workerUncertain: selected.workerUncertain,
          ownerRelease: selected.ownerRelease,
          mutexClosed: selected.mutexClosed,
        };
        // Cleanup owns the last failure, even after commit or deadline expiry.
        // Preserve worker uncertainty separately from our own release progress.
        const cleanupFailure = cleanupFailures.at(-1);
        if (cleanupFailure) {
          throw Object.assign(
            new Error("PR dependency retirement cleanup failed", {
              cause: new AggregateError([
                ...(failure ? [failure] : []),
                ...cleanupFailures.map(({ error }) => error),
              ]),
            }),
            { retirement: { ...failure?.retirement, ...state, reason: cleanupFailure.reason } },
          );
        }
        if (failure) failure.retirement = { ...failure.retirement, ...state };
        if (completed && !selected.workerUncertain && performance.now() >= selected.deadline) {
          throw Object.assign(
            new Error("PR dependency retirement teardown exceeded its deadline"),
            {
              retirement: { reason: "operation-timeout", ...state },
            },
          );
        }
      }
    }
  }
}

function releaseDependencyCacheLock(
  path,
  identity,
  owner,
  ownerIdentity,
  mutexPath,
  mutexFd,
  selected,
) {
  if (selected) selected.ownerRelease = "unknown";
  if (!same(directory(path), identity) || !same(directory(owner), ownerIdentity)) {
    throw new Error("PR cache metadata lock changed; retain it");
  }
  if (!same(physicalFile(mutexPath), fstatSync(mutexFd, { bigint: true }))) {
    throw new Error("PR metadata lifetime changed");
  }
  rmSync(mutexPath);
  if (selected) selected.ownerRelease = "partial";
  rmdirSync(owner);
  rmdirSync(path);
  if (selected) selected.ownerRelease = "complete";
}

function entryIdentity(cache, entry) {
  if (dirname(entry) !== cache || !/^[a-f0-9]{64}$/.test(basename(entry))) {
    throw new Error("PR dependency installation is outside the lifetime namespace");
  }
  return directory(entry);
}

export function holdDependencyCache(lock, entry, anchor) {
  const context = ledger(lock);
  if (dirname(entry) !== context.cache || !/^[a-f0-9]{64}$/.test(basename(entry))) {
    throw new Error("PR dependency installation is outside the lifetime namespace");
  }
  const row = context.db.prepare("SELECT * FROM installations WHERE key = ?").get(basename(entry));
  if (row) {
    restoreDependencyRetirement(context, row);
  }
  const present = lstatSync(entry, { throwIfNoEntry: false });
  if (!present && !row) {
    return false;
  }
  if (!present || !row) {
    throw new Error("PR dependency installation ledger differs; retain installation");
  }
  acquire(context, entry, anchor);
  return true;
}

export function stageDependencyCache(lock, entry, anchor) {
  const context = ledger(lock);
  assertAnchor(anchor);
  if (dirname(entry) !== context.cache || !/^[a-f0-9]{64}$/.test(basename(entry))) {
    throw new Error("PR dependency installation is outside the lifetime namespace");
  }
  const stage = join(context.cache, `install-${process.pid}-${randomUUID().replaceAll("-", "")}`);
  // Commit intent before mkdir: neither a killed installer nor a failed publish
  // can create an unexplained directory. The operation lease protects both names.
  transaction(context, () => {
    recordLifetime(context, anchor);
    context.db
      .prepare(
        "INSERT INTO dependency_transitions VALUES (?, ?, 'install', ?, ?, ?, NULL, NULL, NULL, NULL)",
      )
      .run(stage, basename(entry), anchor.path, String(anchor.dev), String(anchor.ino));
  });
  mkdirSync(stage, { mode: 0o700 });
  context.db
    .prepare("UPDATE dependency_transitions SET dev = ?, ino = ?, uid = ?, mode = ? WHERE path = ?")
    .run(...identityValues(directory(stage)), stage);
  return stage;
}

export function publishDependencyCache(lock, stage, entry, anchor) {
  const context = ledger(lock);
  if (holdDependencyCache(lock, entry, anchor)) {
    return;
  }
  if (dirname(stage) !== context.cache || !/^install-[0-9]+-[A-Za-z0-9]+$/.test(basename(stage))) {
    throw new Error("Frozen dependency stage is outside its owned namespace");
  }
  directory(stage);
  // Current producers recorded the stage first; old frozen producers retain
  // the explicit >24h orphan policy if they die between rename and commit.
  renameSync(stage, entry);
  acquire(context, entry, anchor, true, stage);
}

function assertDependencyTargets(targets, destination) {
  const cache = dependencyCacheRoot();
  const privateCache = dirname(cache);
  const privateTargets = targets.filter((target) => target.startsWith(`${privateCache}${sep}`));
  if (privateTargets.length === 0) {
    return;
  }
  const stage = dirname(destination);
  if (
    dirname(stage) === cache &&
    /^install-[0-9]+-[A-Za-z0-9]+$/.test(basename(stage)) &&
    basename(destination) === ".pr-dependency-check" &&
    privateTargets.every((target) => target.startsWith(`${stage}${sep}`))
  ) {
    directory(stage);
    return;
  }
  const anchor = { path: dirname(destination), ...directory(dirname(destination)) };
  if (!basename(anchor.path).startsWith(ANCHOR_PREFIX)) {
    throw new Error("Private cache donor has no anchor owner");
  }
  const entries = [
    ...new Set(
      privateTargets.map((target) => {
        const relative = target.slice(cache.length + 1);
        if (!target.startsWith(`${cache}${sep}`) || !/^[a-f0-9]{64}\//.test(relative)) {
          throw new Error("Legacy private PR dependency caches cannot supply tooling dependencies");
        }
        return join(cache, relative.split(sep)[0]);
      }),
    ),
  ];
  // Selected helpers run only after publication releases the mutex. Serialize
  // read/close too: DELETE-mode readers must not race a timeout-zero commit.
  withCacheOwner(
    cache,
    (lock) => {
      const context = ledger(lock);
      for (const entry of entries) {
        installation(context, entry);
        const hold = context.db
          .prepare(
            "SELECT * FROM holds WHERE entry_key = ? AND anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
          )
          .get(basename(entry), anchor.path, String(anchor.dev), String(anchor.ino));
        if (!hold) {
          throw new Error("Private cache donor has no matching anchor lifetime hold");
        }
        assertHold(hold, anchor);
      }
      if (!same(directory(anchor.path), anchor)) {
        throw new Error("Private dependency anchor changed during membership lookup");
      }
    },
    false,
    true,
  );
}

export function assertDependencyTarget(target, destination) {
  assertDependencyTargets([target], destination);
}

function visitDependencyAliases(modules, visit) {
  const existing = (read) => {
    try {
      return read();
    } catch (error) {
      if (error.code !== "ENOENT" && error.code !== "ENOTDIR") {
        throw error;
      }
      return undefined;
    }
  };
  const target = existing(() => realpathSync(modules));
  if (!target) {
    return;
  }
  // Missing aliases retain the materializer's existing refusal. Errors from
  // lifetime validation itself must propagate, including a missing lifetime hold.
  visit(target);
  for (const name of existing(() => readdirSync(modules)) ?? []) {
    const path = join(modules, name);
    const alias = existing(() => realpathSync(path));
    if (!alias) {
      continue;
    }
    visit(alias);
    if (name.startsWith("@")) {
      for (const child of existing(() => readdirSync(path)) ?? []) {
        const scoped = existing(() => realpathSync(join(path, child)));
        if (scoped) {
          visit(scoped);
        }
      }
    }
  }
}

// Older selected helpers do not know this lifetime contract. Guard every root
// they can project before invoking them, without duplicating their package list.
export function privateDependencyDonor(root, destination) {
  if (lstatSync(destination, { throwIfNoEntry: false })) {
    const assertProjectionDirectory = (path) => {
      const stat = lstatSync(path);
      if (
        !stat.isDirectory() ||
        stat.uid !== process.getuid() ||
        realpathSync(path) !== resolve(path)
      ) {
        throw new Error("PR dependency projection is not an owned physical directory");
      }
    };
    assertProjectionDirectory(destination);
    for (const name of readdirSync(destination).filter((alias) => alias.startsWith("@"))) {
      assertProjectionDirectory(join(destination, name));
    }
  }
  const targets = [];
  visitDependencyAliases(destination, (target) => targets.push(target));
  const privateCache = dirname(dependencyCacheRoot());
  let privateDonor = false;
  for (const modules of [
    join(root, "node_modules"),
    join(root, "packages/markdown-core/node_modules"),
  ]) {
    visitDependencyAliases(modules, (target) => {
      // Self-donor reuse may preserve or complete an existing projection without
      // creator authority; every private input must already have its anchor hold.
      if (root === dirname(destination)) {
        targets.push(target);
      }
      if (target === privateCache || target.startsWith(`${privateCache}${sep}`)) {
        privateDonor = true;
      }
    });
  }
  assertDependencyTargets(targets, destination);
  return privateDonor;
}

export function collectUnusedDependencyCaches(lock, current = "") {
  const retired = [];
  collectDependencyRetirements(lock, current, retired);
  return retired.map(({ path }) => path);
}

function assertTransitionPath(cache, row) {
  const name = basename(row.path);
  if (
    row.path !== join(cache, name) ||
    !/^[a-f0-9]{64}$/.test(row.entry_key) ||
    !(
      (row.kind === "install" && /^install-[0-9]+-[A-Za-z0-9]+$/.test(name)) ||
      (row.kind === "retire" && /^retired-[a-f0-9-]+$/.test(name))
    )
  ) {
    throw new Error("PR dependency transition is outside the lifetime namespace");
  }
}

function unrecordedStage(row) {
  return row.kind === "install" && identityKeys.every((key) => row[key] === null);
}

function hasStageLifetime(cache, row) {
  return (
    (row.retired === 0 || row.retired === 1) &&
    dirname(row.lease_path) === cache &&
    /^lifetime-[0-9]+-[a-f0-9-]+$/.test(basename(row.lease_path)) &&
    rowMatches(row, "lease_", physicalFile(row.lease_path))
  );
}

function classifyDependencyReplay(cache, rows, identity) {
  const stages = [];
  const missing = [];
  const detaches = [];
  for (const row of rows) {
    assertTransitionPath(cache, row);
    const present = lstatSync(row.path, { throwIfNoEntry: false });
    if (row.kind === "retire") {
      if (!present) {
        detaches.push(row);
      }
    } else if (unrecordedStage(row) && hasStageLifetime(cache, row)) {
      if (present) {
        directory(row.path);
        stages.push(row);
      }
    } else if (!present) {
      missing.push(row);
    } else if (rowMatches(row, "", directory(row.path))) {
      stages.push(row);
    } else {
      throw new Error("PR dependency stage identity changed");
    }
  }
  const publication = missing.find((row) => rowMatches(row, "", identity));
  const matching = detaches.filter((row) => rowMatches(row, "", identity));
  if (!publication && matching.length > 1) {
    throw new Error("PR dependency retirement identity is ambiguous");
  }
  if (
    !publication &&
    missing.every((row) => row.retired === null && identityKeys.every((key) => row[key] !== null))
  ) {
    return { detaches: matching.length ? matching : detaches };
  }
  const owners = new Set();
  const inodes = new Set();
  for (const row of missing) {
    const owner = anchorKey(row);
    if (
      (!publication && matching.length !== 1) ||
      !hasStageLifetime(cache, row) ||
      row.dev !== String(identity.dev) ||
      row.uid !== String(identity.uid) ||
      row.mode !== String(identity.mode) ||
      !/^[1-9][0-9]{0,19}$/.test(row.ino) ||
      BigInt.asUintN(64, BigInt(row.ino)) !== BigInt(row.ino) ||
      inodes.has(row.ino) ||
      owners.has(owner)
    ) {
      throw new Error("PR dependency publication identity changed or ambiguous");
    }
    inodes.add(row.ino);
    owners.add(owner);
  }
  return publication ? { publication, stages, missing } : { detaches: matching };
}

function collectDependencyRetirements(lock, current, retired) {
  const context = ledger(lock);
  // Retained workflow versions call this export directly, without the wrapper sweep.
  if (deferCacheCollection === "1") {
    return;
  }
  const eligible = context.db.prepare(`
    SELECT * FROM installations i WHERE settled = 1
      AND NOT EXISTS (SELECT 1 FROM holds h WHERE h.entry_key = i.key)
    ORDER BY last_used DESC, key
  `);
  const restored = new Set();
  const eligibleInstallations = () => {
    const rows = eligible.all().filter((row) => join(context.cache, row.key) !== current);
    for (const row of rows) {
      if (restoreDependencyRetirement(context, row)) {
        restored.add(row.key);
      }
    }
    return rows;
  };
  const registered = context.db.prepare("SELECT 1 FROM installations WHERE key = ?");
  const transitions = `
    SELECT t.*, l.retired, l.lease_path, l.dev AS lease_dev, l.ino AS lease_ino,
      l.uid AS lease_uid, l.mode AS lease_mode FROM dependency_transitions t
    LEFT JOIN operation_lifetimes l ON l.anchor_path = t.anchor_path
      AND l.anchor_dev = t.anchor_dev AND l.anchor_ino = t.anchor_ino`;
  const related = context.db.prepare(`${transitions} WHERE t.entry_key = ?`);
  const requestedKey = basename(current);
  const blocking = new Map();
  const publishers = new Set();
  if (
    /^[a-f0-9]{64}$/.test(requestedKey) &&
    current === join(context.cache, requestedKey) &&
    !registered.get(requestedKey) &&
    lstatSync(current, { throwIfNoEntry: false })
  ) {
    const replay = classifyDependencyReplay(
      context.cache,
      related.all(requestedKey),
      directory(current),
    );
    if (replay.publication) {
      for (const row of [...replay.stages, ...replay.missing]) {
        if (row.retired === 0) {
          publishers.add(anchorKey(row));
        }
      }
      for (const row of replay.stages) {
        if (row.retired !== null) {
          blocking.set(row.path, 2);
        }
      }
      blocking.set(replay.publication.path, 1);
    } else {
      for (const row of replay.detaches) {
        blocking.set(row.path, 1);
      }
    }
  }
  const sweepLimit = 4;
  const publisherSlots = Math.min(publishers.size, sweepLimit);
  const replaySlots = Math.min(blocking.size, sweepLimit - publisherSlots);
  const spare = sweepLimit - publisherSlots - replaySlots;
  const reserved = spare > 0 && eligibleInstallations().length > 4 ? 1 : 0;
  let budget = sweepLimit - reserved;
  const pendingBudget = spare - reserved;
  const pending = context.db
    .prepare("SELECT * FROM pending_lifetimes")
    .all()
    .map((row) => {
      if (
        dirname(row.lease_path) !== context.cache ||
        !/^lifetime-[0-9]+-[a-f0-9-]+$/.test(basename(row.lease_path))
      ) {
        throw new Error("PR pending lifetime is outside the cache");
      }
      const lease = lstatSync(row.lease_path, { throwIfNoEntry: false })
        ? { path: row.lease_path, ...identityRecord(physicalFile(row.lease_path)) }
        : undefined;
      return {
        id: row.lease_path,
        path: row.anchor_path,
        identity: Object.fromEntries(identityKeys.map((key) => [key, row[`anchor_${key}`]])),
        lease,
        pending: { pid: row.creator_pid, createdMs: row.created_ms },
        targets: [row.anchor_path, row.lease_path],
      };
    });
  if (pending.length && pendingBudget) {
    const { results } = processLifetime(
      "retire",
      { candidates: pending, limit: pendingBudget },
      context.mutexFd,
    );
    for (const result of results.filter((item) => item.state === "retired")) {
      const candidate = pending.find((item) => item.id === result.id);
      if (candidate.lease) {
        if (!rowMatches(candidate.lease, "", physicalFile(candidate.id))) {
          throw new Error("PR pending lifetime changed before retirement");
        }
        rmSync(candidate.id);
      }
      context.db.prepare("DELETE FROM pending_lifetimes WHERE lease_path = ?").run(candidate.id);
      budget--;
    }
  }
  const lifetimes = context.db.prepare("SELECT * FROM operation_lifetimes").all();
  const anchors = new Map();
  for (const row of context.db
    .prepare(
      "SELECT DISTINCT anchor_path, anchor_dev, anchor_ino, anchor_uid, anchor_mode FROM holds",
    )
    .all()) {
    anchors.set(anchorKey(row), row);
  }
  for (const row of lifetimes) {
    if (!row.retired) {
      anchors.set(anchorKey(row), row);
    }
  }
  const candidates = [...anchors.values()]
    .map((row) => {
      const identity = Object.fromEntries(identityKeys.map((key) => [key, row[`anchor_${key}`]]));
      const entries = anchorRows(
        context.db,
        Object.assign({ path: row.anchor_path }, identity),
      ).map((hold) => join(context.cache, hold.entry_key));
      const stat = lstatSync(row.anchor_path, { throwIfNoEntry: false });
      return {
        id: anchorKey(row),
        path: row.anchor_path,
        identity,
        lease: row.lease_path
          ? Object.assign({ path: row.lease_path }, identityRecord(row))
          : undefined,
        legacy: row.lease_path
          ? undefined
          : {
              pid: Number(
                basename(row.anchor_path).match(/^openclaw-pr-anchor-v3\.([0-9]+)\./)?.[1],
              ),
              // A missing legacy anchor has no recorded birthday. The ledger's last
              // write is a conservative upper bound on the hold's creation time.
              createdMs: stat?.birthtimeMs || Number(context.file.mtimeMs),
              modifiedMs: stat?.mtimeMs || Number(context.file.mtimeMs),
            },
        targets: [row.anchor_path, ...entries],
      };
    })
    .filter(
      (candidate) => candidate.lease || Date.now() - candidate.legacy.modifiedMs > 86_400_000,
    );
  const limit = budget - replaySlots;
  if (candidates.length && limit > 0) {
    if (publishers.size) {
      candidates.sort((a, b) => Number(publishers.has(b.id)) - Number(publishers.has(a.id)));
    }
    const { results } = processLifetime("retire", { candidates, limit }, context.mutexFd);
    for (const result of results.filter((item) => item.state === "retired")) {
      const row = anchors.get(result.id);
      const anchor = {
        path: row.anchor_path,
        ...Object.fromEntries(identityKeys.map((key) => [key, BigInt(row[`anchor_${key}`])])),
      };
      settleRetirement(context, anchor, retirementSnapshot(context, anchor));
      budget--;
    }
  }
  const ordered = context.db.prepare(`${transitions} ORDER BY t.path`).all();
  const removeTransition = context.db.prepare("DELETE FROM dependency_transitions WHERE path = ?");
  const absentCompetitors = new Set();
  if (blocking.size || ordered.some(unrecordedStage)) {
    const priority = (row) => blocking.get(row.path) ?? (unrecordedStage(row) ? 0 : -1);
    ordered.sort((a, b) => priority(b) - priority(a));
  }
  const waiting = new Map();
  for (const [index, row] of ordered.entries()) {
    if (budget <= 0) {
      break;
    }
    if (row.kind === "install" && (row.retired !== 1 || absentCompetitors.has(row.path))) {
      continue;
    }
    assertTransitionPath(context.cache, row);
    const present = lstatSync(row.path, { throwIfNoEntry: false });
    if (unrecordedStage(row)) {
      if (!hasStageLifetime(context.cache, row)) {
        throw new Error("PR dependency stage lifetime changed");
      }
      if (present) {
        directory(row.path);
        try {
          rmdirSync(row.path);
        } catch (error) {
          if (error.code !== "ENOTEMPTY" && error.code !== "EEXIST") {
            throw error;
          }
          warnCollection(error);
          continue;
        }
        budget--;
      }
      removeTransition.run(row.path);
      continue;
    }
    const entry = join(context.cache, row.entry_key);
    const source = present ? row.path : entry;
    if (
      (source === entry && registered.get(row.entry_key)) ||
      !lstatSync(source, { throwIfNoEntry: false })
    ) {
      removeTransition.run(row.path);
      continue;
    }
    const identity = directory(source);
    let completed = [row];
    if (source === entry) {
      const replay = classifyDependencyReplay(context.cache, related.all(row.entry_key), identity);
      if (replay.publication) {
        for (const stage of replay.missing) {
          if (stage !== replay.publication) {
            absentCompetitors.add(stage.path);
          }
        }
        if (
          replay.publication.path !== row.path ||
          replay.missing.some((stage) => stage.retired !== 1)
        ) {
          continue;
        }
        if (replay.stages.length) {
          if (
            !waiting.has(row.entry_key) &&
            replay.stages.length < budget &&
            replay.stages.every((stage) => stage.retired === 1 && !unrecordedStage(stage))
          ) {
            waiting.set(row.entry_key, {
              publication: row,
              stages: new Set(replay.stages.map((stage) => stage.path)),
            });
          }
          continue;
        }
        if (
          replay.missing.some((stage) => lstatSync(stage.path, { throwIfNoEntry: false })) ||
          !same(directory(entry), identity)
        ) {
          throw new Error("PR dependency publication changed before replay");
        }
        completed = replay.missing;
      } else if (!replay.detaches.some((detach) => detach.path === row.path)) {
        continue;
      }
    }
    if (!rowMatches(row, "", identity)) {
      throw new Error("PR dependency transition identity changed");
    } else if (row.kind === "install") {
      rmSync(source, { recursive: true });
      transaction(context, () => {
        for (const stage of completed) {
          removeTransition.run(stage.path);
        }
      });
      const blocked = waiting.get(row.entry_key);
      if (blocked?.stages.delete(row.path) && blocked.stages.size === 0) {
        ordered.splice(index + 1, 0, blocked.publication);
      }
    } else {
      if (source !== row.path) {
        renameSync(source, row.path);
      }
      if (!same(directory(row.path), identity)) {
        throw new Error("PR dependency transition identity changed after detach");
      }
      ledger(lock);
      retired.push({ path: row.path, identity });
    }
    budget--;
  }
  for (const row of lifetimes) {
    if (
      context.db
        .prepare(
          "SELECT 1 FROM holds WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ? UNION ALL SELECT 1 FROM dependency_transitions WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
        )
        .get(
          row.anchor_path,
          row.anchor_dev,
          row.anchor_ino,
          row.anchor_path,
          row.anchor_dev,
          row.anchor_ino,
        )
    ) {
      continue;
    }
    if (
      !context.db
        .prepare(
          "SELECT 1 FROM operation_lifetimes WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ? AND retired = 1",
        )
        .get(row.anchor_path, row.anchor_dev, row.anchor_ino)
    ) {
      continue;
    }
    const checked = processLifetime(
      "retire",
      {
        candidates: [
          {
            id: row.lease_path,
            path: row.anchor_path,
            identity: Object.fromEntries(identityKeys.map((key) => [key, row[`anchor_${key}`]])),
            lease: { path: row.lease_path, ...identityRecord(row) },
            targets: [],
          },
        ],
        limit: 1,
      },
      context.mutexFd,
    );
    if (checked.results[0].state !== "retired") {
      continue;
    }
    if (!rowMatches(row, "", physicalFile(row.lease_path))) {
      throw new Error("PR lifetime file changed before retirement");
    }
    context.db
      .prepare(
        "DELETE FROM operation_lifetimes WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
      )
      .run(row.anchor_path, row.anchor_dev, row.anchor_ino);
    if (
      !context.db
        .prepare(
          "SELECT 1 FROM operation_lifetimes WHERE lease_path = ? UNION ALL SELECT 1 FROM pending_lifetimes WHERE lease_path = ?",
        )
        .get(row.lease_path, row.lease_path)
    ) {
      rmSync(row.lease_path);
    }
  }
  budget += reserved;
  const unused = eligibleInstallations()
    .map((row) => {
      const entry = join(context.cache, row.key);
      const { identity } = installation(context, entry);
      return { row, entry, identity };
    })
    .slice(4)
    .filter(({ row }) => !restored.has(row.key))
    .slice(0, budget);
  for (const { row, entry, identity } of unused) {
    const detached = join(context.cache, `retired-${randomUUID()}`);
    // Record detach intent in the same commit that removes reuse eligibility.
    // A kill on either side of rename leaves a recoverable, owned transition.
    transaction(context, () => {
      const present = context.db.prepare("SELECT * FROM installations WHERE key = ?").get(row.key);
      const held = context.db
        .prepare("SELECT 1 FROM holds WHERE entry_key = ? LIMIT 1")
        .get(row.key);
      if (
        !present ||
        !rowMatches(present, "", identity) ||
        present.settled !== 1 ||
        present.last_used !== row.last_used ||
        held
      ) {
        throw new Error("PR dependency collection eligibility changed");
      }
      context.db.prepare("DELETE FROM installations WHERE key = ?").run(row.key);
      context.db
        .prepare(
          "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
        )
        .run(detached, row.key, ...identityValues(identity));
    });
    if (!same(entryIdentity(context.cache, entry), identity)) {
      throw new Error("PR dependency installation changed before eviction");
    }
    renameSync(entry, detached);
    if (!same(directory(detached), identity)) {
      throw new Error("PR dependency installation changed after detach; retain it");
    }
    ledger(lock);
    retired.push({ path: detached, identity });
    budget--;
  }
  if (budget > 0) {
    const owned = new Set(
      context.db
        .prepare(
          "SELECT key FROM installations UNION SELECT entry_key AS key FROM dependency_transitions UNION SELECT substr(path, length(?) + 2) AS key FROM dependency_transitions",
        )
        .all(context.cache)
        .map(({ key }) => key),
    );
    const orphans = [];
    for (const name of readdirSync(context.cache)) {
      if (
        owned.has(name) ||
        !/^(?:[a-f0-9]{64}|install-[0-9]+-[A-Za-z0-9]+|retired-[a-f0-9-]+)$/.test(name)
      ) {
        continue;
      }
      const path = join(context.cache, name);
      const stat = lstatSync(path, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.uid !== BigInt(process.getuid()) ||
        (stat.mode & 0o7777n) !== 0o700n
      ) {
        continue;
      }
      if (Date.now() - Number(stat.mtimeMs) <= 86_400_000) {
        continue;
      }
      orphans.push({
        id: name,
        path,
        identity: identityRecord(stat),
        orphan: true,
        targets: [path],
      });
    }
    // Disposable legacy scratch: >24h plus no cwd/fd/maps reference is the
    // approved contract, even for a dormant child with only a pathname in memory.
    if (orphans.length) {
      processLifetime("retire", { candidates: orphans, limit: budget }, context.mutexFd);
    }
  }
}

function retirementSnapshot(context, anchor, reviewed) {
  const rows = anchorRows(context.db, anchor);
  const owned = rows.map((row) => {
    assertHold(row, anchor);
    const entry = join(context.cache, row.entry_key);
    const { identity } = installation(context, entry);
    return { row, entry, identity };
  });
  if (
    reviewed &&
    !isDeepStrictEqual(
      owned.map(({ row, identity }) => ({ key: row.entry_key, ...identityRecord(identity) })),
      reviewed.holds.toSorted((left, right) => left.key.localeCompare(right.key)),
    )
  ) {
    throw new Error("PR dependency reviewed holds differ; retain them");
  }
  return { owned, cacheIdentity: context.cacheIdentity, fileIdentity: context.file };
}

function settleRetirement(context, anchor, snapshot) {
  const { owned, cacheIdentity, fileIdentity } = snapshot;
  if (!same(context.cacheIdentity, cacheIdentity) || !same(context.file, fileIdentity)) {
    throw new Error("PR cache ledger identity changed after anchor retirement");
  }
  for (const { entry, identity } of owned) {
    if (!same(installation(context, entry).identity, identity)) {
      throw new Error("PR dependency installation changed after anchor retirement");
    }
  }
  return transaction(context, () => {
    const rows = anchorRows(context.db, anchor);
    if (
      !isDeepStrictEqual(
        rows,
        owned.map(({ row }) => row),
      )
    ) {
      throw new Error("PR dependency holds changed after retirement; retain them");
    }
    const settled = [],
      retained = [];
    for (const { row, identity } of owned) {
      const entry = context.db
        .prepare("SELECT * FROM installations WHERE key = ?")
        .get(row.entry_key);
      if (!entry || !rowMatches(entry, "", identity)) {
        throw new Error("PR dependency installation ledger changed after retirement");
      }
      context.db
        .prepare(
          "DELETE FROM holds WHERE entry_key = ? AND anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
        )
        .run(row.entry_key, row.anchor_path, row.anchor_dev, row.anchor_ino);
      const result = context.db
        .prepare(`
        UPDATE installations SET settled = 1 WHERE key = ?
          AND NOT EXISTS (SELECT 1 FROM holds WHERE entry_key = ?)
      `)
        .run(row.entry_key, row.entry_key);
      (result.changes ? settled : retained).push(row.entry_key);
    }
    context.db
      .prepare(
        "UPDATE operation_lifetimes SET retired = 1 WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
      )
      .run(anchor.path, String(anchor.dev), String(anchor.ino));
    return { state: "released", settled, retained };
  });
}

function retirementPlan(context, key, identity, lastUsed) {
  return {
    version: 1,
    kind: "dependency-cache-retirement",
    cache: context.cache,
    cacheIdentity: identityRecord(context.cacheIdentity),
    ledgerIdentity: identityRecord(context.file),
    key,
    installation: identityRecord(identity),
    lastUsed,
  };
}

function retirementStage(context, plan) {
  const canonical = retirementPlan(context, plan.key, plan.installation, plan.lastUsed);
  // Device numbers change across mounts. Normalize only the locator, never
  // the reviewed plan or physical checks. Keep its name shorter than the key.
  for (const identity of [
    canonical.cacheIdentity,
    canonical.ledgerIdentity,
    canonical.installation,
  ]) {
    identity.dev = "0";
  }
  const seal = createHash("sha256").update(JSON.stringify(canonical)).digest("base64url");
  return join(context.cache, `operator-retired-${seal}`);
}

function assertRetirementPath(cache, path, identity) {
  const present = lstatSync(path, { throwIfNoEntry: false });
  const named = readdirSync(cache).includes(basename(path));
  if (
    dirname(path) !== cache ||
    (identity ? !named || !present || !rowMatches(identity, "", directory(path)) : named || present)
  ) {
    throw Object.assign(new Error("PR dependency retirement path changed"), {
      retirement: { reason: "preimage-changed" },
    });
  }
}

function restoreDependencyRetirement(context, row) {
  const entry = join(context.cache, row.key);
  if (lstatSync(entry, { throwIfNoEntry: false })) {
    return false;
  }
  const detached = retirementStage(context, retirementPlan(context, row.key, row, row.last_used));
  if (!lstatSync(detached, { throwIfNoEntry: false })) {
    return false;
  }
  if (
    !/^[a-f0-9]{64}$/.test(row.key) ||
    row.settled !== 1 ||
    context.db
      .prepare(
        "SELECT 1 FROM holds WHERE entry_key = ? UNION ALL SELECT 1 FROM dependency_transitions WHERE entry_key = ?",
      )
      .get(row.key, row.key) ||
    !isDeepStrictEqual(
      context.db.prepare("SELECT * FROM installations WHERE key = ?").get(row.key),
      row,
    ) ||
    !rowMatches(row, "", directory(detached))
  ) {
    throw new Error("Interrupted PR dependency retirement changed; retain it for reconciliation");
  }
  assertLedgerOwner(context);
  assertLedgerFiles(context.cache, context.cacheIdentity, context.path, context.file, context.fd);
  assertRetirementPath(context.cache, detached, row);
  assertRetirementPath(context.cache, entry);
  renameSync(detached, entry);
  assertRetirementPath(context.cache, entry, row);
  assertRetirementPath(context.cache, detached);
  return true;
}

function dependencyRetirement(lock, key, staged, reviewed, additional) {
  const context = ledger(lock);
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) {
    throw Object.assign(new Error("Expected one exact PR dependency installation key"), {
      retirement: { reason: "invalid-arguments" },
    });
  }
  const entry = join(context.cache, key);
  const row = context.db.prepare("SELECT * FROM installations WHERE key = ?").get(key);
  let identity;
  try {
    identity = staged ? directory(staged) : entryIdentity(context.cache, entry);
  } catch (error) {
    throw Object.assign(
      new Error("PR dependency retirement preimage is unavailable", { cause: error }),
      {
        retirement: {
          reason: ["EACCES", "EPERM"].includes(error.code)
            ? "filesystem-access-denied"
            : "preimage-changed",
        },
      },
    );
  }
  assertRetirementPath(context.cache, staged ?? entry, identityRecord(identity));
  if ((!staged && !row) || (row && !rowMatches(row, "", identity))) {
    throw Object.assign(
      new Error(
        "PR dependency retirement preimage changed; retain paths and plan for reconciliation",
      ),
      { retirement: { reason: "preimage-changed" } },
    );
  }
  const held = context.db.prepare("SELECT 1 FROM holds WHERE entry_key = ?").get(key);
  const transitioning =
    additional &&
    context.db.prepare("SELECT 1 FROM dependency_transitions WHERE entry_key = ?").get(key);
  if ((row && row.settled !== 1) || held || transitioning) {
    throw Object.assign(
      new Error(
        "PR dependency installation is held, unsettled or in transition; retain paths and plan for reconciliation",
      ),
      { retirement: { reason: "state-changed" } },
    );
  }
  return {
    entry,
    row,
    plan: {
      ...retirementPlan(context, key, identity, row ? row.last_used : reviewed.lastUsed),
      ...(Object.hasOwn(reviewed ?? {}, "stage") ? { stage: staged } : {}),
    },
  };
}

function withRetirementOwner(operation, readOnly, selected) {
  // Keep normal owner admission while requiring a current journal-free ledger.
  return withCacheOwner(
    dependencyCacheRoot(),
    (lock) => {
      const additional = assertRecoverySchema(ledger(lock).db, "retirement");
      retirementRemaining(selected);
      return operation(lock, additional);
    },
    false,
    readOnly,
    false,
    true,
    selected,
  );
}

export function planDependencyCacheRetirement(key, timeoutMs) {
  const selected = retirementOperation(timeoutMs);
  return withRetirementOwner(
    (lock, additional) => {
      const plan = dependencyRetirement(lock, key, undefined, undefined, additional).plan;
      retirementRemaining(selected);
      return plan;
    },
    true,
    selected,
  );
}

export function retireDependencyCache(planPath, planSha256, timeoutMs) {
  const selected = retirementOperation(timeoutMs);
  retirementRemaining(selected);
  const changedPlan = () =>
    Object.assign(new Error("PR dependency retirement plan preimage changed"), {
      retirement: { reason: "preimage-changed" },
    });
  const before = lstatSync(planPath, { bigint: true });
  // A FIFO can block before the deadline is checked again. Bound regular-file
  // reads too, so concurrent growth cannot turn plan admission into an unbounded read.
  if (!before.isFile() || before.size < 1n || before.size > 1_048_576n) {
    throw changedPlan();
  }
  const unchanged = (stat) =>
    stat?.isFile() &&
    same(before, stat) &&
    ["size", "mtimeNs", "ctimeNs"].every((key) => before[key] === stat[key]);
  retirementRemaining(selected);
  const fd = openSync(planPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    if (
      !unchanged(fstatSync(fd, { bigint: true })) ||
      !unchanged(lstatSync(planPath, { bigint: true }))
    ) {
      throw changedPlan();
    }
    bytes = Buffer.alloc(Number(before.size));
    for (let offset = 0; offset < bytes.length;) {
      retirementRemaining(selected);
      const count = readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (count === 0) {
        throw changedPlan();
      }
      offset += count;
    }
    if (
      !unchanged(fstatSync(fd, { bigint: true })) ||
      !unchanged(lstatSync(planPath, { bigint: true, throwIfNoEntry: false }))
    ) {
      throw changedPlan();
    }
    retirementRemaining(selected);
  } finally {
    closeSync(fd);
  }
  if (
    !/^[a-f0-9]{64}$/.test(planSha256) ||
    createHash("sha256").update(bytes).digest("hex") !== planSha256
  ) {
    throw Object.assign(new Error("PR dependency retirement plan seal differs"), {
      retirement: { reason: "plan-seal-differs" },
    });
  }
  const reviewed = JSON.parse(bytes);
  retirementRemaining(selected);
  return withRetirementOwner(
    (lock, additional) => {
      const context = ledger(lock);
      const detached = retirementStage(context, reviewed);
      const resumed = lstatSync(detached, { throwIfNoEntry: false }) !== undefined;
      if (Object.hasOwn(reviewed, "stage") && (reviewed.stage !== detached || !resumed)) {
        throw Object.assign(new Error("PR dependency retirement stage-only preimage changed"), {
          retirement: { reason: "preimage-changed" },
        });
      }
      const { entry, row, plan } = dependencyRetirement(
        lock,
        reviewed?.key,
        resumed ? detached : undefined,
        reviewed,
        additional,
      );
      if (
        !isDeepStrictEqual(plan, reviewed) ||
        (resumed && lstatSync(entry, { throwIfNoEntry: false }))
      ) {
        throw Object.assign(
          new Error(
            "PR dependency retirement preimage changed; retain both paths and the plan for reconciliation",
          ),
          { retirement: { reason: "preimage-changed" } },
        );
      }
      selected.committed = !row;
      selected.stage = resumed ? "staged" : "not-detached";
      let refusal;
      const inspect = (path, checkOnly) => {
        let result;
        try {
          result = processLifetime(
            "retire",
            {
              candidates: [
                {
                  id: plan.key,
                  path,
                  identity: plan.installation,
                  targets: [entry, path],
                  settledInstallation: true,
                  checkOnly,
                  ...(!checkOnly
                    ? {
                        retirement: retirementPlan(
                          context,
                          plan.key,
                          plan.installation,
                          plan.lastUsed,
                        ),
                      }
                    : {}),
                },
              ],
              limit: 1,
            },
            context.mutexFd,
            selected,
          ).results[0];
        } catch (error) {
          refusal = error.retirement ?? {
            reason: "process-census-unavailable",
            census: { phase: "capture", category: "worker-unavailable" },
          };
          throw Object.assign(new Error("PR dependency retirement inspection unavailable"), {
            retirement: { ...refusal, committed: selected.committed },
          });
        }
        if (result.state !== (checkOnly ? "verified" : "retired")) {
          refusal = {
            reason: result.reason,
            census: result.census,
            workerUncertain: selected.workerUncertain,
          };
          const census = result.census ? ` (${result.census.phase}/${result.census.category})` : "";
          throw Object.assign(
            new Error(`PR dependency retirement refused: ${result.reason}${census}`),
            {
              retirement: { ...refusal, committed: selected.committed },
            },
          );
        }
        retirementRemaining(selected);
      };
      inspect(resumed ? detached : entry, true);
      transaction(
        ledger(lock),
        () => {
          retirementRemaining(selected);
          // Recheck after census: rename must not replace even an empty late path
          // or adopt a case-only alias of the sealed canonical stage.
          assertRetirementPath(context.cache, resumed ? entry : detached);
          assertRetirementPath(context.cache, resumed ? detached : entry, plan.installation);
          // Directory checks consume the same budget as the detach they admit.
          retirementRemaining(selected);
          if (!resumed) {
            selected.stage = "unknown";
            renameSync(entry, detached);
          }
          assertRetirementPath(context.cache, detached, plan.installation);
          assertRetirementPath(context.cache, entry);
          selected.stage = "staged";
          if (row) {
            context.db.prepare("DELETE FROM installations WHERE key = ?").run(plan.key);
          }
        },
        false,
        selected,
      );
      try {
        assertRetirementPath(context.cache, detached, plan.installation);
        assertRetirementPath(context.cache, entry);
        selected.stage = "unknown";
        inspect(detached, false);
        if (lstatSync(detached, { throwIfNoEntry: false })) {
          throw new Error("PR dependency retirement path is still present");
        }
        selected.stage = "removed";
      } catch (error) {
        refusal = error.retirement ?? { reason: "retirement-incomplete" };
        const census = refusal.census
          ? ` (${refusal.census.phase}/${refusal.census.category})`
          : "";
        throw Object.assign(
          new Error(
            `Exact PR dependency retirement needs reconciliation with the same sealed plan: ${refusal.reason}${census}`,
            { cause: error },
          ),
          { retirement: { ...refusal, committed: true } },
        );
      }
      return { state: "retired", key: plan.key, planSha256 };
    },
    false,
    selected,
  );
}

export function readDependencyHolds() {
  const cache = dependencyCacheRoot();
  if (!lstatSync(cache, { throwIfNoEntry: false })) {
    return { cache, holds: [] };
  }
  const holds = withCacheOwner(
    cache,
    (lock) => {
      const rows = ledger(lock)
        .db.prepare(`
      SELECT h.*, i.dev, i.ino, i.uid, i.mode FROM holds h
      JOIN installations i ON i.key = h.entry_key
      ORDER BY anchor_path, anchor_dev, anchor_ino, entry_key
    `)
        .all();
      const anchors = new Map();
      for (const row of rows) {
        const key = JSON.stringify([row.anchor_path, row.anchor_dev, row.anchor_ino]);
        if (!anchors.has(key)) {
          anchors.set(key, {
            path: row.anchor_path,
            ...Object.fromEntries(identityKeys.map((name) => [name, row[`anchor_${name}`]])),
            holds: [],
          });
        }
        anchors.get(key).holds.push({ key: row.entry_key, ...identityRecord(row) });
      }
      return [...anchors.values()];
    },
    false,
    true,
  );
  return { cache, holds };
}

export function dependencyHoldState(hold) {
  const inspect = (read, identity) => {
    try {
      const stat = read();
      return { state: rowMatches(identity, "", stat) ? "present" : "changed", stat };
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") {
        return { state: "missing" };
      }
      if (error.message.startsWith("Unsafe PR lifetime directory:")) {
        return { state: "changed" };
      }
      throw error;
    }
  };
  const anchor = inspect(() => directory(hold.path), hold);
  const cache = dependencyCacheRoot();
  const entries = hold.holds.map((entry) =>
    inspect(() => entryIdentity(cache, join(cache, entry.key)), entry),
  );
  return {
    anchor: anchor.state,
    ...(anchor.state === "present" ? { created: anchor.stat.birthtime.toISOString() } : {}),
    entriesIntact: entries.every((entry) => entry.state === "present"),
  };
}

export function releaseFinishedAnchor(reviewed) {
  const cache = dependencyCacheRoot();
  const empty = { state: "already-released", settled: [], retained: [] };
  if (!lstatSync(cache, { throwIfNoEntry: false })) {
    return empty;
  }
  const anchor = {
    path: reviewed.path,
    ...Object.fromEntries(identityKeys.map((key) => [key, BigInt(reviewed[key])])),
  };
  const snapshot = withCacheOwner(
    cache,
    (lock) => {
      const context = ledger(lock);
      if (anchorRows(context.db, anchor).length === 0) {
        return undefined;
      }
      return {
        ...retirementSnapshot(context, anchor, reviewed),
        lifetime: context.db
          .prepare(
            "SELECT * FROM operation_lifetimes WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
          )
          .get(anchor.path, String(anchor.dev), String(anchor.ino)),
      };
    },
    false,
  );
  // Holds alone authorize removal. An already released plan never touches its path.
  if (!snapshot) {
    return empty;
  }
  if (snapshot.lifetime) {
    const row = snapshot.lifetime;
    if (retireLeasedAnchor(anchor, row.lease_path, row).state !== "retired") {
      throw new Error("PR dependency lifetime remains held; retain anchor");
    }
  } else if (lstatSync(anchor.path, { throwIfNoEntry: false })) {
    if (!same(directory(anchor.path), anchor)) {
      throw new Error("PR anchor identity changed; retain it");
    }
    rmSync(anchor.path, { recursive: true });
    if (lstatSync(anchor.path, { throwIfNoEntry: false })) {
      throw new Error("PR anchor retirement not confirmed");
    }
  }
  return withCacheOwner(cache, (lock) => settleRetirement(ledger(lock), anchor, snapshot), false);
}

function retireLeasedAnchor(anchor, path, file) {
  const lease = { path, ...identityRecord(file) };
  const { results } = processLifetime("retire", {
    candidates: [
      { id: anchor.path, path: anchor.path, identity: identityRecord(anchor), lease, targets: [] },
    ],
  });
  return results[0];
}

export function retireAnchorDependencies(anchor, retire) {
  assertAnchor(anchor);
  const path = localLease(anchor);
  if (process.env.OPENCLAW_PR_LIFETIME_FILE === path) {
    const file = physicalFile(path);
    const preload = join(dirname(path), "scripts/pr-lib/dependency-lifetime-inherit.cjs");
    createRequire(import.meta.url).cache[preload].exports.release(path);
    const result = retireLeasedAnchor(anchor, path, file);
    if (result.state !== "retired") {
      console.error(`Retaining PR wrapper ${anchor.path}: ${result.reason}`);
    }
    return;
  }
  const cache = dependencyCacheRoot();
  // Startup without a private projection has nothing to release. Missing
  // ledger state can never authorize settlement of a cache installation.
  if (!lstatSync(cache, { throwIfNoEntry: false })) {
    privateDependencyDonor(anchor.path, join(anchor.path, "node_modules"));
    retire();
    return;
  }
  privateDependencyDonor(anchor.path, join(anchor.path, "node_modules"));
  const snapshot = withCacheOwner(
    cache,
    (lock) => {
      assertAnchor(anchor);
      const context = ledger(lock);
      // A drained group/notification pipe is not the new lifetime's authority:
      // an escaped descendant may still hold FD7. The creator also holds it,
      // so let the next invocation acquire EX after the final descriptor closes.
      if (
        context.db
          .prepare(
            "SELECT 1 FROM operation_lifetimes WHERE anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?",
          )
          .get(anchor.path, String(anchor.dev), String(anchor.ino))
      ) {
        return undefined;
      }
      return retirementSnapshot(context, anchor);
    },
    false,
  );
  if (!snapshot) {
    return;
  }
  // Holds stay committed throughout the creator's full-drain retirement.
  // PID death, missing paths, or failed reentry are never release authority.
  assertAnchor(anchor);
  retire();
  if (lstatSync(anchor.path, { throwIfNoEntry: false })) {
    throw new Error("PR anchor retirement not confirmed");
  }
  withCacheOwner(cache, (lock) => settleRetirement(ledger(lock), anchor, snapshot), false);
}

function collectAndDrain(cache, current, hold) {
  const retired = [];
  const failures = [];
  const outcome = withDependencyCacheLock(cache, (lock) => {
    try {
      collectDependencyRetirements(lock, current, retired);
    } catch (error) {
      failures.push(error);
    }
    try {
      return { held: hold?.(lock) };
    } catch (holdError) {
      return { holdError };
    }
  });
  for (const { path, identity } of retired) {
    try {
      if (!lstatSync(path, { throwIfNoEntry: false })) {
        continue;
      }
      if (!same(directory(path), identity)) {
        throw new Error("PR dependency retirement identity changed after unlock");
      }
      rmSync(path, { recursive: true, force: true });
    } catch (error) {
      failures.push(error);
    }
  }
  if (hold) {
    for (const failure of failures) {
      warnCollection(failure);
    }
    if (outcome.holdError) {
      throw outcome.holdError;
    }
  } else if (failures.length === 1) {
    throw failures[0];
  } else if (failures.length) {
    throw new AggregateError(failures, failures.map((error) => error.message).join("; "));
  }
  return outcome.held;
}

function warnCollection(error) {
  console.error(`Warning: retaining PR dependency cache entries: ${error.message}`);
}

export function collectAndHoldDependencyCache(cache, entry, anchor) {
  return collectAndDrain(cache, entry, (lock) => holdDependencyCache(lock, entry, anchor));
}

// Restore and acquire the requested key in one mutex interval before a frozen
// reader runs. A restore-only handoff leaves a collection/retirement race.
export function holdDependencyCacheForHandoff(cache, entry, anchor, collect = false) {
  const before = lstatSync(cache, { bigint: true, throwIfNoEntry: false });
  const hold = (lock) => {
    if (before && !same(before, directory(cache))) {
      throw new Error("PR dependency cache namespace changed during lookup.");
    }
    return holdDependencyCache(lock, entry, anchor);
  };
  return collect ? collectAndDrain(cache, entry, hold) : withDependencyCacheLock(cache, hold);
}

export function sweepDependencyCaches() {
  if (deferCacheCollection === "1") {
    return;
  }
  const cache = dependencyCacheRoot();
  if (!lstatSync(cache, { throwIfNoEntry: false })) {
    return;
  }
  collectAndDrain(cache, "");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "create-lifetime") {
    const creatorPid = Number(process.argv[4]);
    process.stdout.write(
      createDependencyLifetime(
        claimCreatedAnchor(process.argv[3], creatorPid),
        creatorPid,
        process.argv[5] === "local-cleanup",
      ),
    );
  } else if (process.argv[2] === "register-lifetime") {
    registerDependencyLifetime(claimCreatedAnchor(process.argv[3], Number(process.argv[4])));
  } else if (process.argv[2] === "collect") {
    try {
      sweepDependencyCaches();
    } catch (error) {
      warnCollection(error);
    }
  } else {
    throw new Error("Expected create-lifetime, register-lifetime or collect");
  }
}
