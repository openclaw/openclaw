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

function processLifetime(command, payload, mutexFd) {
  const stdio = ["pipe", "pipe", "pipe"];
  if (mutexFd !== undefined) {
    while (stdio.length < 6) {
      stdio.push("ignore");
    }
    stdio.push(mutexFd);
  }
  const result = spawnSync(
    "python3",
    ["-I", "-B", "-c", lifetimeProcessSource, ...(Array.isArray(command) ? command : [command])],
    {
      // Shared-lock acquisition reads only its inherited FD. Writing "null"
      // can race that short-lived helper's exit and turn success into EPIPE.
      input: payload === null ? undefined : JSON.stringify(payload),
      encoding: "utf8",
      stdio,
      timeout: lifetimeTimeoutMs,
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(
      `PR dependency lifetime inspection failed: ${result.stderr || result.error || result.status}`,
    );
  }
  return JSON.parse(result.stdout || "null");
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

function assertLedgerFiles({ cache, cacheIdentity, path, file, fd, inspect }) {
  if (
    !same(directory(cache), cacheIdentity) ||
    !same(physicalFile(path), file) ||
    !same(fstatSync(fd, { bigint: true }), file)
  ) {
    throw new Error("PR dependency ledger identity changed; retain installations");
  }
  for (const name of readdirSync(cache).filter((entry) => entry.startsWith(`${ledgerName}-`))) {
    if (inspect) {
      throw new Error("PR anchor inspection requires a sidecar-free ledger");
    }
    if (name !== `${ledgerName}-journal`) {
      throw new Error(`Unknown PR dependency ledger auxiliary file: ${name}`);
    }
    physicalFile(join(cache, name));
  }
}

function transaction(context, operation, initialize = false) {
  const { db } = context;
  db.exec("BEGIN IMMEDIATE");
  try {
    if (!initialize) {
      assertLedgerOwner(context);
    }
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch (rollback) {
      // oxlint-disable-next-line preserve-caught-error -- Aggregate cause preserves both the operation and rollback failures.
      throw new Error("PR dependency ledger rollback failed; retain installations", {
        cause: new AggregateError([error, rollback]),
      });
    }
    throw error;
  }
}

function openLedger(cache, cacheIdentity, create, mode) {
  const path = join(cache, ledgerName);
  const inspect = mode === "inspect";
  const recovery = mode === "recovery";
  const readOnly = inspect || mode === "read";
  // Opening a hot journal could repair the database before the sealed preimage
  // is checked. Explicit identity recovery never adopts unfinished SQL work.
  if (recovery && readdirSync(cache).some((name) => name.startsWith(`${ledgerName}-`))) {
    throw new Error("PR dependency recovery requires a journal-free ledger");
  }
  const existing = inspect ? physicalFile(path) : undefined;
  const fd = openSync(
    path,
    (create ? constants.O_RDWR | constants.O_CREAT | constants.O_EXCL : constants.O_RDONLY) |
      constants.O_NOFOLLOW |
      (inspect ? constants.O_NONBLOCK : 0),
    0o600,
  );
  let db;
  try {
    const file = existing ?? physicalFile(path);
    const physical = { cache, cacheIdentity, path, file, fd, inspect };
    assertLedgerFiles(physical);
    if (inspect) {
      const versions = Buffer.alloc(2);
      if (
        readSync(fd, versions, 0, versions.length, 18) !== 2 ||
        versions[0] !== 1 ||
        versions[1] !== 1
      ) {
        throw new Error("PR anchor inspection requires a rollback-journal SQLite header");
      }
    }
    db = new DatabaseSync(path, { timeout: 0, allowExtension: false, readOnly });
    assertLedgerFiles(physical);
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
    const context = { ...physical, db };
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
      if (!readOnly) {
        db.exec(lifetimeSchema);
      }
    }
    assertLedgerFiles(context);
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
      assertLedgerFiles(context);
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
  assertLedgerFiles(context);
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

function ledgerSchemaMatches(db, requireLifetimes) {
  const schema = (database) =>
    database.prepare("SELECT type, name, tbl_name, sql FROM sqlite_schema ORDER BY name").all();
  const expected = new DatabaseSync(":memory:");
  try {
    expected.exec(ledgerSchema);
    if (
      requireLifetimes ||
      db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_lifetimes'").get()
    ) {
      expected.exec(lifetimeSchema);
    }
    return isDeepStrictEqual(schema(db), schema(expected));
  } finally {
    expected.close();
  }
}

function assertRecoverySchema(db) {
  const integrity = db.prepare("PRAGMA quick_check").all();
  if (
    !ledgerSchemaMatches(db, false) ||
    db.prepare("PRAGMA user_version").get().user_version !== 0 ||
    db.prepare("PRAGMA foreign_keys").get().foreign_keys !== 1 ||
    integrity.length !== 1 ||
    integrity[0].quick_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").all().length !== 0
  ) {
    throw new Error("PR dependency recovery ledger schema or integrity differs");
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
        const installations = plan.before.installations.map(({ key }) => ({
          key,
          ...identityRecord(entryIdentity(cache, join(cache, key))),
        }));
        const observedResources = resources();
        const names = [
          ledgerName,
          ".metadata-lock",
          ...installations.map(({ key }) => key),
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
      const beforeOwner = plan.before.owner[0];
      const oldDevice = beforeOwner.cache_dev;
      const newDevice = observed.cache.dev;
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
              const path = identities.get(row.path) ? row.path : join(cache, row.entry_key);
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
          if (!isDeepStrictEqual(physical(), observed)) {
            throw new Error("PR dependency recovery identities changed before adoption");
          }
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
            observed.installations.some(
              (entry) => !rowMatches(entry, "", entryIdentity(cache, join(cache, entry.key))),
            )
          ) {
            throw new Error("PR dependency recovery physical identities changed");
          }
          return "recovered";
        },
        true,
      );
      return { state: result, installations: plan.before.installations.length, planSha256 };
    },
    false,
    false,
    true,
  );
}

