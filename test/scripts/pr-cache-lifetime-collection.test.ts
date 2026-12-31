import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANCHOR_PREFIX,
  type DependencyRetirementPlan,
  collectUnusedDependencyCaches,
  withDependencyCacheLock,
} from "../../scripts/pr-lib/cache-lifetime.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  anchoredStdio,
  createIndependentPrFixtureEnv,
  createSettledPrCacheEntry,
  prCacheEntries,
  readPrCacheState,
  readPrCacheRows,
  prDirectoryIdentity,
  runWithPrAnchor,
} from "./pr-wrapper.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const describePosix = process.platform === "win32" ? describe.skip : describe;
const source = pathToFileURL(resolve("scripts/pr-lib/cache-lifetime.mjs")).href;
const processHelper = resolve("scripts/pr-lib/cache-lifetime-process.py");

function fixture() {
  const home = realpathSync(tempDirs.make("pr-cache-collection-"));
  const cache = join(home, ".cache/openclaw/pr-dependencies/v3");
  withDependencyCacheLock(cache, () => {});
  const node = requireNodeTool("node");
  const creatorPid = spawnSync(node, ["-e", ""]).pid;
  const anchor = join(home, `${ANCHOR_PREFIX}${creatorPid}.fixture`);
  mkdirSync(anchor, { mode: 0o700 });
  const env = { ...createIndependentPrFixtureEnv(), HOME: home };
  return { home, cache, node, anchor, creatorPid, env };
}

function operatorRetirement(f: ReturnType<typeof fixture>, ...args: string[]) {
  return spawnSync(f.node, [resolve("scripts/pr-lib/dependency-cache-retire.mjs"), ...args], {
    env: f.env,
    encoding: "utf8",
  });
}

