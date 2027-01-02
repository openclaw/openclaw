import assert from "node:assert/strict";
import childProcess, { spawn as spawnFixture, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const self = fileURLToPath(import.meta.url);
const owner = resolve("scripts/pr-lib/cache-lifetime.mjs");
const flag = "OPENCLAW_PR_DEFER_CACHE_COLLECTION";

function fixture(t, value) {
  // openclaw-temp-dir: allow dependency-free subprocess fixtures own HOME and cleanup.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "pr-cache-deferral-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, HOME: root, TMPDIR: root, TMP: root, TEMP: root };
  for (const key of Object.keys(env)) {
    if (key.startsWith("OPENCLAW_PR_")) {
      delete env[key];
    }
  }
  if (value !== undefined) {
    env[flag] = value;
  }
  return { root, env };
}

function run(args, env, options = {}) {
  return spawnSync(process.execPath, args, {
    env,
    encoding: "utf8",
    timeout: 15_000,
    ...options,
  });
}

function succeeded(result) {
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
}

function startInspectionFixtureProcess(args, env) {
  const child = spawnFixture(process.execPath, args, {
    env,
    stdio: ["pipe", "pipe", "pipe", "pipe"],
    timeout: 10_000,
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr += chunk;
  });
  const exit = once(child, "close").then(([status]) => ({ status, stdout, stderr }));
  const ready = Promise.race([
    once(child.stdio[3], "data"),
    exit.then(({ status, stderr: reason }) => {
      throw new Error(`Expected fixture readiness before exit ${status}: ${reason}`);
    }),
  ]);
  return { input: child.stdin, exit, ready };
}

async function inspectionFixture(t, initialize = true) {
  const f = fixture(t);
  const cache = join(f.root, ".cache/openclaw/pr-dependencies/v3");
  const database = join(cache, "lifetime.sqlite");
  const path = join(f.root, "anchor");
  mkdirSync(path, { mode: 0o700 });
  const { dev, ino } = lstatSync(path, { bigint: true });
  if (initialize) {
    const { withDependencyCacheLock } = await import(pathToFileURL(owner));
    withDependencyCacheLock(cache, () => {});
  }
  return { ...f, cache, database, anchor: { path, dev: String(dev), ino: String(ino) } };
}

function inspect(f, path = f.anchor.path, dev = f.anchor.dev, ino = f.anchor.ino) {
  return run([owner, "inspect-anchor", path, dev, ino], f.env);
}

function assertInspectionRefused(result, reason) {
  assert.equal(result.status, 1, `${result.stdout}\n${result.stderr}`);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, reason);
}

function editInspectionLedger(f, edit) {
  const db = new DatabaseSync(f.database);
  try {
    edit(db);
  } finally {
    db.close();
  }
}

function seedInspectionReferences(f, [hold, pending, operation, transition]) {
  const entry = "a".repeat(64);
  const stage = join(f.cache, "install-1-synthetic");
  const lease = join(f.cache, "lease-synthetic");
  editInspectionLedger(f, (db) => {
    db.exec(
      "DELETE FROM holds; DELETE FROM pending_lifetimes; DELETE FROM operation_lifetimes; DELETE FROM dependency_transitions;",
    );
    db.prepare("INSERT OR IGNORE INTO installations VALUES (?, '1', '1', '1', '16832', 0, 0)").run(
      entry,
    );
    db.prepare("INSERT INTO holds VALUES (?, ?, ?, ?, '1', '16832')").run(entry, ...hold);
    db.prepare("INSERT INTO pending_lifetimes VALUES (?, ?, ?, '1', '16832', ?, 1, 0)").run(
      ...pending,
      lease,
    );
    db.prepare(
      "INSERT INTO operation_lifetimes VALUES (?, ?, ?, '1', '16832', ?, '1', '1', '1', '33152', 1)",
    ).run(...operation, lease);
    db.prepare(
      "INSERT INTO dependency_transitions VALUES (?, ?, 'install', ?, ?, ?, ?, ?, '1', '16832')",
    ).run(stage, entry, ...transition, f.anchor.dev, f.anchor.ino);
  });
}