function reportCacheMetadataWait(started, finished) {
  const seconds = ((finished - started) / 1_000).toFixed(3);
  console.error(`openclaw-pr-timing phase=dependency-cache-metadata-wait seconds=${seconds}`);
}

function isStorageExhausted(error) {
  return error?.code === "ENOSPC" || error?.code === "EDQUOT";
}

function withCacheOwner(cache, operation, initialize, readOnly = false, recovery = false) {
  const mode = recovery ? "recovery" : readOnly ? "read" : "write";
  return withMetadataOwner(cache, operation, initialize, mode);
}

function withMetadataOwner(cache, operation, initialize, mode, inspectionWait) {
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
  const timeMetadataWait = process.env.OPENCLAW_PR_PHASE_TIMINGS === "1";
  const started = performance.now();
  let deadline = started + 1_000;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const inspectionDeadline = inspectionWait ? performance.now() + inspectionWait.waitMs : 0;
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
    if (mode === "inspect") {
      if (!admissible || !inspectionWait || performance.now() >= inspectionDeadline) {
        const reason = admissible ? "metadata is busy" : "ledger is missing";
        throw new Error(`PR dependency cache ${reason}; retain ${path}`);
      }
      Atomics.wait(pause, 0, 0, Math.max(0, Math.min(10, inspectionDeadline - performance.now())));
      inspectionWait.assertStable();
      continue;
    }
    // Validation or a completed retirement may consume the wait budget without
    // contention. Bound failed acquisition, not the first admissible attempt.
    if (performance.now() >= deadline) {
      if (timeMetadataWait) {
        reportCacheMetadataWait(started, performance.now());
      }
      const reason = lstatSync(join(cache, ledgerName), { throwIfNoEntry: false })
        ? `metadata is busy after ${Math.round(performance.now() - started)} ms`
        : "ledger is missing";
      throw new Error(`PR dependency cache ${reason}; retain ${path}`);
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
          deadline = started + lifetimeTimeoutMs;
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
          const checked = processLifetime("retire", {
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
          });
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
  const acquired = timeMetadataWait ? performance.now() : started;
  assertCache();
  const identity = directory(path);
  const owner = join(path, `owner-${process.pid}-${randomUUID()}`);
  const mutexPath = join(path, "lifetime");
  let ownerIdentity;
  let mutexFd;
  try {
    mkdirSync(owner, { mode: 0o700 });
    ownerIdentity = directory(owner);
    mutexFd = openSync(mutexPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600);
  } catch (error) {
    if (isStorageExhausted(error) && same(directory(path), identity)) {
      if (ownerIdentity && same(directory(owner), ownerIdentity)) {
        rmdirSync(owner);
      }
      rmdirSync(path);
    }
    throw error;
  }
  const lock = { cache, path, identity, owner };
  let context;
  try {
    processLifetime(["shared", "6"], null, mutexFd);
    if (timeMetadataWait) {
      reportCacheMetadataWait(started, acquired);
    }
    if (created && readdirSync(cache).some((name) => name !== ".metadata-lock")) {
      throw new Error("New PR dependency namespace changed before initialization");
    }
    context = openLedger(cache, cacheIdentity, created, mode);
    Object.assign(context, {
      lockPath: path,
      lockIdentity: identity,
      owner,
      ownerIdentity,
      mutexFd,
    });
    ledgers.set(lock, context);
    return operation(lock);
  } finally {
    ledgers.delete(lock);
    try {
      if (context) {
        closeLedger(context);
      }
    } finally {
      // A changed-owner release failure wins even when the operation failed:
      // uncertain ownership must stay visible and retain the lock.
      try {
        releaseDependencyCacheLock(path, identity, owner, ownerIdentity, mutexPath, mutexFd);
      } finally {
        closeSync(mutexFd);
      }
    }
  }
}

function releaseDependencyCacheLock(path, identity, owner, ownerIdentity, mutexPath, mutexFd) {
  if (!same(directory(path), identity) || !same(directory(owner), ownerIdentity)) {
    throw new Error("PR cache metadata lock changed; retain it");
  }
  if (!same(physicalFile(mutexPath), fstatSync(mutexFd, { bigint: true }))) {
    throw new Error("PR metadata lifetime changed");
  }
  rmSync(mutexPath);
  rmdirSync(owner);
  rmdirSync(path);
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
  const present = lstatSync(entry, { throwIfNoEntry: false });
  const row = context.db.prepare("SELECT * FROM installations WHERE key = ?").get(basename(entry));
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
    return false;
  }
  if (dirname(stage) !== context.cache || !/^install-[0-9]+-[A-Za-z0-9]+$/.test(basename(stage))) {
    throw new Error("Frozen dependency stage is outside its owned namespace");
  }
  directory(stage);
  // Current producers recorded the stage first; old frozen producers retain
  // the explicit >24h orphan policy if they die between rename and commit.
  renameSync(stage, entry);
  acquire(context, entry, anchor, true, stage);
  return true;
}