describePosix("explicit dependency cache retirement", () => {
  it("resolves the CLI budget once, validates overrides and caps the ordinary contention ceiling", () => {
    const f = fixture();
    const key = "a".repeat(64);
    createSettledPrCacheEntry(f.cache, key);
    const before = readFileSync(join(f.cache, "lifetime.sqlite"));
    const result = child(
      f,
      `
const cp = await import("node:child_process");
const { performance } = await import("node:perf_hooks");
Object.defineProperty(performance, "now", { value: () => 0 });
const budgets = [];
cp.default.spawnSync = (command, args, options) => {
  if (args.at(-2) !== "shared") throw new Error("unexpected worker");
  budgets.push(options.timeout);
  return { status: 0, stdout: "", stderr: "" };
};
syncBuiltinESMExports();
const cases = [undefined, 10_000, 58_000, 120_000, 0, -1, "invalid"];
for (const [index, value] of cases.entries()) {
  if (value === undefined) delete process.env.OPENCLAW_TIMEOUTS;
  else process.env.OPENCLAW_TIMEOUTS = JSON.stringify({ "pr.dependency-cache-retire": value });
  process.argv = [process.execPath, "retirement-fixture", "--dry-run", "--key", ${JSON.stringify(key)}];
  await import(${JSON.stringify(pathToFileURL(resolve("scripts/pr-lib/dependency-cache-retire.mjs")).href)} + "?budget=" + index);
  if (process.exitCode) throw new Error("CLI refused valid fixture");
}
if (JSON.stringify(budgets) !== JSON.stringify([55_000, 10_000, 58_000, 60_000, 55_000, 55_000, 55_000])) throw new Error("wrong resolved budget");
const { planDependencyCacheRetirement, retireDependencyCache } = await import(${JSON.stringify(source)});
for (const invalid of [undefined, 0, -1, NaN, Infinity, 1.5]) {
  for (const run of [() => planDependencyCacheRetirement("unread", invalid), () => retireDependencyCache("unread", "unread", invalid)]) {
    try { run(); throw new Error("accepted invalid budget"); }
    catch (error) { if (!error.message.includes("positive selected retirement timeout")) throw error; }
  }
}
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(f.cache, "lifetime.sqlite"))).toEqual(before);
  });

  it("shares a shrinking budget across setup and both selected workers", () => {
    const f = fixture();
    createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    const result = child(
      f,
      `
const cp = await import("node:child_process");
const { performance } = await import("node:perf_hooks");
let clock = 0;
Object.defineProperty(performance, "now", { value: () => clock });
const observed = [];
cp.default.spawnSync = (command, args, options) => {
  const input = options.input ? JSON.parse(options.input) : null;
  observed.push({ parent: options.timeout, work: input?.timeoutMs, signal: options.killSignal });
  clock += 100;
  const candidate = input?.candidates?.[0];
  if (!candidate) return { status: 0, stdout: "", stderr: "" };
  if (!candidate.checkOnly) fs.rmSync(candidate.path, { recursive: true });
  return { status: 0, stdout: JSON.stringify({ results: [{ id: candidate.id, state: candidate.checkOnly ? "verified" : "retired" }] }), stderr: "" };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 10_000);
if (observed.length !== 3 || observed[0].parent !== 10_000) throw new Error("missing phases");
for (const [index, item] of observed.entries()) {
  if (!(item.parent > 0) || item.signal !== "SIGKILL" || (index && item.parent >= observed[index - 1].parent)) throw new Error("reset parent deadline");
  if (index && !(item.work > 0 && item.work < item.parent)) throw new Error("missing teardown reserve");
}
if (!(observed[2].work < observed[1].work)) throw new Error("reset worker deadline");
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(sealed.staged)).toBe(false);
  });

  it.each(["setup", "preflight", "commit"])(
    "refuses expiry at %s without another worker",
    (phase) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      const result = child(
        f,
        `
const cp = await import("node:child_process");
const { performance } = await import("node:perf_hooks");
let clock = 0, workers = 0;
Object.defineProperty(performance, "now", { value: () => clock });
const phase = ${JSON.stringify(phase)};
const originalRename = fs.renameSync;
const mutableFs = await import("node:fs");
mutableFs.default.renameSync = (...args) => { originalRename(...args); if (phase === "commit") clock = 10_001; };
cp.default.spawnSync = (command, args, options) => {
  if (!(options.timeout > 0)) throw new Error("zero worker timeout");
  const input = options.input ? JSON.parse(options.input) : null;
  const candidate = input?.candidates?.[0];
  if (!candidate) { if (phase === "setup") clock = 10_001; return { status: 0, stdout: "", stderr: "" }; }
  workers++;
  if (phase === "preflight") clock = 10_001;
  return { status: 0, stdout: JSON.stringify({ results: [{ id: candidate.id, state: "verified" }] }), stderr: "" };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
try { retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 10_000); throw new Error("accepted expiry"); }
catch (error) {
  if (error.retirement?.reason !== "operation-timeout" || Boolean(error.retirement.committed) !== (phase === "commit")) throw error;
}
if (workers !== (phase === "setup" ? 0 : 1)) throw new Error("started work after expiry");
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(entry)).toBe(phase !== "commit");
      expect(existsSync(sealed.staged)).toBe(phase === "commit");
      expect(existsSync(sealed.path)).toBe(true);
    },
  );

  it.each([
    ["process-references", "Wait for the installation's consumers"],
    ["lease-held", "Wait for the existing owner or consumer"],
    ["EACCES", "Obtain the required filesystem access"],
    ["EPERM", "Obtain the required filesystem access"],
    ["installation-removal-denied", "Restore the required directory access"],
    ["/fixture/private-preimage changed", "obtain a qualified inspection"],
  ])("reports a safe action for committed %s refusal", (reason, action) => {
    const f = fixture();
    createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    const result = child(
      f,
      `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  const candidate = input?.candidates?.[0];
  if (!candidate?.settledInstallation) return original(command, args, options);
  return { status: 0, stdout: JSON.stringify({ results: [{ id: candidate.id, state: candidate.checkOnly ? "verified" : "blocked", reason: ${JSON.stringify(reason)}, census: { phase: "/fixture/private-phase", category: "/fixture/private-category" } }] }), stderr: "" };
};
syncBuiltinESMExports();
process.argv = [process.execPath, "retirement-fixture", ${JSON.stringify(sealed.path)}, "--plan-sha256", ${JSON.stringify(sealed.sha)}, "--confirmed-no-running-tools"];
await import(${JSON.stringify(pathToFileURL(resolve("scripts/pr-lib/dependency-cache-retire.mjs")).href)});
`,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(action);
    expect(result.stderr).toContain("ledger commit completed");
    expect(result.stderr).toContain("same sealed plan");
    expect(result.stderr).not.toContain("/fixture/private");
    expect(result.stderr.trimEnd()).toMatch(/\[pr\] FAILED \(exit 1\)$/u);
    expect(existsSync(sealed.staged)).toBe(true);
    expect(existsSync(sealed.path)).toBe(true);
  });

  it.each(["expired-reap", "timeout", "signal"])(
    "retains owner-lock evidence after committed %s uncertainty",
    (failure) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      const result = child(
        f,
        `
const cp = await import("node:child_process");
const { performance } = await import("node:perf_hooks");
const original = cp.default.spawnSync;
let clock = 0;
Object.defineProperty(performance, "now", { value: () => clock });
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  const candidate = input?.candidates?.[0];
  if (!candidate?.settledInstallation) return original(command, args, options);
  if (candidate.checkOnly) return { status: 0, stdout: JSON.stringify({ results: [{ state: "verified" }] }), stderr: "" };
  if (${JSON.stringify(failure)} === "timeout") return { status: null, signal: "SIGKILL", error: Object.assign(new Error("fixture timeout"), { code: "ETIMEDOUT" }) };
  if (${JSON.stringify(failure)} === "signal") return { status: null, signal: "SIGKILL" };
  clock = 10_001;
  return { status: 0, stdout: JSON.stringify({ incompleteChild: true, results: [{
    state: "blocked", reason: "operation-timeout",
    census: { phase: "files", category: "capture-reap-timeout" },
  }] }), stderr: "" };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
try { retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 10_000); throw new Error("unexpected retirement"); }
catch (error) {
  if (!error.retirement?.workerUncertain || !error.retirement.committed) throw error;
}
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(entry)).toBe(false);
      expect(existsSync(sealed.staged)).toBe(true);
      expect(existsSync(sealed.path)).toBe(true);
      expect(readdirSync(join(f.cache, ".metadata-lock"))).toEqual(
        expect.arrayContaining(["lifetime"]),
      );
      // The fixture child has exited. Only the normal owner may reconcile its lock.
      sweep(f.cache);
      expect(existsSync(sealed.staged)).toBe(true);
      expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(false);
    },
  );

  it.each(["ledger", "release", "partial-release", "close", "uncertain-ledger"])(
    "preserves committed state and cleanup precedence for %s failure",
    (fault) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      const result = child(
        f,
        `
const cp = await import("node:child_process");
const { performance } = await import("node:perf_hooks");
const fault = ${JSON.stringify(fault)};
const originalSpawn = cp.default.spawnSync;
const open = fs.default.openSync, close = fs.default.closeSync;
const remove = fs.default.rmSync, rmdir = fs.default.rmdirSync;
const dbClose = DatabaseSync.prototype.close;
let clock = 0, armed = false, mutexFd;
Object.defineProperty(performance, "now", { value: () => clock });
fs.default.openSync = (path, ...args) => {
  const fd = open(path, ...args);
  if (path === cache + "/.metadata-lock/lifetime") mutexFd = fd;
  return fd;
};
cp.default.spawnSync = (command, args, options) => {
  const candidate = options?.input ? JSON.parse(options.input).candidates?.[0] : null;
  if (!candidate?.settledInstallation) return originalSpawn(command, args, options);
  if (candidate.checkOnly) return { status: 0, stdout: JSON.stringify({ results: [{ state: "verified" }] }) };
  armed = true;
  if (fault === "uncertain-ledger") {
    clock = 10_001;
    return { status: 0, stdout: JSON.stringify({ incompleteChild: true, results: [{
      state: "blocked", reason: "operation-timeout", census: { phase: "files", category: "capture-reap-timeout" },
    }] }) };
  }
  remove(candidate.path, { recursive: true });
  return { status: 0, stdout: JSON.stringify({ results: [{ state: "retired" }] }) };
};
DatabaseSync.prototype.close = function() {
  const result = dbClose.call(this);
  if (armed && (fault === "ledger" || fault === "uncertain-ledger")) {
    clock = 10_001;
    throw new Error("fixture ledger close failure");
  }
  return result;
};
fs.default.rmSync = (path, ...args) => {
  if (armed && fault === "release" && path === cache + "/.metadata-lock/lifetime") {
    throw new Error("fixture release failure");
  }
  return remove(path, ...args);
};
fs.default.rmdirSync = (path, ...args) => {
  if (armed && fault === "partial-release" && path.startsWith(cache + "/.metadata-lock/owner-")) {
    throw new Error("fixture partial release");
  }
  return rmdir(path, ...args);
};
fs.default.closeSync = (fd) => {
  const result = close(fd);
  if (armed && fault === "close" && fd === mutexFd) throw new Error("fixture close failure");
  return result;
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
let observed;
try { retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 10_000); }
catch (error) { observed = error.retirement; }
const reason = fault === "close" ? "owner-close-failed" :
  fault.includes("release") ? "owner-release-failed" : "ledger-close-failed";
const ownerRelease = fault === "release" ? "unknown" : fault === "partial-release" ? "partial" :
  fault === "uncertain-ledger" ? "not-attempted" : "complete";
if (observed?.reason !== reason || observed.committed !== true ||
    observed.stage !== (fault === "uncertain-ledger" ? "unknown" : "removed") ||
    observed.workerUncertain !== (fault === "uncertain-ledger") ||
    observed.ownerRelease !== ownerRelease || observed.mutexClosed !== (fault !== "close")) {
  throw new Error("cleanup lost authoritative commit or custody state");
}
console.log(JSON.stringify(observed));
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(entry)).toBe(false);
      expect(existsSync(sealed.staged)).toBe(fault === "uncertain-ledger");
      expect(existsSync(sealed.path)).toBe(true);
      const state = JSON.parse(result.stdout);
      if (fault === "uncertain-ledger") {
        expect(state.census).toEqual({ phase: "files", category: "capture-reap-timeout" });
      }
      if (fault === "release" || fault === "partial-release" || fault === "uncertain-ledger") {
        expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(true);
      } else {
        expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(false);
      }
    },
  );

  it("reports verified removal without inventing a retained stage after cleanup failure", () => {
    const f = fixture();
    createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    const result = child(
      f,
      `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
const close = DatabaseSync.prototype.close;
let removed = false;
cp.default.spawnSync = (command, args, options) => {
  const candidate = options?.input ? JSON.parse(options.input).candidates?.[0] : null;
  if (!candidate?.settledInstallation) return original(command, args, options);
  if (!candidate.checkOnly) {
    fs.rmSync(candidate.path, { recursive: true });
    removed = true;
  }
  return { status: 0, stdout: JSON.stringify({ results: [{ state: candidate.checkOnly ? "verified" : "retired" }] }) };
};
DatabaseSync.prototype.close = function() {
  close.call(this);
  if (removed) throw new Error("/fixture/private-cleanup");
};
syncBuiltinESMExports();
process.argv = [process.execPath, "retirement-fixture", ${JSON.stringify(sealed.path)}, "--plan-sha256", ${JSON.stringify(sealed.sha)}, "--confirmed-no-running-tools"];
await import(${JSON.stringify(pathToFileURL(resolve("scripts/pr-lib/dependency-cache-retire.mjs")).href)});
`,
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("ledger-close-failed");
    expect(result.stderr).toContain("ledger commit completed");
    expect(result.stderr).toContain("Stage removal was verified");
    expect(result.stderr).toContain("Own lock release completed");
    expect(result.stderr).toContain("Own lock descriptor closure completed");
    expect(result.stderr).not.toContain("Retain the stage");
    expect(result.stderr).not.toContain("/fixture/private");
    expect(result.stderr.trimEnd()).toMatch(/\[pr\] FAILED \(exit 1\)$/u);
    expect(existsSync(sealed.staged)).toBe(false);
  });

  it.each(["before", "after"])("reports commit certainty when %s-COMMIT throws", (point) => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    const result = child(
      f,
      `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
cp.default.spawnSync = (command, args, options) => {
  const candidate = options?.input ? JSON.parse(options.input).candidates?.[0] : null;
  if (!candidate?.settledInstallation) return original(command, args, options);
  if (!candidate.checkOnly) throw new Error("unexpected removal");
  return { status: 0, stdout: JSON.stringify({ results: [{ state: "verified" }] }) };
};
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT" && ${JSON.stringify(point)} === "before") throw new Error("fixture before commit");
  const result = exec.call(this, sql);
  if (sql === "COMMIT") throw new Error("fixture lost commit reply");
  return result;
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
try { retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 55_000); throw new Error("unexpected success"); }
catch (error) {
  if (error.retirement?.committed !== ${point === "before" ? "false" : JSON.stringify("unknown")} ||
      error.retirement.stage !== "staged" || error.retirement.ownerRelease !== "complete") throw error;
}
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(entry)).toBe(false);
    expect(existsSync(sealed.staged)).toBe(true);
    const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"), { readOnly: true });
    try {
      expect(
        Boolean(db.prepare("SELECT 1 FROM installations WHERE key = ?").get("a".repeat(64))),
      ).toBe(point === "before");
    } finally {
      db.close();
    }
  });

  it("plans and applies a base-only v3 ledger without adding lifetime tables", () => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const database = join(f.cache, "lifetime.sqlite");
    const db = new DatabaseSync(database);
    db.exec(
      "DROP TABLE pending_lifetimes; DROP TABLE operation_lifetimes; DROP TABLE dependency_transitions",
    );
    db.close();
    const before = readFileSync(database);
    const sealed = sealedRetirement(f);
    expect(readFileSync(database)).toEqual(before);
    const result = child(
      f,
      `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
let inspections = 0;
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  const candidate = input?.candidates?.[0];
  if (!candidate?.settledInstallation) return original(command, args, options);
  inspections++;
  if (!candidate.checkOnly) fs.rmSync(candidate.path, { recursive: true });
  return { status: 0, stdout: JSON.stringify({ results: [{ id: candidate.id, state: candidate.checkOnly ? "verified" : "retired" }] }), stderr: "" };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 55_000);
if (inspections !== 2) throw new Error("missing selected inspection");
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(entry)).toBe(false);
    const after = new DatabaseSync(database, { readOnly: true });
    try {
      expect(
        after
          .prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
          .all()
          .map(({ name }) => name),
      ).toEqual(["holds", "installations", "owner"]);
      expect(after.prepare("SELECT * FROM installations").all()).toEqual([]);
    } finally {
      after.close();
    }
  });

  it.each(["held-base", "pending", "operation", "transitions", "unknown", "obsolete", "journal"])(
    "refuses selected retirement for a %s ledger without changing it",
    (kind) => {
      const f = fixture();
      const key = "a".repeat(64);
      const entry = createSettledPrCacheEntry(f.cache, key);
      const sealed = sealedRetirement(f);
      const database = join(f.cache, "lifetime.sqlite");
      const db = new DatabaseSync(database);
      try {
        if (kind !== "journal") {
          const tables = db
            .prepare(
              "SELECT name, sql FROM sqlite_schema WHERE name IN ('pending_lifetimes', 'operation_lifetimes', 'dependency_transitions')",
            )
            .all();
          db.exec(
            "DROP TABLE pending_lifetimes; DROP TABLE operation_lifetimes; DROP TABLE dependency_transitions",
          );
          const partial = tables.find(
            ({ name }) =>
              name === (kind === "transitions" ? "dependency_transitions" : `${kind}_lifetimes`),
          );
          if (partial) {
            db.exec(String(partial.sql));
          }
          if (kind === "unknown") {
            db.exec("CREATE TABLE unknown (value TEXT) STRICT");
          }
          if (kind === "obsolete") {
            db.exec(
              "DROP TABLE holds; CREATE TABLE holds (entry_key TEXT NOT NULL REFERENCES installations(key), anchor_path TEXT NOT NULL, anchor_dev TEXT NOT NULL, anchor_ino TEXT NOT NULL, anchor_uid TEXT NOT NULL, anchor_mode TEXT NOT NULL, PRIMARY KEY (entry_key, anchor_path, anchor_ino)) STRICT",
            );
          }
          if (kind === "held-base") {
            const value = lstatSync(f.anchor, { bigint: true });
            db.prepare("INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)").run(
              key,
              f.anchor,
              ...[value.dev, value.ino, value.uid, value.mode].map(String),
            );
          }
        }
      } finally {
        db.close();
      }
      const journal = join(f.cache, "lifetime.sqlite-journal");
      if (kind === "journal") {
        writeFileSync(journal, "unfinished fixture", { mode: 0o600 });
      }
      const before = readFileSync(database);
      const reason =
        kind === "journal"
          ? "requires a journal-free ledger"
          : kind === "held-base"
            ? "held, unsettled or in transition"
            : kind === "obsolete"
              ? "hold ledger layout differs"
              : "retirement ledger schema or integrity differs";
      const result = child(
        f,
        `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  if (input?.candidates?.[0]?.settledInstallation) throw new Error("unexpected census");
  return original(command, args, options);
};
syncBuiltinESMExports();
const { planDependencyCacheRetirement, retireDependencyCache } = await import(${JSON.stringify(source)});
for (const operation of [() => planDependencyCacheRetirement(${JSON.stringify(key)}, 55_000), () => retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 55_000)]) {
  let refused = false;
  try { operation(); } catch (error) { if (!error.message.includes(${JSON.stringify(reason)})) throw error; refused = true; }
  if (!refused) throw new Error("unexpected retirement admission");
}
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(database)).toEqual(before);
      expect(existsSync(entry)).toBe(true);
      expect(existsSync(sealed.path)).toBe(true);
      if (kind === "journal") {
        expect(readFileSync(journal, "utf8")).toBe("unfinished fixture");
      }
    },
  );

  it("retires exactly one settled spare and refuses to replay its plan", () => {
    const f = fixture();
    const selected = "a".repeat(64);
    const other = "b".repeat(64);
    const entry = createSettledPrCacheEntry(f.cache, selected);
    createSettledPrCacheEntry(f.cache, other);
    const plan = operatorRetirement(f, "--dry-run", "--key", selected);
    expect(plan.status, plan.stderr).toBe(0);
    expect(JSON.parse(plan.stdout)).toMatchObject({
      key: selected,
      kind: "dependency-cache-retirement",
    });
    expect(prCacheEntries(f.cache).toSorted()).toEqual([selected, other]);
    const path = join(f.home, "retirement.json");
    writeFileSync(path, plan.stdout);
    const sha = createHash("sha256").update(plan.stdout).digest("hex");
    const args = [path, "--plan-sha256", sha, "--confirmed-no-running-tools"];
    const result = operatorRetirement(f, ...args);
    if (result.status !== 0 && result.stderr.includes("process-census-unavailable")) {
      expect(result.status).not.toBe(0);
      expect(prCacheEntries(f.cache).toSorted()).toEqual([selected, other]);
      return;
    }
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ state: "retired", key: selected, planSha256: sha });
    expect(existsSync(entry)).toBe(false);
    expect(prCacheEntries(f.cache)).toEqual([other]);
    expect(transitions(f.cache)).toEqual([]);

    createSettledPrCacheEntry(f.cache, selected);
    const replay = operatorRetirement(f, ...args);
    expect(replay.status).not.toBe(0);
    expect(replay.stderr).toContain("preimage-changed");
    expect(prCacheEntries(f.cache).toSorted()).toEqual([selected, other]);
  });

  it("refuses a sealed plan if a hold is acquired afterward", () => {
    const f = fixture();
    const key = "a".repeat(64);
    const entry = createSettledPrCacheEntry(f.cache, key);
    const plan = operatorRetirement(f, "--dry-run", "--key", key);
    expect(plan.status, plan.stderr).toBe(0);
    const path = join(f.home, "retirement.json");
    writeFileSync(path, plan.stdout);
    const hold = child(
      f,
      "withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor));",
    );
    expect(hold.status, hold.stderr).toBe(0);
    const sha = createHash("sha256").update(plan.stdout).digest("hex");
    const result = operatorRetirement(
      f,
      path,
      "--plan-sha256",
      sha,
      "--confirmed-no-running-tools",
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("held, unsettled or in transition");
    expect(existsSync(entry)).toBe(true);
    expect(transitions(f.cache)).toEqual([]);
  });

  it("keeps an interrupted operator stage outside ordinary collection", () => {
    const f = fixture();
    const key = "a".repeat(64);
    const entry = createSettledPrCacheEntry(f.cache, key);
    const plan = operatorRetirement(f, "--dry-run", "--key", key);
    expect(plan.status, plan.stderr).toBe(0);
    const path = join(f.home, "retirement.json");
    writeFileSync(path, plan.stdout);
    const sha = createHash("sha256").update(plan.stdout).digest("hex");
    const canonical = createHash("sha256")
      .update(JSON.stringify(retirementLocator(JSON.parse(plan.stdout))))
      .digest("base64url");
    const staged = join(f.cache, `operator-retired-${canonical}`);
    expect(Buffer.from(canonical, "base64url")).toEqual(
      createHash("sha256")
        .update(JSON.stringify(retirementLocator(JSON.parse(plan.stdout))))
        .digest(),
    );
    expect(Buffer.byteLength(basename(staged))).toBe(60);
    const descendant = "/" + "x".repeat(1018 - Buffer.byteLength(entry) - 1);
    expect(Buffer.byteLength(entry + descendant)).toBe(1018);
    expect(Buffer.byteLength(staged + descendant)).toBe(1014);
    renameSync(entry, staged);
    const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
    try {
      db.prepare("DELETE FROM installations WHERE key = ?").run(key);
    } finally {
      db.close();
    }
    sweep(f.cache);
    expect(existsSync(staged)).toBe(true);
    expect(transitions(f.cache)).toEqual([]);

    if (completeProcessCensus(f)) {
      const resumed = operatorRetirement(
        f,
        path,
        "--plan-sha256",
        sha,
        "--confirmed-no-running-tools",
      );
      if (resumed.status !== 0 && resumed.stderr.includes("process-census-unavailable")) {
        expect(existsSync(staged)).toBe(true);
      } else {
        expect(resumed.status, resumed.stderr).toBe(0);
        expect(existsSync(staged)).toBe(false);
      }
    }
  });
});