async function runOperation() {
  const [mode, anchorPath] = process.argv.slice(3);
  const cache = join(process.env.HOME, ".cache/openclaw/pr-dependencies/v3");
  let retirements = 0;
  let collectionQueries = 0;
  let collecting = false;
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql) {
    if (collecting && sql === "SELECT * FROM pending_lifetimes") {
      collectionQueries++;
    }
    return prepare.call(this, sql);
  };
  const spawn = childProcess.spawnSync;
  childProcess.spawnSync = (command, args, options) => {
    if (command === "python3") {
      assert.equal(args[2], "-c", "unexpected process adapter invocation");
      if (args[4] === "retire") {
        retirements++;
        const { candidates } = JSON.parse(options.input);
        return {
          status: 0,
          stdout: JSON.stringify({ results: candidates.map(({ id }) => ({ id, state: "held" })) }),
          stderr: "",
        };
      }
      assert.equal(args[4], "shared", "unexpected process inspection");
    }
    return spawn(command, args, options);
  };
  syncBuiltinESMExports();
  const api = await import(pathToFileURL(owner));
  const anchor = api.claimCreatedAnchor(anchorPath, process.ppid);
  assert.throws(() => api.claimCreatedAnchor(anchorPath, process.ppid + 1), /descriptor differs/);
  const entry = join(cache, "a".repeat(64));
  api.withDependencyCacheLock(cache, (lock) => {
    const stage = api.stageDependencyCache(lock, entry, anchor);
    for (const name of ["tsx", "zod", "minimatch", "yaml"]) {
      const path = join(stage, "node_modules", name);
      mkdirSync(path, { recursive: true });
      writeFileSync(join(path, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
    }
    api.publishDependencyCache(lock, stage, entry, anchor);
  });
  const destination = join(anchorPath, "node_modules");
  assert.equal(api.privateDependencyDonor(entry, destination), true);
  succeeded(
    run(
      [
        resolve("scripts/pr-lib/materialize-dependencies.mjs"),
        join(entry, "node_modules"),
        destination,
      ],
      process.env,
    ),
  );
  assert.equal(realpathSync(join(destination, "tsx")), join(entry, "node_modules/tsx"));

  if (mode === "admission") {
    const materializer = resolve("scripts/pr-lib/materialize-dependencies.mjs");
    const refusingHelper = join(process.env.HOME, "refusing-helper.mjs");
    writeFileSync(
      refusingHelper,
      `import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { withDependencyCacheLock } from ${JSON.stringify(pathToFileURL(owner).href)};
// Invalidate only this fixture's hold after the caller's successful preflight.
withDependencyCacheLock(${JSON.stringify(cache)}, () => {
  const db = new DatabaseSync(${JSON.stringify(join(cache, "lifetime.sqlite"))});
  try { db.prepare("DELETE FROM holds WHERE anchor_path = ?").run(${JSON.stringify(anchorPath)}); }
  finally { db.close(); }
});
writeFileSync(${JSON.stringify(join(entry, "node_modules/tsx/package.json"))}, "{");
process.on("exit", code => console.error("selected-helper-exit=" + code));
const result = spawnSync(process.execPath, [${JSON.stringify(materializer)}, ...process.argv.slice(2)], {
  stdio: "inherit",
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 2;
`,
    );
    const bootstrap = readFileSync("scripts/pr", "utf8")
      .split("<<'EOF_TOOLING'\n")[1]
      .split("\nEOF_TOOLING")[0];
    const refused = run(
      [
        "--input-type=module",
        "-",
        refusingHelper,
        process.env.HOME,
        destination,
        "",
        owner,
        "",
        "bash",
        "-p",
        resolve("scripts/pr-lib/export-tree.sh"),
      ],
      {
        ...process.env,
        OPENCLAW_PR_GIT: "git",
        OPENCLAW_PR_CACHE_COLLECTION_PID: String(process.pid),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      { input: bootstrap },
    );
    assert.equal(refused.status, 1, refused.stdout + refused.stderr);
    assert.match(refused.stderr, /selected-helper-exit=1\b/);
    assert.match(refused.stderr, /Private cache donor has no matching anchor lifetime hold/);
    assert.doesNotMatch(refused.stderr, /Cannot resolve installed|Installing frozen/);
    assert.equal(realpathSync(join(destination, "tsx")), join(entry, "node_modules/tsx"));
    return;
  }

  if (mode === "retire-owned") {
    let retired = false;
    api.retireAnchorDependencies(anchor, () => {
      rmSync(anchorPath, { recursive: true });
      retired = true;
    });
    assert.equal(retired, true);
    assert.equal(existsSync(anchorPath), false);
    assert.equal(retirements, 0, "own retirement must not run shared collection");
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT settled FROM installations").get().settled, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM holds").get().n, 0);
    } finally {
      db.close();
    }
  } else {
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT count(*) AS n FROM operation_lifetimes").get().n, 1);
      assert.equal(db.prepare("SELECT count(*) AS n FROM holds").get().n, 1);
    } finally {
      db.close();
    }
    collecting = true;
    const retired = api.withDependencyCacheLock(cache, (lock) =>
      api.collectUnusedDependencyCaches(lock, entry),
    );
    collecting = false;
    assert.deepEqual(retired, []);
    const deferred = process.env[flag] === "1";
    assert.equal(collectionQueries, deferred ? 0 : 1);
    assert.equal(retirements, deferred ? 0 : 1);
    assert.throws(() => api.collectUnusedDependencyCaches({}), /lock ownership changed/);
    let removed = false;
    api.retireAnchorDependencies(anchor, () => {
      removed = true;
    });
    assert.equal(removed, false, "FD7 operation lifetime remains protected");
  }
}