const dependencyTransitions = `
    SELECT t.*, l.retired, l.lease_path, l.dev AS lease_dev, l.ino AS lease_ino,
      l.uid AS lease_uid, l.mode AS lease_mode FROM dependency_transitions t
    LEFT JOIN operation_lifetimes l ON l.anchor_path = t.anchor_path
      AND l.anchor_dev = t.anchor_dev AND l.anchor_ino = t.anchor_ino`;

function unpublishedStage(context, stage, anchor, requireLease) {
  assertAnchor(anchor);
  if (dirname(stage) !== context.cache || !/^install-[0-9]+-[A-Za-z0-9]+$/.test(basename(stage))) {
    throw new Error("Frozen dependency stage is outside its owned namespace");
  }
  const row = context.db
    .prepare(`${dependencyTransitions} WHERE t.path = ? AND t.kind = 'install'`)
    .get(stage);
  if (!row) {
    return undefined;
  }
  if (
    row.anchor_path !== anchor.path ||
    row.anchor_dev !== String(anchor.dev) ||
    row.anchor_ino !== String(anchor.ino)
  ) {
    throw new Error("Frozen dependency stage belongs to a different anchor");
  }
  if (!lstatSync(stage, { throwIfNoEntry: false })) {
    return undefined;
  }
  if (
    requireLease &&
    (row.retired !== 0 ||
      row.lease_path !== process.env.OPENCLAW_PR_LIFETIME_FILE ||
      !hasStageLifetime(context.cache, row) ||
      !rowMatches(row, "lease_", fstatSync(7, { bigint: true })))
  ) {
    throw new Error("PR operation lifetime changed");
  }
  const current = directory(stage);
  if (!rowMatches(row, "", current)) {
    throw new Error("PR dependency stage identity changed");
  }
  return current;
}