function retirementLocator(plan: DependencyRetirementPlan) {
  const canonical = structuredClone(plan);
  delete canonical.stage;
  for (const identity of [
    canonical.cacheIdentity,
    canonical.ledgerIdentity,
    canonical.installation,
  ]) {
    identity.dev = "0";
  }
  return canonical;
}

function sealedRetirement(f: ReturnType<typeof fixture>, key = "a".repeat(64)) {
  const result = operatorRetirement(f, "--dry-run", "--key", key);
  expect(result.status, result.stderr).toBe(0);
  const plan = JSON.parse(result.stdout);
  const canonical = createHash("sha256")
    .update(JSON.stringify(retirementLocator(plan)))
    .digest("base64url");
  const bytes = JSON.stringify(Object.fromEntries(Object.entries(plan).toReversed()), null, 2);
  const path = join(f.home, "retirement.json");
  writeFileSync(path, bytes);
  const sha = createHash("sha256").update(bytes).digest("hex");
  return {
    plan,
    path,
    sha,
    staged: join(f.cache, `operator-retired-${canonical}`),
    args: [path, "--plan-sha256", sha, "--confirmed-no-running-tools"],
  };
}

function operatorRecovery(
  f: ReturnType<typeof fixture>,
  stages: Array<{ sealed: ReturnType<typeof sealedRetirement>; side: "precommit" | "committed" }>,
  baseOnly = false,
) {
  const database = join(f.cache, "lifetime.sqlite");
  const db = new DatabaseSync(database);
  const oldDevice = String(lstatSync(f.cache, { bigint: true }).dev + 1n);
  let before: ReturnType<typeof readPrCacheRows>;
  try {
    for (const table of ["pending_lifetimes", "operation_lifetimes", "dependency_transitions"]) {
      expect(db.prepare(`SELECT * FROM ${table}`).all()).toEqual([]);
      if (baseOnly) db.exec(`DROP TABLE ${table}`);
    }
    db.prepare("UPDATE owner SET cache_dev = ?, db_dev = ?").run(oldDevice, oldDevice);
    db.prepare("UPDATE installations SET dev = ?").run(oldDevice);
    before = readPrCacheRows(db);
  } finally {
    db.close();
  }
  const operatorStages = stages
    .map(({ sealed, side }) => {
      const plan = structuredClone(sealed.plan);
      for (const identity of [plan.cacheIdentity, plan.ledgerIdentity, plan.installation]) {
        identity.dev = oldDevice;
      }
      const keyed = join(f.cache, plan.key);
      return {
        plan,
        path: sealed.staged,
        identity: prDirectoryIdentity(sealed.staged),
        side,
        counterpart: existsSync(keyed) ? prDirectoryIdentity(keyed) : null,
      };
    })
    .toSorted((left, right) => left.path.localeCompare(right.path));
  const packet = {
    version: 1,
    cache: f.cache,
    reason: "Fixture device adoption with exact operator-stage custody",
    before,
    operatorStages,
    physical: {
      cache: prDirectoryIdentity(f.cache),
      database: prDirectoryIdentity(database),
      installations: before.installations.map((row) => {
        const key = String(row.key);
        const path = join(f.cache, key);
        if (existsSync(path)) return { key, ...prDirectoryIdentity(path) };
        const stage = operatorStages.find(
          (item) => item.plan.key === key && item.side === "precommit",
        );
        if (!stage) throw new Error("Fixture is missing its registered generation");
        return { key, ...stage.identity };
      }),
    },
  };
  const path = join(f.home, "device-recovery.json");
  const bytes = JSON.stringify(packet);
  writeFileSync(path, bytes, { mode: 0o600 });
  const sha = createHash("sha256").update(bytes).digest("hex");
  const recover = (beforeCall = "") =>
    child(
      f,
      `
const { recoverDependencyCache } = await import(${JSON.stringify(source)});
${beforeCall}
console.log(JSON.stringify(recoverDependencyCache(${JSON.stringify(path)}, ${JSON.stringify(sha)})));
`,
    );
  return { packet, path, sha, database, recover };
}