if (process.argv[2] === "operation") {
  await runOperation();
} else {
  test(
    "exact anchor inspection matches path or device and inode across all lifetime tables",
    { skip: process.platform === "win32" },
    async (t) => {
      const f = await inspectionFixture(t);
      const { path, dev, ino } = f.anchor;
      const otherPath = join(f.root, "unrelated");
      const otherDev = String(BigInt(dev) + 1n);
      const unrelated = [otherPath, otherDev, ino];
      const pathOnly = [path, otherDev, ino];
      const inodeOnly = [otherPath, dev, ino];
      for (const [present, hold, pending, operation, transition] of [
        [true, unrelated, unrelated, unrelated, unrelated],
        [true, pathOnly, unrelated, inodeOnly, unrelated],
        [true, unrelated, pathOnly, unrelated, inodeOnly],
        [true, inodeOnly, unrelated, pathOnly, unrelated],
        [false, unrelated, inodeOnly, unrelated, pathOnly],
        [false, unrelated, unrelated, unrelated, unrelated],
      ]) {
        if (!present) {
          rmSync(path, { recursive: true, force: true });
        }
        seedInspectionReferences(f, [hold, pending, operation, transition]);
        const bytes = readFileSync(f.database);
        const result = inspect(f);
        succeeded(result);
        const receipt = JSON.parse(result.stdout);
        assert.equal(receipt.version, 1);
        assert.deepEqual(receipt.anchor, f.anchor);
        assert.equal(receipt.anchorPresent, present);
        assert.equal(receipt.cache.path, f.cache);
        assert.equal(receipt.ledger.path, f.database);
        assert.deepEqual(receipt.references, {
          holds: hold !== unrelated,
          pending_lifetimes: pending !== unrelated,
          operation_lifetimes: operation !== unrelated,
          dependency_transitions: transition !== unrelated,
        });
        assert.deepEqual(readFileSync(f.database), bytes);
        assert.deepEqual(readdirSync(f.cache), ["lifetime.sqlite"]);
      }
    },
  );

  test(
    "exact anchor inspection leaves live and stale native metadata locks in place",
    { skip: process.platform === "win32" },
    async (t) => {
      const f = await inspectionFixture(t);
      const lock = join(f.cache, ".metadata-lock");
      const { withDependencyCacheLock } = await import(pathToFileURL(owner));
      withDependencyCacheLock(f.cache, ({ owner: lockOwner }) => {
        const before = readdirSync(lock);
        assertInspectionRefused(inspect(f), /metadata is busy/);
        assert.deepEqual(readdirSync(lock), before);
        assert.equal(existsSync(lockOwner), true);
      });
      const exited = run(["-e", ""], f.env);
      succeeded(exited);
      const stale = join(lock, `owner-${exited.pid}-aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa`);
      mkdirSync(stale, { recursive: true, mode: 0o700 });
      assertInspectionRefused(inspect(f), /metadata is busy/);
      assert.equal(existsSync(stale), true);
      const { path, dev, ino } = f.anchor;
      assertInspectionRefused(
        run([owner, "inspect-anchor", path, dev, ino, "--wait-present-ms", "50"], f.env),
        /metadata is busy/,
      );
      assert.equal(existsSync(stale), true);
      rmSync(path, { recursive: true });
      assertInspectionRefused(
        run([owner, "inspect-anchor", path, dev, ino, "--wait-ms", "50"], f.env),
        /metadata is busy/,
      );
      assert.equal(existsSync(stale), true);
    },
  );

  for (const [presence, outcome] of [
    ["absent", "released"],
    ["absent", "released at deadline"],
    ["absent", "deadline"],
    ["absent", "reappeared"],
    ["present", "released"],
    ["present", "deadline"],
    ["present", "disappeared"],
    ["present", "replaced"],
  ]) {
    const expectPresent = presence === "present";
    test(
      `${presence} anchor ${expectPresent ? "precheck" : "postcheck"} with a live metadata holder: ${outcome}`,
      { skip: process.platform === "win32" },
      async (t) => {
        const f = await inspectionFixture(t);
        const { path, dev, ino } = f.anchor;
        const moved = join(f.root, "moved");
        if (!expectPresent) {
          renameSync(path, moved);
        }
        const bytes = readFileSync(f.database);
        const holder = startInspectionFixtureProcess(
          [
            "--input-type=module",
            "-e",
            `
        import { readSync, writeSync } from "node:fs";
        import { withDependencyCacheLock } from ${JSON.stringify(pathToFileURL(owner).href)};
        withDependencyCacheLock(process.argv[1], () => {
          writeSync(3, "held");
          readSync(0, Buffer.alloc(1));
        });
      `,
            f.cache,
          ],
          f.env,
        );
        let inspector;
        try {
          await holder.ready;
          const waitMs = outcome.includes("deadline") ? "250" : "3000";
          const releaseAtDeadline = outcome === "released at deadline";
          const preload = `
          import { readSync, writeSync } from "node:fs";
          const wait = Atomics.wait;
          let signaled = false;
          Atomics.wait = (...args) => {
            if (!signaled) {
              writeSync(3, "waiting");
              signaled = true;
              if (${releaseAtDeadline}) {
                readSync(0, Buffer.alloc(1));
                return wait(args[0], args[1], args[2], ${waitMs});
              }
            }
            return wait(...args);
          };
        `;
          inspector = startInspectionFixtureProcess(
            [
              "--import",
              `data:text/javascript,${encodeURIComponent(preload)}`,
              owner,
              "inspect-anchor",
              path,
              dev,
              ino,
              expectPresent ? "--wait-present-ms" : "--wait-ms",
              waitMs,
            ],
            f.env,
          );
          await inspector.ready;
          if (outcome === "reappeared") {
            renameSync(moved, path);
          } else if (outcome === "disappeared" || outcome === "replaced") {
            renameSync(path, moved);
            if (outcome === "replaced") {
              mkdirSync(path, { mode: 0o700 });
            }
          }
          if (outcome !== "deadline") {
            holder.input.end();
            succeeded(await holder.exit);
          }
          inspector.input.end();
          const result = await inspector.exit;
          if (outcome.startsWith("released")) {
            succeeded(result);
            const receipt = JSON.parse(result.stdout);
            assert.deepEqual(receipt.anchor, f.anchor);
            assert.equal(receipt.anchorPresent, expectPresent);
            assert.deepEqual(receipt.references, {
              holds: false,
              pending_lifetimes: false,
              operation_lifetimes: false,
              dependency_transitions: false,
            });
          } else if (outcome === "deadline") {
            assertInspectionRefused(result, /metadata is busy/);
            assert.equal(existsSync(join(f.cache, ".metadata-lock")), true);
          } else if (outcome === "replaced") {
            assertInspectionRefused(result, /directory identity differs/);
          } else {
            assertInspectionRefused(result, /directory identity changed/);
          }
          assert.deepEqual(readFileSync(f.database), bytes);
        } finally {
          holder.input.end();
          inspector?.input.end();
          await holder.exit;
          await inspector?.exit;
        }
        assert.deepEqual(readdirSync(f.cache), ["lifetime.sqlite"]);
      },
    );
  }

  test(
    "exact anchor inspection refuses missing, changed or journaled ledger state",
    { skip: process.platform === "win32" },
    async (t) => {
      const f = await inspectionFixture(t, false);
      assertInspectionRefused(inspect(f), /ENOENT/);
      assert.equal(existsSync(f.cache), false);
      mkdirSync(f.cache, { recursive: true, mode: 0o700 });
      assertInspectionRefused(inspect(f), /ledger is missing/);
      assert.deepEqual(readdirSync(f.cache), []);

      rmSync(f.cache, { recursive: true });
      const { withDependencyCacheLock } = await import(pathToFileURL(owner));
      withDependencyCacheLock(f.cache, () => {});
      for (const suffix of ["-journal", "-wal", "-shm", "-unknown"]) {
        const sidecar = f.database + suffix;
        writeFileSync(sidecar, "sentinel", { mode: 0o600 });
        assertInspectionRefused(inspect(f), /sidecar-free/);
        assert.equal(readFileSync(sidecar, "utf8"), "sentinel");
        rmSync(sidecar);
      }
      editInspectionLedger(f, (db) => db.exec("PRAGMA journal_mode=WAL"));
      const walBytes = readFileSync(f.database);
      assertInspectionRefused(inspect(f), /rollback-journal SQLite header/);
      assert.deepEqual(readdirSync(f.cache), ["lifetime.sqlite"]);
      assert.deepEqual(readFileSync(f.database), walBytes);

      editInspectionLedger(f, (db) =>
        db.exec("PRAGMA journal_mode=DELETE; DROP TABLE operation_lifetimes"),
      );
      assertInspectionRefused(inspect(f), /ledger schema differs/);
      editInspectionLedger(f, (db) => db.exec("UPDATE owner SET db_ino = '0'"));
      assertInspectionRefused(inspect(f), /ledger owner differs/);
      assert.deepEqual(readdirSync(f.cache), ["lifetime.sqlite"]);
    },
  );

  test(
    "exact anchor inspection rejects malformed input and replacement directories",
    { skip: process.platform === "win32" },
    async (t) => {
      const f = await inspectionFixture(t);
      const { path } = f.anchor;
      assertInspectionRefused(inspect(f, "relative"), /normalized absolute anchor path/);
      assertInspectionRefused(inspect(f, path, "01"), /decimal device\/inode/);
      const args = [owner, "inspect-anchor", path, f.anchor.dev, f.anchor.ino, "--wait-ms"];
      assertInspectionRefused(run([...args, "10001"], f.env), /Expected inspect-anchor/);
      assertInspectionRefused(run([...args, "1"], f.env), /requires an absent anchor/);
      assertInspectionRefused(
        run(
          [
            owner,
            "inspect-anchor",
            join(f.root, "absent"),
            f.anchor.dev,
            f.anchor.ino,
            "--wait-present-ms",
            "1",
          ],
          f.env,
        ),
        /requires a present anchor/,
      );
      assertInspectionRefused(inspect(f, join(f.cache, "absent")), /outside the dependency cache/);
      const cacheAlias = join(f.root, "cache-alias");
      symlinkSync(f.cache, cacheAlias);
      assertInspectionRefused(
        inspect(f, join(cacheAlias, "absent")),
        /outside the dependency cache/,
      );
      const cacheCaseAlias = join(f.cache, "..", "V3");
      if (existsSync(cacheCaseAlias)) {
        assertInspectionRefused(
          inspect(f, join(cacheCaseAlias, "absent")),
          /outside the dependency cache/,
        );
      }
      const cacheVolumeAlias = join("/System/Volumes/Data", f.cache);
      if (process.platform === "darwin" && existsSync(cacheVolumeAlias)) {
        const { dev, ino } = lstatSync(f.cache, { bigint: true });
        const alias = lstatSync(cacheVolumeAlias, { bigint: true });
        if (alias.dev === dev && alias.ino === ino) {
          assertInspectionRefused(
            inspect(f, join(cacheVolumeAlias, "absent")),
            /outside the dependency cache/,
          );
        }
      }
      const original = join(f.root, "original");
      renameSync(path, original);
      symlinkSync(original, path);
      assertInspectionRefused(inspect(f), /directory identity differs/);
      rmSync(path);
      mkdirSync(path, { mode: 0o700 });
      assertInspectionRefused(inspect(f), /directory identity differs/);
      assert.deepEqual(readdirSync(f.cache), ["lifetime.sqlite"]);
    },
  );

  test(
    "exact anchor inspection refuses a directory that disappears while taking the mutex",
    { skip: process.platform === "win32" },
    async (t) => {
      const f = await inspectionFixture(t);
      const preload = `
      import childProcess from "node:child_process";
      import { renameSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const spawn = childProcess.spawnSync;
      childProcess.spawnSync = (...args) => {
        const result = spawn(...args);
        renameSync(${JSON.stringify(f.anchor.path)}, ${JSON.stringify(join(f.root, "moved"))});
        return result;
      };
      syncBuiltinESMExports();
    `;
      const result = run(
        [
          "--import",
          `data:text/javascript,${encodeURIComponent(preload)}`,
          owner,
          "inspect-anchor",
          f.anchor.path,
          f.anchor.dev,
          f.anchor.ino,
        ],
        f.env,
      );
      assertInspectionRefused(result, /directory identity changed/);
      assert.equal(existsSync(f.anchor.path), false);
      assert.deepEqual(readdirSync(f.cache), ["lifetime.sqlite"]);
    },
  );

  test("sweep defers before cache discovery; CLI does not swallow invalid flags", (t) => {
    for (const value of [undefined, "1", "", "true"]) {
      const f = fixture(t, value);
      f.env.HOME = join(f.root, "missing-home");
      const result = run(
        value === undefined || value === "1"
          ? [
              "--input-type=module",
              "-e",
              `import { sweepDependencyCaches } from ${JSON.stringify(pathToFileURL(owner).href)}; sweepDependencyCaches();`,
            ]
          : [owner, "collect"],
        f.env,
      );
      if (value === "1") {
        succeeded(result);
      } else {
        assert.notEqual(result.status, 0);
        assert.match(
          result.stderr,
          value === undefined ? /ENOENT/ : /OPENCLAW_PR_DEFER_CACHE_COLLECTION/,
        );
      }
    }
  });

  test("missing and mismatched packages still request frozen dependency installation", (t) => {
    const f = fixture(t);
    const modules = join(f.root, "source/node_modules");
    const anchor = join(f.root, "anchor");
    const args = [
      resolve("scripts/pr-lib/materialize-dependencies.mjs"),
      modules,
      join(anchor, "node_modules"),
    ];
    const missing = run(args, f.env);
    assert.equal(missing.status, 78, missing.stderr);
    assert.match(missing.stderr, /Cannot resolve installed scripts\/pr dependency 'tsx'/);
    mkdirSync(join(modules, "tsx"), { recursive: true });
    mkdirSync(anchor);
    writeFileSync(join(modules, "tsx/package.json"), '{"version":"1.0.0"}');
    writeFileSync(join(anchor, "package.json"), '{"dependencies":{"tsx":"2.0.0"}}');
    const mismatch = run(args, f.env);
    assert.equal(mismatch.status, 78, mismatch.stderr);
    assert.match(mismatch.stderr, /has version 1\.0\.0; the trust anchor requires 2\.0\.0/);
    assert.equal(existsSync(join(anchor, "node_modules")), false);
  });

  for (const [mode, value] of [
    ["collect", "1"],
    ["collect", undefined],
    ["retire-owned", "1"],
    ["admission", "1"],
  ]) {
    test(
      mode === "admission"
        ? "lifetime rejection survives selected-helper admission without becoming dependency drift"
        : `${mode} with deferral ${value ?? "unset"} preserves donor and lifetime ownership`,
      { skip: process.platform === "win32" },
      (t) => {
        const f = fixture(t, value);
        const anchor = join(f.root, `openclaw-pr-anchor-v3.${process.pid}.fixture`);
        mkdirSync(anchor, { mode: 0o700 });
        const fd = openSync(anchor, "r");
        const stdio = ["ignore", "pipe", "pipe", ...Array(6).fill("ignore"), fd];
        let leaseFd;
        try {
          if (mode === "collect") {
            const created = run([owner, "create-lifetime", anchor, String(process.pid)], f.env, {
              stdio,
            });
            succeeded(created);
            leaseFd = openSync(created.stdout, "r+");
            stdio[7] = leaseFd;
            f.env.OPENCLAW_PR_LIFETIME_FILE = created.stdout;
            succeeded(
              spawnSync(
                "python3",
                ["-I", "-B", resolve("scripts/pr-lib/cache-lifetime-process.py"), "shared", "7"],
                { stdio, env: f.env, encoding: "utf8" },
              ),
            );
            succeeded(
              run([owner, "register-lifetime", anchor, String(process.pid)], f.env, { stdio }),
            );
          }
          succeeded(run([self, "operation", mode, anchor], f.env, { stdio }));
        } finally {
          if (leaseFd !== undefined) {
            closeSync(leaseFd);
          }
          closeSync(fd);
        }
      },
    );
  }
}