function discardableStage(cache, stage, anchor) {
  try {
    return withDependencyCacheLock(cache, (lock) =>
      unpublishedStage(ledger(lock), stage, anchor, false),
    );
  } catch (error) {
    if (!isStorageExhausted(error)) {
      throw error;
    }
    const context = openLedger(cache, directory(cache), false, true);
    try {
      return unpublishedStage(context, stage, anchor, true);
    } finally {
      closeLedger(context);
    }
  }
}

export function discardDependencyCacheStage(cache, stage, anchor) {
  const identity = discardableStage(cache, stage, anchor);
  if (!identity) {
    return false;
  }
  drainDependencyDirectory(stage, identity);
  return withDependencyCacheLock(cache, (lock) => {
    const context = ledger(lock);
    assertAnchor(anchor);
    if (lstatSync(stage, { throwIfNoEntry: false })) {
      throw new Error("PR dependency stage identity changed after removal");
    }
    return (
      context.db
        .prepare(
          `DELETE FROM dependency_transitions WHERE path = ? AND kind = 'install'
         AND anchor_path = ? AND anchor_dev = ? AND anchor_ino = ?
         AND dev = ? AND ino = ? AND uid = ? AND mode = ?`,
        )
        .run(
          stage,
          anchor.path,
          String(anchor.dev),
          String(anchor.ino),
          ...identityValues(identity),
        ).changes === 1
    );
  });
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
  const eligibleInstallations = () =>
    eligible.all().filter((row) => join(context.cache, row.key) !== current);
  const registered = context.db.prepare("SELECT 1 FROM installations WHERE key = ?");
  const related = context.db.prepare(`${dependencyTransitions} WHERE t.entry_key = ?`);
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
  const ordered = context.db.prepare(`${dependencyTransitions} ORDER BY t.path`).all();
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
    .slice(4, 4 + budget);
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

function inspectAnchor(path, dev, ino, waitMs, waitForPresent) {
  const decimal = /^(?:0|[1-9][0-9]{0,19})$/;
  if (
    !path ||
    resolve(path) !== path ||
    dirname(path) === path ||
    !decimal.test(dev) ||
    !decimal.test(ino)
  ) {
    throw new Error("Expected a normalized absolute anchor path and decimal device/inode");
  }
  const cache = dependencyCacheRoot();
  const cacheDirectories = [dirname(cache), cache].map((cachePath) => ({
    path: cachePath,
    identity: lstatSync(cachePath, { bigint: true }),
  }));
  const lexicalParent = dirname(path);
  const parentPath = realpathSync.native(lexicalParent);
  const physicalPath = join(parentPath, basename(path));
  const assertOutsideCache = (stat) => {
    if (
      cacheDirectories.some(
        ({ identity }) => identity.dev === stat.dev && identity.ino === stat.ino,
      )
    ) {
      throw new Error("PR anchor inspection requires a path outside the dependency cache");
    }
  };
  const parentFd = openSync(
    parentPath,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const parent = fstatSync(parentFd, { bigint: true });
    const readAnchor = () => {
      if (
        realpathSync.native(lexicalParent) !== parentPath ||
        !same(lstatSync(parentPath, { bigint: true }), parent)
      ) {
        throw new Error("PR anchor inspection parent identity changed");
      }
      for (const { path: cachePath, identity } of cacheDirectories) {
        if (!same(lstatSync(cachePath, { bigint: true }), identity)) {
          throw new Error("PR anchor inspection cache identity changed");
        }
      }
      for (let ancestor = parentPath; ; ancestor = dirname(ancestor)) {
        assertOutsideCache(lstatSync(ancestor, { bigint: true }));
        if (dirname(ancestor) === ancestor) {
          break;
        }
      }
      const present = lstatSync(physicalPath, { bigint: true, throwIfNoEntry: false });
      if (present) {
        assertOutsideCache(present);
        if (!present.isDirectory() || String(present.dev) !== dev || String(present.ino) !== ino) {
          throw new Error("PR anchor inspection directory identity differs");
        }
      }
      return present;
    };
    const before = readAnchor();
    if (waitMs && Boolean(before) !== waitForPresent) {
      throw new Error(
        waitForPresent
          ? "PR anchor inspection with --wait-present-ms requires a present anchor"
          : "PR anchor inspection with --wait-ms requires an absent anchor",
      );
    }
    const assertAnchorStable = () => {
      const after = readAnchor();
      if (before ? !after || !same(before, after) : after) {
        throw new Error("PR anchor inspection directory identity changed");
      }
    };
    const receipt = withMetadataOwner(
      cache,
      (lock) => {
        if (waitMs) {
          assertAnchorStable();
        }
        const context = ledger(lock);
        if (!ledgerSchemaMatches(context.db, true)) {
          throw new Error("PR anchor inspection ledger schema differs");
        }
        const tables = ["holds", ...Object.keys(lifetimeRecoveryTables)];
        const columns = tables.map(
          (table) => `EXISTS (SELECT 1 FROM ${table}
          WHERE anchor_path = :path OR (anchor_dev = :dev AND anchor_ino = :ino)) AS ${table}`,
        );
        const rows = context.db.prepare(`SELECT ${columns.join(", ")}`).get({ path, dev, ino });
        assertAnchorStable();
        return {
          version: 1,
          anchor: { path, dev, ino },
          anchorPresent: Boolean(before),
          cache: { path: cache, ...identityRecord(context.cacheIdentity) },
          ledger: { path: context.path, ...identityRecord(context.file) },
          references: Object.fromEntries(tables.map((table) => [table, Boolean(rows[table])])),
        };
      },
      false,
      "inspect",
      waitMs ? { waitMs, assertStable: assertAnchorStable } : undefined,
    );
    assertAnchorStable();
    return receipt;
  } finally {
    closeSync(parentFd);
  }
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

function drainDependencyDirectory(path, identity) {
  if (!lstatSync(path, { throwIfNoEntry: false })) {
    return;
  }
  if (!same(directory(path), identity)) {
    throw new Error("PR dependency retirement identity changed after unlock");
  }
  rmSync(path, { recursive: true, force: true });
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
      drainDependencyDirectory(path, identity);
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
  const inspectUsage =
    "inspect-anchor <path> <dev> <ino> [--wait-ms <ms> | --wait-present-ms <ms>]";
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
  } else if (process.argv[2] === "inspect-anchor") {
    const [path, dev, ino, flag, value] = process.argv.slice(3);
    const waitMs = value === undefined ? undefined : Number(value);
    const waitForPresent = flag === "--wait-present-ms";
    if (
      process.argv.length !== 6 &&
      (process.argv.length !== 8 ||
        (flag !== "--wait-ms" && !waitForPresent) ||
        !/^[1-9][0-9]{0,4}$/.test(value) ||
        waitMs > 10_000)
    ) {
      throw new Error(`Expected ${inspectUsage} with a wait of 1–10000 ms`);
    }
    process.stdout.write(
      `${JSON.stringify(inspectAnchor(path, dev, ino, waitMs, waitForPresent))}\n`,
    );
  } else if (process.argv[2] === "collect") {
    try {
      sweepDependencyCaches();
    } catch (error) {
      warnCollection(error);
    }
  } else {
    throw new Error(`Expected create-lifetime, register-lifetime, ${inspectUsage}, or collect`);
  }
}