describePosix("operator stages across device adoption", () => {
  it("preserves multiple committed generations and the newer same-key holder", () => {
    const f = fixture();
    const key = "a".repeat(64);
    const stages: Parameters<typeof operatorRecovery>[1] = [];
    for (let index = 0; index < 2; index++) {
      const entry = createSettledPrCacheEntry(f.cache, key);
      const sealed = sealedRetirement(f);
      renameSync(entry, sealed.staged);
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
      db.prepare("DELETE FROM installations WHERE key = ?").run(key);
      db.close();
      stages.push({ sealed, side: "committed" as const });
    }
    const replacement = createSettledPrCacheEntry(f.cache, key);
    const held = child(
      f,
      "withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor));",
    );
    expect(held.status, held.stderr).toBe(0);
    const recovery = operatorRecovery(f, stages);
    const reply = recovery.recover();
    expect(reply.status, reply.stderr).toBe(0);
    const plans = JSON.parse(reply.stdout).retirementPlans;
    expect(plans).toHaveLength(2);
    expect(readPrCacheState(replacement).anchors).toEqual([f.anchor]);
    for (const [index, plan] of plans.entries()) {
      const path = join(f.home, `rebound-${index}.json`);
      const bytes = JSON.stringify(plan);
      writeFileSync(path, bytes);
      const refused = operatorRetirement(
        f,
        path,
        "--plan-sha256",
        createHash("sha256").update(bytes).digest("hex"),
        "--confirmed-no-running-tools",
      );
      expect(refused.status).not.toBe(0);
      expect(existsSync(plan.stage)).toBe(true);
    }
    sweep(f.cache);
    expect(stages.every(({ sealed }) => existsSync(sealed.staged))).toBe(true);
    expect(existsSync(replacement)).toBe(true);
    expect(readPrCacheState(replacement).anchors).toEqual([f.anchor]);
  });

  it.each([
    ["base", "old-first"],
    ["base", "new-first"],
    ["full", "old-first"],
    ["full", "new-first"],
  ] as const)(
    "adopts %s displaced generations in %s order across a lost reply",
    (schema, order) => {
      const f = fixture();
      const key = "a".repeat(64);
      const first = createSettledPrCacheEntry(f.cache, key);
      const provisional = sealedRetirement(f);
      const spareKey = "b".repeat(64);
      const spare = createSettledPrCacheEntry(f.cache, spareKey);
      const replacementIdentity = prDirectoryIdentity(spare);
      // Vary both real generations as a pair. Holding one hash fixed can make
      // the requested ordering arbitrarily unlikely near an ordering extreme.
      let olderUse = 0,
        newerUse = 0;
      for (let attempt = 0; attempt < 256; attempt++) {
        const oldTrial = { ...provisional.plan, lastUsed: provisional.plan.lastUsed + attempt * 2 };
        const newTrial = {
          ...oldTrial,
          installation: replacementIdentity,
          lastUsed: oldTrial.lastUsed + 1,
        };
        const names = [oldTrial, newTrial].map(
          (plan) =>
            "operator-retired-" +
            createHash("sha256")
              .update(JSON.stringify(retirementLocator(plan)))
              .digest("base64url"),
        );
        const [oldName, newName] = names;
        if (!oldName || !newName) throw new Error("Fixture lost its paired stage names");
        if (oldName.localeCompare(newName) < 0 === (order === "old-first")) {
          olderUse = oldTrial.lastUsed;
          newerUse = newTrial.lastUsed;
          break;
        }
      }
      expect(newerUse).toBeGreaterThan(olderUse);
      const database = join(f.cache, "lifetime.sqlite");
      let db = new DatabaseSync(database);
      db.prepare("UPDATE owner SET sequence = ?").run(newerUse);
      db.prepare("UPDATE installations SET last_used = ? WHERE key = ?").run(olderUse, key);
      db.prepare("UPDATE installations SET last_used = ? WHERE key = ?").run(newerUse, spareKey);
      db.close();
      const older = sealedRetirement(f);
      renameSync(first, older.staged);
      db = new DatabaseSync(database);
      db.prepare("DELETE FROM installations WHERE key = ?").run(key);
      db.prepare("UPDATE installations SET key = ? WHERE key = ?").run(key, spareKey);
      db.close();
      const replacement = first;
      renameSync(spare, replacement);
      const newer = sealedRetirement(f);
      renameSync(replacement, newer.staged);
      const recovery = operatorRecovery(
        f,
        [
          { sealed: older, side: "committed" },
          { sealed: newer, side: "precommit" },
        ],
        schema === "base",
      );
      expect(recovery.packet.operatorStages.map(({ side }) => side)).toEqual(
        order === "old-first" ? ["committed", "precommit"] : ["precommit", "committed"],
      );
      const lost = recovery.recover(`
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const result = exec.call(this, sql);
  if (sql === "COMMIT") process.kill(process.pid, "SIGKILL");
  return result;
};
`);
      expect(lost.signal).toBe("SIGKILL");
      const replay = recovery.recover();
      expect(replay.status, replay.stderr).toBe(0);
      const rebound = JSON.parse(replay.stdout);
      expect(rebound.state).toBe("already-recovered");
      expect(existsSync(replacement)).toBe(false);
      expect(prDirectoryIdentity(older.staged)).toEqual(older.plan.installation);
      expect(prDirectoryIdentity(newer.staged)).toEqual(replacementIdentity);
      const oldPlan = rebound.retirementPlans.find(
        (plan: DependencyRetirementPlan) => plan.stage === older.staged,
      );
      expect(oldPlan).toBeDefined();
      if (!oldPlan) throw new Error("Fixture lost the older rebound plan");
      const planPath = join(f.home, "old-generation.json");
      const bytes = JSON.stringify(oldPlan);
      writeFileSync(planPath, bytes);
      const args = [
        planPath,
        "--plan-sha256",
        createHash("sha256").update(bytes).digest("hex"),
        "--confirmed-no-running-tools",
      ];
      expect(operatorRetirement(f, ...args).status).not.toBe(0);
      const restored = child(
        f,
        `
if (!withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor))) {
  throw new Error("newer displaced generation was not restored");
}
`,
      );
      expect(restored.status, restored.stderr).toBe(0);
      expect(prDirectoryIdentity(replacement)).toEqual(replacementIdentity);
      expect(existsSync(newer.staged)).toBe(false);
      expect(readPrCacheState(replacement).anchors).toEqual([f.anchor]);
      expect(operatorRetirement(f, ...args).status).not.toBe(0);
      expect(prDirectoryIdentity(older.staged)).toEqual(older.plan.installation);
    },
  );

  it.each([
    "retire-missing",
    "retire-present",
    "retire-keyed",
    "present-new-device",
    "keyed-duplicate",
    "keyed-path",
    "keyed-drift",
    "install",
    "unknown",
    "same-inode",
  ])("seals a nonempty additive %s transition separately from operator custody", (fault) => {
    const f = fixture();
    const key = "a".repeat(64);
    const first = createSettledPrCacheEntry(f.cache, key);
    const sealed = sealedRetirement(f);
    renameSync(first, sealed.staged);
    const database = join(f.cache, "lifetime.sqlite");
    let db = new DatabaseSync(database);
    db.prepare("DELETE FROM installations WHERE key = ?").run(key);
    db.close();
    let drainedIdentity: ReturnType<typeof prDirectoryIdentity> | undefined;
    const drainedStorage = join(f.home, "drained-generation");
    if (fault === "retire-keyed") {
      const drained = createSettledPrCacheEntry(f.cache, key);
      drainedIdentity = prDirectoryIdentity(drained);
      renameSync(drained, drainedStorage);
      db = new DatabaseSync(database);
      db.prepare("DELETE FROM installations WHERE key = ?").run(key);
      db.close();
    }
    const newer = createSettledPrCacheEntry(f.cache, key);
    const newerIdentity = prDirectoryIdentity(newer);
    if (drainedIdentity) {
      expect(newerIdentity.ino).not.toBe(drainedIdentity.ino);
      rmSync(drainedStorage, { recursive: true });
    }
    const transition = join(
      f.cache,
      fault === "install" ? "install-1-fixture" : "retired-00000000-0000-0000-0000-000000000001",
    );
    const drainedTransition = transition + "-0";
    const keyed = fault === "retire-keyed" || fault.startsWith("keyed-");
    if (!keyed) {
      renameSync(newer, transition);
      if (fault !== "retire-present" && fault !== "present-new-device")
        rmSync(transition, { recursive: true });
    } else if (fault === "keyed-path") {
      mkdirSync(transition, { mode: 0o700 });
    }
    db = new DatabaseSync(database);
    db.prepare("DELETE FROM installations WHERE key = ?").run(key);
    db.close();
    const recovery = operatorRecovery(f, [{ sealed, side: "committed" }]);
    const owner = recovery.packet.before.owner[0];
    if (!owner) throw new Error("Fixture lost its owner");
    const oldDevice = String(owner.cache_dev);
    const recorded = fault === "same-inode" ? sealed.plan.installation : newerIdentity;
    const recordedDevice =
      fault === "present-new-device"
        ? String(lstatSync(transition, { bigint: true }).dev)
        : oldDevice;
    db = new DatabaseSync(database);
    db.prepare(
      "INSERT INTO dependency_transitions VALUES (?, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?)",
    ).run(
      transition,
      key,
      fault === "install" ? "install" : fault === "unknown" ? "unknown" : "retire",
      recordedDevice,
      recorded.ino,
      recorded.uid,
      recorded.mode,
    );
    if (drainedIdentity) {
      const { ino, uid, mode } = drainedIdentity;
      if (typeof ino !== "string" || typeof uid !== "string" || typeof mode !== "string") {
        throw new Error("Fixture lost its drained identity");
      }
      db.prepare(
        "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
      ).run(drainedTransition, key, oldDevice, ino, uid, mode);
    }
    if (fault === "keyed-duplicate") {
      db.prepare(
        "INSERT INTO dependency_transitions SELECT path || '-2', entry_key, kind, anchor_path, anchor_dev, anchor_ino, dev, ino, uid, mode FROM dependency_transitions WHERE path = ?",
      ).run(transition);
    }
    const transitions = db.prepare("SELECT * FROM dependency_transitions ORDER BY path").all();
    db.close();
    const packet = {
      ...recovery.packet,
      before: {
        ...recovery.packet.before,
        pending_lifetimes: [],
        operation_lifetimes: [],
        dependency_transitions: transitions,
      },
      physical: {
        ...recovery.packet.physical,
        resources: [
          { path: join(f.cache, key), identity: keyed ? prDirectoryIdentity(newer) : null },
          {
            path: transition,
            identity: existsSync(transition) ? prDirectoryIdentity(transition) : null,
          },
          ...(fault === "keyed-duplicate" ? [{ path: transition + "-2", identity: null }] : []),
          ...(drainedIdentity ? [{ path: drainedTransition, identity: null }] : []),
        ].toSorted((left, right) => left.path.localeCompare(right.path)),
      },
    };
    const bytes = JSON.stringify(packet);
    writeFileSync(recovery.path, bytes);
    let sha = createHash("sha256").update(bytes).digest("hex");
    const run = (lost = false) =>
      child(
        f,
        `
const { recoverDependencyCache } = await import(${JSON.stringify(source)});
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const result = exec.call(this, sql);
  if (sql === "COMMIT" && ${lost}) process.kill(process.pid, "SIGKILL");
  if (sql === "BEGIN IMMEDIATE" && ${JSON.stringify(fault)} === "keyed-drift") {
    fs.mkdirSync(${JSON.stringify(transition)}, { mode: 0o700 });
  }
  return result;
};
console.log(JSON.stringify(recoverDependencyCache(${JSON.stringify(recovery.path)}, ${JSON.stringify(sha)})));
`,
      );
    const before = readFileSync(database);
    if (!fault.startsWith("retire-")) {
      expect(run().status).not.toBe(0);
      expect(readFileSync(database)).toEqual(before);
      expect(prDirectoryIdentity(sealed.staged)).toEqual(sealed.plan.installation);
      if (fault === "present-new-device") {
        expect(prDirectoryIdentity(transition)).toEqual(newerIdentity);
        expect(existsSync(newer)).toBe(false);
        expect(readFileSync(recovery.path, "utf8")).toBe(bytes);
      }
      if (keyed) expect(prDirectoryIdentity(newer)).toEqual(newerIdentity);
      if (fault === "keyed-drift") expect(existsSync(transition)).toBe(true);
      return;
    }
    expect(run(true).signal).toBe("SIGKILL");
    const replay = run();
    expect(replay.status, replay.stderr).toBe(0);
    let response = JSON.parse(replay.stdout);
    expect(response.state).toBe("already-recovered");
    expect(existsSync(transition)).toBe(fault === "retire-present");
    expect(existsSync(newer)).toBe(keyed);
    if (keyed) expect(prDirectoryIdentity(newer)).toEqual(newerIdentity);
    if (drainedIdentity) {
      db = new DatabaseSync(database);
      const drainedRow = db
        .prepare("SELECT * FROM dependency_transitions WHERE path = ?")
        .get(drainedTransition);
      expect(drainedRow).toMatchObject({ ...drainedIdentity, dev: oldDevice });
      expect(
        db.prepare("SELECT * FROM dependency_transitions WHERE path = ?").get(transition),
      ).toMatchObject(newerIdentity);
      // Simulate another mount-number change before native replay. The older
      // drained row must retain its now-third device value without borrowing B.
      const secondOldDevice = String(lstatSync(f.cache, { bigint: true }).dev + 2n);
      db.prepare("UPDATE owner SET cache_dev = ?, db_dev = ?").run(
        secondOldDevice,
        secondOldDevice,
      );
      db.prepare("UPDATE dependency_transitions SET dev = ? WHERE path = ?").run(
        secondOldDevice,
        transition,
      );
      const secondBefore = {
        ...packet.before,
        owner: db.prepare("SELECT * FROM owner ORDER BY id").all(),
        dependency_transitions: db
          .prepare("SELECT * FROM dependency_transitions ORDER BY path")
          .all(),
      };
      db.close();
      expect(response.retirementPlans).toHaveLength(1);
      const reviewed = structuredClone(response.retirementPlans[0]);
      for (const field of ["cacheIdentity", "ledgerIdentity", "installation"]) {
        reviewed[field].dev = secondOldDevice;
      }
      const secondPacket = {
        ...packet,
        before: secondBefore,
        operatorStages: packet.operatorStages.map((stage) => ({ ...stage, plan: reviewed })),
      };
      const secondBytes = JSON.stringify(secondPacket);
      writeFileSync(recovery.path, secondBytes);
      sha = createHash("sha256").update(secondBytes).digest("hex");
      mkdirSync(drainedTransition, { mode: 0o700 });
      const beforeRefusal = readFileSync(database);
      expect(run().status).not.toBe(0);
      expect(readFileSync(database)).toEqual(beforeRefusal);
      expect(prDirectoryIdentity(newer)).toEqual(newerIdentity);
      expect(prDirectoryIdentity(sealed.staged)).toEqual(sealed.plan.installation);
      expect(readdirSync(drainedTransition)).toEqual([]);
      rmSync(drainedTransition, { recursive: true });
      expect(run(true).signal).toBe("SIGKILL");
      const secondReply = run();
      expect(secondReply.status, secondReply.stderr).toBe(0);
      response = JSON.parse(secondReply.stdout);
      expect(response.state).toBe("already-recovered");
      db = new DatabaseSync(database, { readOnly: true });
      try {
        expect(
          db.prepare("SELECT * FROM dependency_transitions WHERE path = ?").get(drainedTransition),
        ).toEqual(drainedRow);
        expect(
          db.prepare("SELECT * FROM dependency_transitions WHERE path = ?").get(transition),
        ).toMatchObject(newerIdentity);
      } finally {
        db.close();
      }
    }
    const rebound = response.retirementPlans[0];
    const planPath = join(f.home, "rebound-stage.json");
    const planBytes = JSON.stringify(rebound);
    writeFileSync(planPath, planBytes);
    const planSha = createHash("sha256").update(planBytes).digest("hex");
    const refused = operatorRetirement(
      f,
      planPath,
      "--plan-sha256",
      planSha,
      "--confirmed-no-running-tools",
    );
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("state-changed");
    expect(prDirectoryIdentity(sealed.staged)).toEqual(sealed.plan.installation);
    sweep(f.cache);
    expect(existsSync(transition)).toBe(false);
    expect(existsSync(newer)).toBe(false);
    expect(existsSync(sealed.staged)).toBe(true);
    db = new DatabaseSync(database, { readOnly: true });
    try {
      const rows = db.prepare("SELECT * FROM dependency_transitions").all();
      expect(rows).toHaveLength(fault === "retire-missing" ? 0 : 1);
      if (fault !== "retire-missing") {
        expect(rows[0]).toMatchObject({
          path: transition,
          entry_key: key,
          kind: "retire",
          ...newerIdentity,
        });
      }
    } finally {
      db.close();
    }
    if (fault !== "retire-missing") {
      const stillHeld = operatorRetirement(
        f,
        planPath,
        "--plan-sha256",
        planSha,
        "--confirmed-no-running-tools",
      );
      expect(stillHeld.status).not.toBe(0);
      expect(stillHeld.stderr).toContain("state-changed");
      expect(existsSync(sealed.staged)).toBe(true);
      sweep(f.cache);
    }
    db = new DatabaseSync(database, { readOnly: true });
    try {
      expect(db.prepare("SELECT * FROM dependency_transitions").all()).toEqual([]);
    } finally {
      db.close();
    }
    const removed = child(
      f,
      `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
let inspections = 0;
cp.default.spawnSync = (command, args, options) => {
  const candidate = options?.input ? JSON.parse(options.input).candidates?.[0] : null;
  if (!candidate?.settledInstallation) return original(command, args, options);
  inspections++;
  if (!candidate.checkOnly) fs.rmSync(candidate.path, { recursive: true });
  return { status: 0, stdout: JSON.stringify({ results: [{ state: candidate.checkOnly ? "verified" : "retired" }] }) };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
retireDependencyCache(${JSON.stringify(planPath)}, ${JSON.stringify(planSha)}, 55_000);
if (inspections !== 2) throw new Error("missing selected stage checks");
`,
    );
    expect(removed.status, removed.stderr).toBe(0);
    expect(existsSync(sealed.staged)).toBe(false);
  });

  it("never falls back from a missing rebound stage to the registered key", () => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    renameSync(entry, sealed.staged);
    const recovery = operatorRecovery(f, [{ sealed, side: "precommit" }]);
    const reply = recovery.recover();
    expect(reply.status, reply.stderr).toBe(0);
    const plan = JSON.parse(reply.stdout).retirementPlans[0];
    renameSync(sealed.staged, entry);
    const path = join(f.home, "rebound.json");
    const bytes = JSON.stringify(plan);
    writeFileSync(path, bytes);
    const refused = operatorRetirement(
      f,
      path,
      "--plan-sha256",
      createHash("sha256").update(bytes).digest("hex"),
      "--confirmed-no-running-tools",
    );
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("preimage-changed");
    expect(existsSync(entry)).toBe(true);
    expect(existsSync(sealed.staged)).toBe(false);
    expect(readPrCacheState(entry).settled).toBe(true);
  });

  it.each([
    "duplicate",
    "original-plan",
    "side",
    "counterpart",
    "namespace",
    "sequence",
    "stage-inode",
  ])("refuses forged or changed operator recovery %s without adoption", (fault) => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    renameSync(entry, sealed.staged);
    const recovery = operatorRecovery(f, [{ sealed, side: "precommit" }]);
    const [stage] = recovery.packet.operatorStages;
    if (!stage) throw new Error("Fixture lost its stage");
    if (fault === "duplicate") recovery.packet.operatorStages.push(stage);
    if (fault === "original-plan") stage.plan.lastUsed++;
    if (fault === "side") stage.side = "committed";
    if (fault === "counterpart") stage.counterpart = stage.identity;
    if (fault === "namespace") mkdirSync(join(f.cache, "unknown-stage"), { mode: 0o700 });
    if (fault === "stage-inode") {
      renameSync(sealed.staged, join(f.home, "retained-original"));
      mkdirSync(sealed.staged, { mode: 0o700 });
    }
    if (fault === "sequence") {
      const db = new DatabaseSync(recovery.database);
      db.exec("UPDATE owner SET sequence = sequence + 1");
      db.close();
    }
    const bytes = JSON.stringify(recovery.packet);
    writeFileSync(recovery.path, bytes);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const before = readFileSync(recovery.database);
    const result = child(
      f,
      `
const { recoverDependencyCache } = await import(${JSON.stringify(source)});
recoverDependencyCache(${JSON.stringify(recovery.path)}, ${JSON.stringify(sha)});
`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).not.toContain("plan seal differs");
    expect(readFileSync(recovery.database)).toEqual(before);
    expect(existsSync(entry)).toBe(false);
    expect(existsSync(sealed.staged)).toBe(true);
  });

  it.each([
    ["base", "precommit"],
    ["base", "committed"],
    ["full", "precommit"],
    ["full", "committed"],
  ] as const)("preserves %s %s custody across adoption and a lost reply", (schema, side) => {
    const f = fixture();
    const key = "a".repeat(64);
    const entry = createSettledPrCacheEntry(f.cache, key);
    const sibling = createSettledPrCacheEntry(f.cache, "b".repeat(64));
    const sealed = sealedRetirement(f);
    renameSync(entry, sealed.staged);
    if (side === "committed") {
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
      db.prepare("DELETE FROM installations WHERE key = ?").run(key);
      db.close();
    }
    const recovery = operatorRecovery(f, [{ sealed, side }], schema === "base");
    const originalRows = recovery.packet.before;
    const interrupted = recovery.recover(`
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  const result = exec.call(this, sql);
  if (sql === "COMMIT") process.kill(process.pid, "SIGKILL");
  return result;
};
`);
    expect(interrupted.signal).toBe("SIGKILL");
    expect(existsSync(entry)).toBe(false);
    expect(existsSync(sealed.staged)).toBe(true);
    expect(existsSync(sibling)).toBe(true);
    const reply = recovery.recover();
    expect(reply.status, reply.stderr).toBe(0);
    const result = JSON.parse(reply.stdout);
    expect(result.state).toBe("already-recovered");
    expect(result.retirementPlans).toHaveLength(1);
    const rebound = result.retirementPlans[0];
    expect(rebound).toMatchObject({
      key,
      stage: sealed.staged,
      installation: prDirectoryIdentity(sealed.staged),
    });
    const db = new DatabaseSync(recovery.database, { readOnly: true });
    try {
      const rows = readPrCacheRows(db);
      expect(rows.holds).toEqual(originalRows.holds);
      expect(rows.owner).toEqual(
        originalRows.owner.map((row) => ({
          ...row,
          cache_dev: recovery.packet.physical.cache.dev,
          db_dev: recovery.packet.physical.database.dev,
        })),
      );
      expect(rows.installations).toEqual(
        originalRows.installations.map((row) => ({
          ...row,
          dev: recovery.packet.physical.cache.dev,
        })),
      );
      expect(
        Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'operation_lifetimes'").get()),
      ).toBe(schema === "full");
    } finally {
      db.close();
    }
    const [originalStage] = recovery.packet.operatorStages;
    if (!originalStage) throw new Error("Fixture lost its original stage");
    const old = originalStage.plan;
    const oldPath = join(f.home, "old-plan.json");
    const oldBytes = JSON.stringify(old);
    writeFileSync(oldPath, oldBytes);
    const refused = operatorRetirement(
      f,
      oldPath,
      "--plan-sha256",
      createHash("sha256").update(oldBytes).digest("hex"),
      "--confirmed-no-running-tools",
    );
    expect(refused.status).not.toBe(0);
    expect(existsSync(sealed.staged)).toBe(true);
    const reboundPath = join(f.home, "rebound-plan.json");
    const reboundBytes = JSON.stringify(rebound);
    writeFileSync(reboundPath, reboundBytes);
    const reboundSha = createHash("sha256").update(reboundBytes).digest("hex");
    const removed = child(
      f,
      `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
let inspections = 0;
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  const candidate = input?.candidates?.[0];
  if (!candidate?.settledInstallation) return original(command, args, options);
  inspections++;
  if (!candidate.checkOnly) fs.rmSync(candidate.path, { recursive: true });
  return { status: 0, stdout: JSON.stringify({ results: [{ state: candidate.checkOnly ? "verified" : "retired" }] }), stderr: "" };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
retireDependencyCache(${JSON.stringify(reboundPath)}, ${JSON.stringify(reboundSha)}, 55_000);
if (inspections !== 2) throw new Error("stage-only removal skipped a fresh check");
`,
    );
    expect(removed.status, removed.stderr).toBe(0);
    expect(existsSync(sealed.staged)).toBe(false);
    expect(existsSync(sibling)).toBe(true);
    const held = child(
      f,
      `if (!withDependencyCacheLock(cache, lock => holdDependencyCache(lock, ${JSON.stringify(sibling)}, anchor))) throw new Error("sibling unavailable");`,
    );
    expect(held.status, held.stderr).toBe(0);
  });
});

describePosix("interrupted operator retirement", () => {
  it("preserves an occupied stage including case aliases on insensitive volumes", () => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    const occupied = join(f.cache, basename(sealed.staged).toUpperCase());
    mkdirSync(occupied, { mode: 0o700 });
    if (!existsSync(sealed.staged)) {
      mkdirSync(sealed.staged, { mode: 0o700 });
    } else {
      expect(lstatSync(occupied).ino).toBe(lstatSync(sealed.staged).ino);
    }
    const result = operatorRetirement(f, ...sealed.args);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/Unsafe PR lifetime directory|preimage-changed/);
    expect(existsSync(entry)).toBe(true);
    expect(existsSync(occupied)).toBe(true);
    expect(existsSync(sealed.staged)).toBe(true);
  });

  it.each(["late-empty", "resume-case"])(
    "rechecks %s stage spelling and absence after census",
    (fault) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      const original = prDirectoryIdentity(entry);
      if (fault === "resume-case") renameSync(entry, sealed.staged);
      const alias = join(f.cache, basename(sealed.staged).toUpperCase());
      const result = child(
        f,
        `
const cp = await import("node:child_process");
const originalSpawn = cp.default.spawnSync;
let inspections = 0;
cp.default.spawnSync = (command, args, options) => {
  const candidate = options?.input ? JSON.parse(options.input).candidates?.[0] : null;
  if (!candidate?.settledInstallation) return originalSpawn(command, args, options);
  inspections++;
  if (!candidate.checkOnly) throw new Error("unexpected removal worker");
  if (${JSON.stringify(fault)} === "late-empty") fs.mkdirSync(${JSON.stringify(sealed.staged)}, { mode: 0o700 });
  else fs.renameSync(${JSON.stringify(sealed.staged)}, ${JSON.stringify(alias)});
  return { status: 0, stdout: JSON.stringify({ results: [{ state: "verified" }] }) };
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
try { retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 55_000); throw new Error("accepted late path"); }
catch (error) { if (error.retirement?.reason !== "preimage-changed") throw error; }
if (inspections !== 1) throw new Error("incorrect census ordering");
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(prDirectoryIdentity(fault === "late-empty" ? entry : alias)).toEqual(original);
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"), { readOnly: true });
      try {
        expect(
          db.prepare("SELECT * FROM installations WHERE key = ?").get("a".repeat(64)),
        ).toMatchObject({ settled: 1, ...original });
      } finally {
        db.close();
      }
      expect(existsSync(sealed.path)).toBe(true);
    },
  );

  it("preserves a late empty keyed destination during ordinary restoration", () => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    renameSync(entry, sealed.staged);
    const original = prDirectoryIdentity(sealed.staged);
    const result = child(
      f,
      `
const inspect = fs.default.lstatSync;
let keyAbsent = false, inserted = false;
fs.default.lstatSync = (path, ...args) => {
  const result = inspect(path, ...args);
  if (path === entry && result === undefined) keyAbsent = true;
  if (!inserted && keyAbsent && path === ${JSON.stringify(sealed.staged)}) {
    inserted = true;
    fs.mkdirSync(entry, { mode: 0o700 });
  }
  return result;
};
syncBuiltinESMExports();
try { withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor)); throw new Error("overwrote late key"); }
catch (error) { if (error.retirement?.reason !== "preimage-changed") throw error; }
if (!inserted) throw new Error("fixture missed restoration boundary");
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(prDirectoryIdentity(sealed.staged)).toEqual(original);
    expect(lstatSync(entry).ino).not.toBe(lstatSync(sealed.staged).ino);
    expect(readdirSync(entry)).toEqual([]);
  });

  it.each(["direct", "combined"])(
    "restores before %s hold and invalidates the old plan",
    (route) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      renameSync(entry, sealed.staged);
      const result = child(
        f,
        `
const { collectAndHoldDependencyCache } = await import(${JSON.stringify(source)});
const held = ${route === "direct" ? "withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor))" : "collectAndHoldDependencyCache(cache, entry, anchor)"};
if (!held) throw new Error("missing restored hold");
retireAnchorDependencies(anchor, () => fs.rmSync(anchor.path, { recursive: true }));
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(entry)).toBe(true);
      expect(existsSync(sealed.staged)).toBe(false);
      const fresh = operatorRetirement(f, "--dry-run", "--key", "a".repeat(64));
      expect(fresh.status, fresh.stderr).toBe(0);
      expect(JSON.parse(fresh.stdout).lastUsed).toBeGreaterThan(sealed.plan.lastUsed);
      const refused = operatorRetirement(f, ...sealed.args);
      expect(refused.status).not.toBe(0);
      expect(refused.stderr).toContain("preimage-changed");
      expect(existsSync(entry)).toBe(true);
    },
  );

  it("restores without evicting that key in the same sweep or changing the four-newest ranking", () => {
    const f = fixture();
    const key = "a".repeat(64);
    const remainingKeys = ["b", "c", "d", "e", "f"].map((letter) => letter.repeat(64));
    for (const entryKey of [key, ...remainingKeys]) {
      createSettledPrCacheEntry(f.cache, entryKey);
    }
    const sealed = sealedRetirement(f);
    renameSync(join(f.cache, key), sealed.staged);
    const dryRun = operatorRetirement(f, "--dry-run", "--key", key);
    expect(dryRun.status).not.toBe(0);
    expect(existsSync(sealed.staged)).toBe(true);
    sweep(f.cache);
    expect(prCacheEntries(f.cache).toSorted()).toEqual([key, ...remainingKeys.slice(1)]);
    expect(existsSync(sealed.staged)).toBe(false);
    const restored = operatorRetirement(f, "--dry-run", "--key", key);
    expect(restored.status, restored.stderr).toBe(0);
    expect(JSON.parse(restored.stdout)).toEqual(sealed.plan);
  });

  it.each(["before", "after"])("survives interruption %s restoration rename", (point) => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const sealed = sealedRetirement(f);
    renameSync(entry, sealed.staged);
    const interrupted = child(
      f,
      `
const rename = fs.default.renameSync;
fs.default.renameSync = (from, to) => {
  if (from === ${JSON.stringify(sealed.staged)} && ${JSON.stringify(point)} === "before") process.kill(process.pid, "SIGKILL");
  rename(from, to);
  if (from === ${JSON.stringify(sealed.staged)} && ${JSON.stringify(point)} === "after") process.kill(process.pid, "SIGKILL");
};
syncBuiltinESMExports();
withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor));
`,
    );
    expect(interrupted.signal).toBe("SIGKILL");
    expect(existsSync(entry)).toBe(point === "after");
    expect(existsSync(sealed.staged)).toBe(point === "before");
    const recovered = child(
      f,
      "if (!withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor))) throw new Error('missing hold');",
    );
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(existsSync(entry)).toBe(true);
    expect(existsSync(sealed.staged)).toBe(false);
  });

  it.each(["rename", "commit"])(
    "restores the actual interruption at %s before SQL commit",
    (point) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      const interrupted = child(
        f,
        `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  if (input?.candidates?.[0]?.settledInstallation) {
    return { status: 0, stdout: JSON.stringify({ results: [{ id: input.candidates[0].id, state: "verified" }] }), stderr: "" };
  }
  return original(command, args, options);
};
const rename = fs.default.renameSync;
fs.default.renameSync = (from, to) => {
  rename(from, to);
  if (to === ${JSON.stringify(sealed.staged)} && ${JSON.stringify(point)} === "rename") process.kill(process.pid, "SIGKILL");
};
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT" && fs.existsSync(${JSON.stringify(sealed.staged)}) && ${JSON.stringify(point)} === "commit") process.kill(process.pid, "SIGKILL");
  return exec.call(this, sql);
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 55_000);
`,
      );
      expect(interrupted.signal).toBe("SIGKILL");
      expect(existsSync(entry)).toBe(false);
      expect(existsSync(sealed.staged)).toBe(true);
      const recovered = child(
        f,
        "if (!withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor))) throw new Error('missing hold');",
      );
      expect(recovered.status, recovered.stderr).toBe(0);
      expect(existsSync(entry)).toBe(true);
    },
  );

  it.each(["unsettled", "hold", "transition", "replacement", "device"])(
    "retains a %s preimage",
    (change) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      renameSync(entry, sealed.staged);
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
      try {
        if (change === "unsettled") {
          db.exec("UPDATE installations SET settled = 0");
        }
        if (change === "device") {
          db.exec("UPDATE owner SET cache_dev = cache_dev + 1, db_dev = db_dev + 1");
        }
        if (change === "hold") {
          const stat = lstatSync(f.anchor, { bigint: true });
          db.prepare("INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)").run(
            "a".repeat(64),
            f.anchor,
            ...[stat.dev, stat.ino, stat.uid, stat.mode].map(String),
          );
        }
        if (change === "transition") {
          db.prepare(
            "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
          ).run(
            join(f.cache, "retired-fixture"),
            "a".repeat(64),
            sealed.plan.installation.dev,
            sealed.plan.installation.ino,
            sealed.plan.installation.uid,
            sealed.plan.installation.mode,
          );
        }
      } finally {
        db.close();
      }
      if (change === "replacement") {
        renameSync(sealed.staged, join(f.home, "protected-original"));
        mkdirSync(sealed.staged, { mode: 0o700 });
      }
      const result = child(
        f,
        "withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor));",
      );
      expect(result.status).not.toBe(0);
      expect(existsSync(entry)).toBe(false);
      expect(existsSync(sealed.staged)).toBe(true);
    },
  );

  it.each(["census", "worker"])(
    "retains the committed stage after a fresh %s failure",
    (failure) => {
      const f = fixture();
      const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
      const sealed = sealedRetirement(f);
      const result = child(
        f,
        `
const cp = await import("node:child_process");
const original = cp.default.spawnSync;
let inspections = 0;
cp.default.spawnSync = (command, args, options) => {
  const input = options?.input ? JSON.parse(options.input) : null;
  if (input?.candidates?.[0]?.settledInstallation) {
    inspections++;
    const candidate = input.candidates[0];
    if (!candidate.checkOnly && ${JSON.stringify(failure)} === "worker") return { status: 1, stdout: "", stderr: "sensitive diagnostic" };
    return { status: 0, stdout: JSON.stringify({ results: [{ id: candidate.id, state: candidate.checkOnly ? "verified" : "blocked", reason: "process-census-unavailable", census: { phase: "after", category: "incarnation-changed" } }] }), stderr: "" };
  }
  return original(command, args, options);
};
syncBuiltinESMExports();
const { retireDependencyCache } = await import(${JSON.stringify(source)});
try { retireDependencyCache(${JSON.stringify(sealed.path)}, ${JSON.stringify(sealed.sha)}, 55_000); throw new Error("unexpected retirement"); }
catch (error) { if (inspections !== 2 || !error.message.includes("needs reconciliation") || !error.message.includes(${JSON.stringify(failure === "census" ? "after/incarnation-changed" : "capture/worker-unavailable")}) || error.message.includes("sensitive diagnostic")) throw error; }
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(entry)).toBe(false);
      expect(existsSync(sealed.staged)).toBe(true);
      expect(existsSync(sealed.path)).toBe(true);
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"), { readOnly: true });
      try {
        expect(
          db.prepare("SELECT * FROM installations WHERE key = ?").get("a".repeat(64)),
        ).toBeUndefined();
      } finally {
        db.close();
      }
      sweep(f.cache);
      expect(existsSync(sealed.staged)).toBe(true);
    },
  );

  it.each(["path", "registered", "held"])(
    "preserves committed stage and a recreated %s",
    (kind) => {
      const f = fixture();
      const key = "a".repeat(64);
      const entry = createSettledPrCacheEntry(f.cache, key);
      const sealed = sealedRetirement(f);
      renameSync(entry, sealed.staged);
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
      db.prepare("DELETE FROM installations WHERE key = ?").run(key);
      db.close();
      if (kind === "path") {
        mkdirSync(entry, { mode: 0o700 });
      } else {
        createSettledPrCacheEntry(f.cache, key);
      }
      if (kind === "held") {
        const held = child(
          f,
          "withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor));",
        );
        expect(held.status, held.stderr).toBe(0);
      }
      const result = operatorRetirement(f, ...sealed.args);
      expect(result.status).not.toBe(0);
      expect(existsSync(entry)).toBe(true);
      expect(existsSync(sealed.staged)).toBe(true);
      sweep(f.cache);
      expect(existsSync(entry)).toBe(true);
      expect(existsSync(sealed.staged)).toBe(true);
    },
  );
});

function child(f: ReturnType<typeof fixture>, body: string, leased = false) {
  const args = [
    "--input-type=module",
    "-e",
    `
import * as fs from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { syncBuiltinESMExports } from "node:module";
import { claimCreatedAnchor, holdDependencyCache, publishDependencyCache, stageDependencyCache, retireAnchorDependencies, collectUnusedDependencyCaches, withDependencyCacheLock } from ${JSON.stringify(source)};
const anchor = claimCreatedAnchor(process.argv[1], Number(process.argv[2]));
const cache = process.argv[3], entry = cache + "/" + "a".repeat(64);
${body}`,
    f.anchor,
    String(f.creatorPid),
    f.cache,
  ];
  if (!leased) {
    return runWithPrAnchor(f.anchor, args, { env: f.env });
  }
  const created = runWithPrAnchor(
    f.anchor,
    [
      resolve("scripts/pr-lib/cache-lifetime.mjs"),
      "create-lifetime",
      f.anchor,
      String(f.creatorPid),
    ],
    { env: f.env },
  );
  expect(created.status, created.stderr).toBe(0);
  const lease = created.stdout;
  const fd = openSync(lease, "r+");
  const anchorFd = openSync(f.anchor, "r");
  const stdio = anchoredStdio(anchorFd);
  stdio[7] = fd;
  try {
    const shared = spawnSync("python3", ["-I", "-S", "-B", processHelper, "shared", "7"], {
      stdio,
      encoding: "utf8",
    });
    expect(shared.status, shared.stderr).toBe(0);
    const registered = spawnSync(
      f.node,
      [
        resolve("scripts/pr-lib/cache-lifetime.mjs"),
        "register-lifetime",
        f.anchor,
        String(f.creatorPid),
      ],
      {
        env: { ...f.env, OPENCLAW_PR_LIFETIME_FILE: lease },
        stdio,
        encoding: "utf8",
      },
    );
    expect(registered.status, registered.stderr).toBe(0);
    return spawnSync(f.node, args, {
      env: { ...f.env, OPENCLAW_PR_LIFETIME_FILE: lease },
      stdio,
      encoding: "utf8",
    });
  } finally {
    closeSync(anchorFd);
    closeSync(fd);
  }
}

function sweep(cache: string) {
  for (const path of withDependencyCacheLock(cache, (lock) =>
    collectUnusedDependencyCaches(lock),
  )) {
    rmSync(path, { recursive: true });
  }
}

function completeProcessCensus(f: ReturnType<typeof fixture>) {
  if (process.platform !== "linux") {
    return true;
  }
  const probe = spawnSync(
    "python3",
    [
      "-I",
      "-S",
      "-B",
      "-c",
      `
import importlib.util,sys
spec = importlib.util.spec_from_file_location("owner", sys.argv[1])
owner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(owner)
try:
    owner.process_scan({sys.argv[2]})
except (PermissionError, ValueError) as error:
    if not isinstance(error, PermissionError) and str(error) != "zombie-group-has-threads":
        raise
    print(str(error))
    sys.exit(3)
`,
      processHelper,
      f.anchor,
    ],
    { env: f.env, encoding: "utf8", timeout: 30_000 },
  );
  expect([0, 3], probe.stderr).toContain(probe.status);
  if (probe.status === 3) {
    console.info(`Restricted procfs; asserting retained cache state: ${probe.stdout.trim()}`);
  }
  return probe.status === 0;
}

function transitions(cache: string) {
  const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
  try {
    return db
      .prepare("SELECT path, entry_key, kind FROM dependency_transitions ORDER BY path")
      .all();
  } finally {
    db.close();
  }
}

describePosix("PR cache crash collection", () => {
  it("does not give a local lease to a supervisor without local cleanup", () => {
    const f = fixture();
    const bootstrap = join(f.anchor, ".pr-bootstrap");
    mkdirSync(bootstrap, { mode: 0o700 });
    const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
    db.exec("UPDATE owner SET cache_dev = cache_dev + 1, db_dev = db_dev + 1");
    db.close();
    const result = runWithPrAnchor(
      f.anchor,
      [
        resolve("scripts/pr-lib/cache-lifetime.mjs"),
        "create-lifetime",
        f.anchor,
        String(f.creatorPid),
      ],
      { env: f.env },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("scripts/pr dependency-cache-recover");
    expect(readdirSync(bootstrap)).toEqual([]);
  });

  it.each([
    [
      "defers shared collection without bypassing operation ownership",
      "pr-cache-deferral.node.mjs",
    ],
    ["prevents installation eviction starvation", "pr-cache-budget.node.mjs"],
  ])("%s", (_name, script) => {
    const result = spawnSync(requireNodeTool("node"), ["--test", resolve("test/scripts", script)], {
      encoding: "utf8",
      timeout: 30_000,
      ...(script === "pr-cache-budget.node.mjs" ? { env: createIndependentPrFixtureEnv() } : {}),
    });
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0);
  });

  it("keeps a shared operation lease until every nested anchor is collected", () => {
    const f = fixture();
    const result = child(
      f,
      `
import { spawnSync } from "node:child_process";
const stage = withDependencyCacheLock(cache, lock => stageDependencyCache(lock, entry, anchor));
withDependencyCacheLock(cache, lock => publishDependencyCache(lock, stage, entry, anchor));
for (let index = 1; index < 5; index++) {
  const nested = anchor.path + index;
  fs.mkdirSync(nested, { mode: 0o700 });
  const fd = fs.openSync(nested, "r");
  try {
    const held = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
import { claimCreatedAnchor, holdDependencyCache, withDependencyCacheLock } from ${JSON.stringify(source)};
const anchor = claimCreatedAnchor(process.argv[1], Number(process.argv[2]));
if (!withDependencyCacheLock(process.argv[3], lock => holdDependencyCache(lock, process.argv[4], anchor))) throw new Error("Nested hold missing");
`)}, nested, process.argv[2], cache, entry], {
      env: process.env, encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", 7, "ignore", fd],
    });
    if (held.status !== 0) throw new Error(held.stderr);
  } finally { fs.closeSync(fd); }
}
withDependencyCacheLock(cache, lock => collectUnusedDependencyCaches(lock));
`,
      true,
    );
    expect(result.status, result.stderr).toBe(0);
    const entry = join(f.cache, "a".repeat(64));
    expect(readPrCacheState(entry).anchors).toHaveLength(5);
    sweep(f.cache);
    expect(readPrCacheState(entry).anchors).toHaveLength(1);
    expect(readdirSync(f.cache).filter((name) => name.startsWith("lifetime-"))).toHaveLength(1);
    sweep(f.cache);
    expect(readPrCacheState(entry)).toEqual({ registered: true, settled: true, anchors: [] });
    expect(readdirSync(f.home).filter((name) => name.startsWith(ANCHOR_PREFIX))).toEqual([]);
    expect(readdirSync(f.cache).filter((name) => name.startsWith("lifetime-"))).toEqual([]);
    const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"), { readOnly: true });
    try {
      expect(db.prepare("SELECT * FROM operation_lifetimes").all()).toEqual([]);
      expect(db.prepare("SELECT * FROM pending_lifetimes").all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it.each(["intent", "file", "ready"])(
    "collects or safely retains an operation interrupted after lifetime %s",
    (phase) => {
      const f = fixture();
      const result =
        phase === "ready"
          ? child(f, "", true)
          : runWithPrAnchor(
              f.anchor,
              [
                "--input-type=module",
                "-e",
                `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const open = fs.openSync;
fs.openSync = function(path, ...args) {
  if (String(path).split("/").at(-1).startsWith("lifetime-")) {
    if (${JSON.stringify(phase)} === "file") open.call(this, path, ...args);
    process.kill(process.pid, "SIGKILL");
  }
  return open.call(this, path, ...args);
};
syncBuiltinESMExports();
process.argv = [process.execPath, process.argv[1], "create-lifetime", process.argv[2], process.argv[3]];
await import(${JSON.stringify(source)});
`,
                resolve("scripts/pr-lib/cache-lifetime.mjs"),
                f.anchor,
                String(f.creatorPid),
              ],
              { env: f.env },
            );
      if (phase === "ready") {
        expect(result.status, result.stderr).toBe(0);
      } else {
        expect(result.signal, result.stderr).toBe("SIGKILL");
      }
      expect(readdirSync(f.cache).filter((name) => name.startsWith("lifetime-"))).toHaveLength(
        phase === "intent" ? 0 : 1,
      );
      const complete = phase === "ready" || completeProcessCensus(f);
      sweep(f.cache);
      expect(existsSync(f.anchor)).toBe(!complete);
      expect(readdirSync(f.cache).filter((name) => name.startsWith("lifetime-"))).toHaveLength(
        !complete && phase === "file" ? 1 : 0,
      );
      const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"), { readOnly: true });
      try {
        expect(db.prepare("SELECT * FROM pending_lifetimes").all()).toHaveLength(complete ? 0 : 1);
        expect(db.prepare("SELECT * FROM operation_lifetimes").all()).toEqual([]);
      } finally {
        db.close();
      }
    },
  );

  it.each(["hold", "zero-hold"])(
    "protects a lazy %s reader after its creator is killed until the last child exits",
    (phase) => {
      const f = fixture();
      const parent = join(f.home, "creator.mjs");
      writeFileSync(
        parent,
        `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { claimCreatedAnchor, stageDependencyCache, publishDependencyCache, withDependencyCacheLock } from ${JSON.stringify(source)};
const anchor = claimCreatedAnchor(process.env.ANCHOR, Number(process.env.CREATOR));
const cache = process.env.CACHE, entry = cache + "/" + "a".repeat(64);
let packagePath = anchor.path + "/package";
if (${JSON.stringify(phase)} === "hold") {
const stage = withDependencyCacheLock(cache, lock => stageDependencyCache(lock, entry, anchor));
writeFileSync(stage + "/package", "still readable");
withDependencyCacheLock(cache, lock => publishDependencyCache(lock, stage, entry, anchor));
packagePath = entry + "/package";
} else writeFileSync(packagePath, "still readable");
spawn(process.execPath, ["-e", ${JSON.stringify(`
const { readFileSync, readSync } = require("node:fs");
console.log("ready " + process.pid);
const command = Buffer.alloc(1);
while (readSync(3, command, 0, 1, null)) {
  if (command[0] === 113) break;
  console.log(readFileSync(process.env.PACKAGE, "utf8"));
}
`)}], { detached: true, env: { PACKAGE: packagePath }, stdio: ["ignore", 1, 2, Number(process.env.CONTROL_FD)] });
setInterval(() => {}, 1000);
`,
      );
      const collector = `import { rmSync } from "node:fs"; import { collectUnusedDependencyCaches, withDependencyCacheLock } from ${JSON.stringify(source)}; for (const path of withDependencyCacheLock(process.argv[1], lock => collectUnusedDependencyCaches(lock))) rmSync(path, { recursive: true });`;
      const create = resolve("scripts/pr-lib/cache-lifetime.mjs");
      const result = spawnSync(
        "python3",
        [
          "-I",
          "-S",
          "-B",
          "-c",
          `
import fcntl,json,os,signal,sqlite3,subprocess,sys
node, home, cache, parent, preload, create, collector, phase = sys.argv[1:]
env = dict(os.environ, HOME=home)
ancestors = tuple(item["fd"] for item in json.loads(env.get("OPENCLAW_PR_LIFETIME_ANCESTORS", "[]")))
read_fd,write_fd = os.pipe()
child_env = dict(env,NODE=node,PARENT=parent,CACHE=cache,FIXTURE_HOME=home,CREATE=create,PRELOAD=preload,
    CONTROL_FD=str(read_fd),PROCESS_HELPER=${JSON.stringify(processHelper)})
shell = 'ANCHOR="$FIXTURE_HOME/openclaw-pr-anchor-v3.$$.live"; mkdir -m 700 "$ANCHOR"; exec 9<"$ANCHOR"; CREATOR=$$; export ANCHOR CREATOR; OPENCLAW_PR_LIFETIME_FILE=$("$NODE" "$CREATE" create-lifetime "$ANCHOR" "$$"); export OPENCLAW_PR_LIFETIME_FILE; exec 7<>"$OPENCLAW_PR_LIFETIME_FILE"; python3 -I -S -B "$PROCESS_HELPER" shared 7; "$NODE" "$CREATE" register-lifetime "$ANCHOR" "$$"; NODE_OPTIONS="--require $PRELOAD"; export NODE_OPTIONS; exec "$NODE" "$PARENT"'
child = subprocess.Popen(["/bin/sh","-ec",shell],env=child_env,pass_fds=(read_fd,*ancestors),stdout=subprocess.PIPE,text=True)
os.close(read_fd)
reader = None
try:
    ready = child.stdout.readline().strip()
    assert ready.startswith("ready "), ready
    reader = int(ready.split()[1])
    anchor = home + "/openclaw-pr-anchor-v3." + str(child.pid) + ".live"
    with sqlite3.connect(cache+"/lifetime.sqlite") as db:
        lease = db.execute("SELECT lease_path FROM operation_lifetimes").fetchone()[0]
    child.kill()
    child.wait()
    subprocess.run([node,"--input-type=module","-e",collector,cache],env=env,pass_fds=ancestors,check=True)
    assert os.path.isdir(anchor), "Collector deleted a live child's anchor"
    os.write(write_fd,b"r")
    assert child.stdout.readline().strip() == "still readable"
    with sqlite3.connect(cache+"/lifetime.sqlite") as db:
        assert db.execute("SELECT count(*) FROM holds").fetchone()[0] == (1 if phase == "hold" else 0)
    os.write(write_fd,b"q")
    with open(lease,"r+") as unlocked:
        fcntl.flock(unlocked,fcntl.LOCK_EX)
    reader = None
    subprocess.run([node,"--input-type=module","-e",collector,cache],env=env,pass_fds=ancestors,check=True)
    assert not os.path.exists(anchor)
    assert not os.path.exists(lease)
    with sqlite3.connect(cache+"/lifetime.sqlite") as db:
        assert db.execute("SELECT count(*) FROM holds").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM operation_lifetimes").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM pending_lifetimes").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM installations WHERE settled = 0").fetchone()[0] == 0
    print("protected-until-last-child-exited")
finally:
    os.close(write_fd)
    if child.poll() is None: child.kill()
    child.wait()
    if reader:
        try: os.kill(reader,signal.SIGKILL)
        except ProcessLookupError: pass
`,
          f.node,
          f.home,
          f.cache,
          parent,
          resolve("scripts/pr-lib/dependency-lifetime-inherit.cjs"),
          create,
          collector,
          phase,
        ],
        { env: f.env, encoding: "utf8", timeout: 20_000 },
      );
      expect(result.status, result.stdout + result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe("protected-until-last-child-exited");
    },
  );

  it.each(["install", "hold"])("reclaims a SIGKILLed operation after %s", (phase) => {
    const f = fixture();
    const result = child(
      f,
      `
const stage = withDependencyCacheLock(cache, lock => stageDependencyCache(lock, entry, anchor));
fs.writeFileSync(stage + "/package", "cache bytes");
if (${JSON.stringify(phase)} !== "install") withDependencyCacheLock(cache, lock => publishDependencyCache(lock, stage, entry, anchor));
process.kill(process.pid, "SIGKILL");`,
      true,
    );
    expect(result.signal, result.stderr).toBe("SIGKILL");
    sweep(f.cache);
    expect(existsSync(f.anchor)).toBe(false);
    expect(transitions(f.cache)).toEqual([]);
    expect(readdirSync(f.cache).filter((name) => name.startsWith("lifetime-"))).toEqual([]);
    if (phase === "install") {
      expect(prCacheEntries(f.cache)).toEqual([]);
      expect(readdirSync(f.cache).filter((name) => name.startsWith("install-"))).toEqual([]);
    } else {
      expect(readPrCacheState(join(f.cache, "a".repeat(64)))).toEqual({
        registered: true,
        settled: true,
        anchors: [],
      });
    }
  });

  it("recovers when the metadata owner dies before opening its lease", () => {
    const f = fixture();
    const killed = child(
      f,
      `
const open = fs.default.openSync;
fs.default.openSync = function(path, ...args) {
  if (path === cache + "/.metadata-lock/lifetime") process.kill(process.pid, "SIGKILL");
  return open.call(this, path, ...args);
};
syncBuiltinESMExports();
withDependencyCacheLock(cache, () => {});
`,
    );
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    const lock = join(f.cache, ".metadata-lock");
    expect(readdirSync(lock)).toEqual([expect.stringMatching(/^owner-/)]);
    sweep(f.cache);
    expect(existsSync(lock)).toBe(false);
  });

  it("recovers a collector killed after anchor removal but before settlement commits", () => {
    const f = fixture();
    const installed = child(
      f,
      `
const stage = withDependencyCacheLock(cache, lock => stageDependencyCache(lock, entry, anchor));
withDependencyCacheLock(cache, lock => publishDependencyCache(lock, stage, entry, anchor));
`,
      true,
    );
    expect(installed.status, installed.stderr).toBe(0);
    const killed = child(
      f,
      `
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT" && !fs.existsSync(anchor.path)) process.kill(process.pid, "SIGKILL");
  return exec.call(this, sql);
};
withDependencyCacheLock(cache, lock => collectUnusedDependencyCaches(lock));
`,
    );
    expect(killed.signal, killed.stderr).toBe("SIGKILL");
    expect(existsSync(f.anchor)).toBe(false);
    expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(true);
    sweep(f.cache);
    expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(false);
    expect(readPrCacheState(join(f.cache, "a".repeat(64)))).toEqual({
      registered: true,
      settled: true,
      anchors: [],
    });
    expect(readdirSync(f.cache).filter((name) => name.startsWith("lifetime-"))).toEqual([]);
  });

  it("recovers the ledger-first stage after publication renames it but its commit fails", () => {
    const f = fixture();
    const result = child(
      f,
      `
const stage = withDependencyCacheLock(cache, lock => stageDependencyCache(lock, entry, anchor));
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT") throw new Error("publication commit interrupted");
  return exec.call(this, sql);
};
try {
  withDependencyCacheLock(cache, lock => publishDependencyCache(lock, stage, entry, anchor));
} catch (error) {
  if (error.message !== "publication commit interrupted") throw error;
}
`,
      true,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(f.cache, "a".repeat(64)))).toBe(true);
    expect(transitions(f.cache)).toHaveLength(1);
    sweep(f.cache);
    expect(prCacheEntries(f.cache)).toEqual([]);
    expect(transitions(f.cache)).toEqual([]);
    expect(existsSync(f.anchor)).toBe(false);
  });

  it("replays committed retirement intent after filesystem detach fails", () => {
    const f = fixture();
    for (let index = 0; index < 5; index++) {
      createSettledPrCacheEntry(f.cache, String(index).repeat(64));
    }
    const result = child(
      f,
      `
const rename = fs.default.renameSync;
fs.default.renameSync = function(from, ...args) {
  if (from === cache + "/" + "0".repeat(64)) throw new Error("detach interrupted");
  return rename(from, ...args);
};
syncBuiltinESMExports();
try { withDependencyCacheLock(cache, lock => collectUnusedDependencyCaches(lock)); }
catch (error) { if (error.message !== "detach interrupted") throw error; }
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(transitions(f.cache)).toMatchObject([{ entry_key: "0".repeat(64), kind: "retire" }]);
    sweep(f.cache);
    sweep(f.cache);
    expect(prCacheEntries(f.cache)).toHaveLength(4);
    expect(transitions(f.cache)).toEqual([]);
    expect(readdirSync(f.cache).filter((name) => name.startsWith("retired-"))).toEqual([]);
  });

  it("settles old legacy holds only with a complete process census", () => {
    const f = fixture();
    const entry = createSettledPrCacheEntry(f.cache, "a".repeat(64));
    const result = child(
      f,
      "withDependencyCacheLock(cache, lock => holdDependencyCache(lock, entry, anchor));",
    );
    expect(result.status, result.stderr).toBe(0);
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    utimesSync(f.anchor, old, old);
    const before = readPrCacheState(entry);
    const complete = completeProcessCensus(f);
    sweep(f.cache);
    expect(existsSync(f.anchor)).toBe(!complete);
    expect(readPrCacheState(entry)).toEqual(
      complete ? { registered: true, settled: true, anchors: [] } : before,
    );
  });

  it("bounds orphan collection and retains entries when the process census is restricted", () => {
    const f = fixture();
    const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
    for (let index = 0; index < 6; index++) {
      const path = join(f.cache, String(index).repeat(64));
      mkdirSync(path, { mode: 0o700 });
      utimesSync(path, old, old);
    }
    const active = join(f.cache, "a".repeat(64));
    mkdirSync(join(active, "nested"), { recursive: true, mode: 0o700 });
    writeFileSync(join(active, "nested", "fresh"), "install in progress");
    utimesSync(active, old, old);
    utimesSync(join(active, "nested"), old, old);
    const outside = join(f.home, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "keep"), "outside cache");
    symlinkSync(outside, join(f.cache, "b".repeat(64)), "dir");
    const complete = completeProcessCensus(f);
    const before = prCacheEntries(f.cache).toSorted();
    sweep(f.cache);
    expect(prCacheEntries(f.cache)).toHaveLength(complete ? 4 : 8);
    sweep(f.cache);
    expect(prCacheEntries(f.cache).toSorted()).toEqual(
      complete ? ["a".repeat(64), "b".repeat(64)] : before,
    );
    expect(readdirSync(outside)).toEqual(["keep"]);
    expect(existsSync(join(active, "nested", "fresh"))).toBe(true);
  });

  it("verifies the bootstrap-native lease and process inspection contracts", () => {
    const result = spawnSync(
      "python3",
      ["-I", "-S", "-B", resolve("test/scripts/pr-cache-lifetime-process.test.py")],
      { encoding: "utf8", timeout: 30_000 },
    );
    expect(result.status, result.stdout + result.stderr).toBe(0);
  });
});
