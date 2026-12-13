import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  ANCHOR_PREFIX,
  collectUnusedDependencyCaches,
  withDependencyCacheLock,
} from "../../scripts/pr-lib/cache-lifetime.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "../helpers/promise.js";
import { useAutoCleanupTempDirTracker } from "../helpers/temp-dir.js";
import {
  createSettledPrCacheEntry as entry,
  anchoredStdio,
  prDirectoryIdentity,
  runWithPrAnchor,
  prCacheEntries,
  readPrCacheState,
  readPrCacheRows,
  sealPrDependencyPlan,
} from "./pr-wrapper.test-support.js";

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const describePosix = process.platform === "win32" ? describe.skip : describe;
const lifetime = pathToFileURL(resolve("scripts/pr-lib/cache-lifetime.mjs")).href;

function bootstrapSource() {
  return readFileSync("scripts/pr", "utf8")
    .split("<<'EOF_TOOLING'\n")[1]!
    .split("\nEOF_TOOLING")[0]!;
}

function dependencyIdentityFixture() {
  const root = tempDirs.make("pr-dependency-inputs-");
  const git = (...args: string[]) => {
    const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.trimEnd();
  };
  const write = (name: string, value: string) => {
    mkdirSync(join(root, name, ".."), { recursive: true });
    writeFileSync(join(root, name), value);
  };
  git("init", "--quiet");
  const files = {
    "package.json": '{"scripts":{"prepare":"node scripts/prepare.mjs"}}',
    "ui/package.json": "{}",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'",
    "pnpm-workspace.yaml": "packages: [ui]",
    ".npmrc": "node-linker=isolated",
    "patches/example.patch": "patch",
    "scripts/prepare.mjs": "readFileSync('schema.sql')",
    "schema.sql": "CREATE TABLE example (id INTEGER);",
    "packages/example/tsconfig.json": "{}",
    "packages/example/src/native.ts": "export const native = 1;",
    "src/page.ts": "export const page = 1;",
  };
  for (const [name, value] of Object.entries(files)) {
    write(name, value);
  }
  git("add", ".");
  const rows = () =>
    git("ls-files", "--stage", "-z")
      .split("\0")
      .filter(Boolean)
      .map((row) => row.replace(/ 0\t/, "\t").replace(" ", " blob "));
  const auditedRows = rows().filter((row) => !row.endsWith("\tsrc/page.ts"));
  // The bootstrap runs in Node even when Vitest runs in Bun.
  const node = requireNodeTool("node");
  const childRuntime = spawnSync(
    node,
    ["-p", "[process.platform, process.arch, process.versions.modules].join(' ')"],
    { encoding: "utf8" },
  );
  expect(childRuntime.status, childRuntime.stderr).toBe(0);
  const [platform, arch, modules] = childRuntime.stdout.trim().split(" ");
  const audit = {
    files: ["scripts/prepare.mjs", "schema.sql"],
    directories: ["packages/example/src"],
    presence: ["src"],
    runtime: { platform, arch, modules },
    auditSha256: createHash("sha256").update(auditedRows.join("\0")).digest("hex"),
  };
  const key = (policy: typeof audit | null = audit) => {
    git("add", ".");
    const payload = join(tempDirs.make("pr-key-payload-"), "input.json");
    writeFileSync(payload, JSON.stringify([rows(), git("write-tree"), policy]));
    const result = spawnSync(
      node,
      [
        "--input-type=module",
        "-",
        payload,
        "",
        "",
        "",
        resolve("scripts/pr-lib/cache-lifetime.mjs"),
      ],
      {
        input: bootstrapSource().replace(
          "materializeDependencies(...process.argv.slice(2));",
          "process.stdout.write(dependencyKey(...JSON.parse(readFileSync(process.argv[2], 'utf8'))));",
        ),
        encoding: "utf8",
      },
    );
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  };
  return { root, files, write, key };
}

function fixture(initialize = true, creatorPid = process.pid) {
  const home = realpathSync(tempDirs.make("pr-dependency-cache-"));
  const cache = join(home, ".cache/openclaw/pr-dependencies/v3");
  if (initialize) {
    withDependencyCacheLock(cache, () => {});
  }
  const anchor = join(home, `${ANCHOR_PREFIX}${creatorPid}.fixture`);
  mkdirSync(anchor, { mode: 0o700 });
  return { home, cache, anchor, creatorPid };
}

// The real bootstrap and retirement owners inherit the creator directory FD.
// Every operation here receives only temporary fixture cache/anchor paths.
function child(f: ReturnType<typeof fixture>, body: string, anchor = f.anchor) {
  return runWithPrAnchor(
    anchor,
    [
      "--input-type=module",
      "-e",
      `
import { existsSync, mkdirSync, rmSync, utimesSync } from "node:fs";
import { claimCreatedAnchor, dependencyCacheRoot, holdDependencyCache, publishDependencyCache, assertDependencyTarget, privateDependencyDonor, retireAnchorDependencies, withDependencyCacheLock, collectUnusedDependencyCaches, recoverDependencyCache } from ${JSON.stringify(lifetime)};
const anchor = claimCreatedAnchor(process.argv[1], Number(process.argv[2]));
const cache = dependencyCacheRoot();
${body}
`,
      anchor,
      String(f.creatorPid),
    ],
    {
      env: { ...process.env, HOME: f.home },
    },
  );
}

function hold(f: ReturnType<typeof fixture>, installation: string, anchor = f.anchor, after = "") {
  return child(
    f,
    `withDependencyCacheLock(cache, lock => holdDependencyCache(lock, ${JSON.stringify(installation)}, anchor)); ${after}`,
    anchor,
  );
}

function retireDependencies(f: ReturnType<typeof fixture>, anchor = f.anchor) {
  return child(
    f,
    "retireAnchorDependencies(anchor, () => rmSync(anchor.path, { recursive: true }));",
    anchor,
  );
}

function privateTargetFixture() {
  const f = fixture();
  const installation = entry(f.cache, "a".repeat(64));
  const target = join(installation, "node_modules/pkg");
  mkdirSync(target, { recursive: true });
  return { ...f, installation, target };
}

function heldEntry(f: ReturnType<typeof fixture>) {
  const installation = entry(f.cache, "a".repeat(64));
  expect(hold(f, installation).status).toBe(0);
  return installation;
}

function sweep(cache: string) {
  const retired = withDependencyCacheLock(cache, (lock) => collectUnusedDependencyCaches(lock));
  for (const path of retired) {
    rmSync(path, { recursive: true });
  }
}

function recoveryFixture(
  complete = false,
  lifetimes: false | "stage" | "renamed" | "pending-missing" = false,
) {
  const f = fixture();
  const keys = complete ? ["0", "1", "2", "a", "b", "c"] : ["a"];
  const installations = keys.map((key) => entry(f.cache, key.repeat(64)));
  const installation = join(f.cache, "a".repeat(64));
  const historicalAnchors: string[] = [];
  for (const key of complete ? ["a", "b", "c"] : ["a"]) {
    const count = key === "b" ? 10 : 1;
    for (let index = 0; index < count; index++) {
      const historical = `${f.anchor}.${key}${index}`;
      mkdirSync(historical, { mode: 0o700 });
      historicalAnchors.push(historical);
      const held = hold(f, join(f.cache, key.repeat(64)), historical);
      expect(held.status, held.stderr).toBe(0);
    }
  }
  for (const path of installations) {
    writeFileSync(join(path, "keep"), "preserved installation");
  }
  // Disappearance is deliberately not retirement: every historical hold stays
  // unsettled, exactly as after a creator whose drain cannot be established.
  for (const path of historicalAnchors) {
    rmSync(path, { recursive: true });
  }
  if (lifetimes) {
    const owner = resolve("scripts/pr-lib/cache-lifetime.mjs");
    const env = { ...process.env, HOME: f.home };
    const created = runWithPrAnchor(
      f.anchor,
      [owner, "create-lifetime", f.anchor, String(f.creatorPid)],
      { env },
    );
    expect(created.status, created.stderr).toBe(0);
    const leaseFd = openSync(created.stdout, "r+");
    const anchorFd = openSync(f.anchor, "r");
    const stdio = anchoredStdio(anchorFd);
    stdio[7] = leaseFd;
    try {
      const shared = spawnSync(
        "python3",
        ["-I", "-B", resolve("scripts/pr-lib/cache-lifetime-process.py"), "shared", "7"],
        { stdio, encoding: "utf8" },
      );
      expect(shared.status, shared.stderr).toBe(0);
      const options = {
        stdio,
        encoding: "utf8" as const,
        env: { ...env, OPENCLAW_PR_LIFETIME_FILE: created.stdout },
      };
      const registered = spawnSync(
        requireNodeTool("node"),
        [owner, "register-lifetime", f.anchor, String(f.creatorPid)],
        options,
      );
      expect(registered.status, registered.stderr).toBe(0);
      const staged = spawnSync(
        requireNodeTool("node"),
        [
          "--input-type=module",
          "-e",
          `
import { claimCreatedAnchor, holdDependencyCache, stageDependencyCache, withDependencyCacheLock } from ${JSON.stringify(lifetime)};
const anchor = claimCreatedAnchor(process.argv[1], Number(process.argv[2]));
withDependencyCacheLock(process.argv[3], lock => {
  holdDependencyCache(lock, process.argv[4], anchor);
  stageDependencyCache(lock, process.argv[3] + "/" + "d".repeat(64), anchor);
});`,
          f.anchor,
          String(f.creatorPid),
          f.cache,
          installation,
        ],
        options,
      );
      expect(staged.status, staged.stderr).toBe(0);
    } finally {
      closeSync(anchorFd);
      closeSync(leaseFd);
    }
    const pendingAnchor = f.anchor + ".pending";
    mkdirSync(pendingAnchor, { mode: 0o700 });
    const pending = runWithPrAnchor(
      pendingAnchor,
      [owner, "create-lifetime", pendingAnchor, String(f.creatorPid)],
      { env },
    );
    expect(pending.status, pending.stderr).toBe(0);
  }
  const database = join(f.cache, "lifetime.sqlite");
  const db = new DatabaseSync(database);
  // Simulate a device renumbering after the native producers published their
  // identities. The preserved hold has no retirement proof and must stay held.
  if (!lifetimes) {
    // The pre-lease v3 format has only these original three tables.
    db.exec(
      "DROP TABLE pending_lifetimes; DROP TABLE operation_lifetimes; DROP TABLE dependency_transitions;",
    );
  } else if (lifetimes === "renamed") {
    const transition = db.prepare("SELECT path, entry_key FROM dependency_transitions").get()!;
    renameSync(String(transition.path), join(f.cache, String(transition.entry_key)));
  } else if (lifetimes === "pending-missing") {
    const pending = db.prepare("SELECT lease_path FROM pending_lifetimes").get()!;
    rmSync(String(pending.lease_path));
  }
  const oldDevice = String(lstatSync(f.cache, { bigint: true }).dev + 1n);
  db.prepare("UPDATE owner SET cache_dev = ?, db_dev = ?").run(oldDevice, oldDevice);
  db.prepare("UPDATE installations SET dev = ?").run(oldDevice);
  db.prepare("UPDATE holds SET anchor_dev = ?").run(oldDevice);
  const additional: Record<string, ReturnType<typeof readPrCacheRows>["holds"]> = {};
  if (lifetimes) {
    for (const table of ["pending_lifetimes", "operation_lifetimes", "dependency_transitions"]) {
      db.prepare(`UPDATE ${table} SET anchor_dev = ? WHERE anchor_dev IS NOT NULL`).run(oldDevice);
      if (table !== "pending_lifetimes") {
        db.prepare(`UPDATE ${table} SET dev = ? WHERE dev IS NOT NULL`).run(oldDevice);
      }
      additional[table] = db
        .prepare(
          `SELECT * FROM ${table} ORDER BY ${table === "dependency_transitions" ? "path" : "anchor_path, anchor_dev, anchor_ino"}`,
        )
        .all();
    }
  }
  const before = { ...readPrCacheRows(db), ...additional };
  db.close();
  const resources = [
    ...new Set(
      Object.values(additional).flatMap((rows) =>
        rows
          .flatMap((row) => [
            row.anchor_path,
            row.lease_path,
            row.path,
            row.entry_key && !installations.includes(join(f.cache, String(row.entry_key)))
              ? join(f.cache, String(row.entry_key))
              : null,
          ])
          .filter((path): path is string => typeof path === "string"),
      ),
    ),
  ]
    .toSorted((left, right) => left.localeCompare(right))
    .map((path) => ({ path, identity: existsSync(path) ? prDirectoryIdentity(path) : null }));
  const plan = {
    version: 1,
    cache: f.cache,
    reason: "Adopt the independently inspected fixture device identity without releasing holds.",
    before,
    physical: {
      cache: prDirectoryIdentity(f.cache),
      database: prDirectoryIdentity(database),
      ...(lifetimes ? { resources } : {}),
      installations: installations.map((path) => ({
        key: path.split("/").at(-1)!,
        ...prDirectoryIdentity(path),
      })),
    },
  };
  const path = join(f.home, "recovery.json");
  const bytes = JSON.stringify(plan);
  writeFileSync(path, bytes, { mode: 0o600 });
  const seal = createHash("sha256").update(bytes).digest("hex");
  const recover = () =>
    child(
      f,
      `console.log(JSON.stringify(recoverDependencyCache(${JSON.stringify(path)}, ${JSON.stringify(seal)})));`,
    );
  return { ...f, installation, installations, database, plan, path, recover };
}

const releaseModule = resolve("scripts/pr-lib/dependency-hold-release.mjs");
function createIsolatableLifetime(f: ReturnType<typeof fixture>, path = f.anchor) {
  return runWithPrAnchor(
    path,
    [
      resolve("scripts/pr-lib/cache-lifetime.mjs"),
      "create-lifetime",
      path,
      String(f.creatorPid),
      "isolate-device",
    ],
    { env: { ...process.env, HOME: f.home } },
  );
}

function releaseCommand(f: ReturnType<typeof fixture>, args: string[], PATH = process.env.PATH) {
  return spawnSync(requireNodeTool("node"), [releaseModule, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: f.home, PATH },
  });
}
function reviewHolds(f: ReturnType<typeof fixture>) {
  const ledger = join(f.cache, "lifetime.sqlite");
  const before = readFileSync(ledger);
  const { status, stdout, stderr } = releaseCommand(f, ["--dry-run"]);
  expect(status, stderr).toBe(0);
  expect(readFileSync(ledger)).toEqual(before);
  return { plan: JSON.parse(stdout), args: sealPrDependencyPlan(f.home, stdout) };
}
function finishedHold() {
  const f = fixture(true, spawnSync(requireNodeTool("node"), ["-e", ""]).pid);
  return { ...f, installation: heldEntry(f) };
}

describePosix("operator dependency hold release", () => {
  it("releases a missing anchor, selects by --anchor, and settles only on the last hold", () => {
    const f = finishedHold();
    const missing = `${f.anchor}.missing`;
    mkdirSync(missing, { mode: 0o700 });
    expect(hold(f, f.installation, missing).status).toBe(0);
    rmSync(missing, { recursive: true });
    const selected = releaseCommand(f, ["--dry-run", "--anchor", f.anchor]);
    expect(JSON.parse(selected.stdout).anchors.map((a: { path: string }) => a.path)).toEqual([
      f.anchor,
    ]);
    const unknown = releaseCommand(f, ["--dry-run", "--anchor", `${f.anchor}.unknown`]);
    expect(unknown.status).toBe(1);
    expect(unknown.stderr).toContain("No dependency hold");
    const result = releaseCommand(f, sealPrDependencyPlan(f.home, selected.stdout));
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      state: "released",
      retained: ["a".repeat(64)],
    });
    expect(readPrCacheState(f.installation)).toMatchObject({ settled: false, anchors: [missing] });
    const { args } = reviewHolds(f);
    const last = releaseCommand(f, args);
    expect(last.status, last.stderr).toBe(0);
    expect(JSON.parse(last.stdout)).toMatchObject({ state: "released", settled: ["a".repeat(64)] });
    expect(readPrCacheState(f.installation)).toMatchObject({ settled: true, anchors: [] });
  });

  it.each([
    ["confirmation", 2, "Release requires"],
    ["seal", 1, "seal differs"],
    ["added hold", 1, "reviewed holds differ"],
    ["replaced anchor", 1, "anchor-identity-changed"],
  ] as const)("preserves a refused %s", (fault, status, message) => {
    const f = finishedHold();
    const { args } = reviewHolds(f);
    if (fault === "confirmation") {
      args.pop();
    }
    if (fault === "seal") {
      args[2] = "0".repeat(64);
    }
    if (fault === "added hold") {
      expect(hold(f, entry(f.cache, "b".repeat(64))).status).toBe(0);
    }
    if (fault === "replaced anchor") {
      renameSync(f.anchor, `${f.anchor}.retained`);
      mkdirSync(f.anchor, { mode: 0o700 });
    }
    const before = readFileSync(join(f.cache, "lifetime.sqlite"));
    const result = releaseCommand(f, args);
    expect(result.status).toBe(status);
    expect(result.stdout + result.stderr).toContain(message);
    expect(readPrCacheState(f.installation).settled).toBe(false);
    expect(existsSync(f.anchor)).toBe(true);
    expect(readFileSync(join(f.cache, "lifetime.sqlite"))).toEqual(before);
  });

  it.for(["creator", "group", "cwd", "argv"])("blocks a live %s", async (kind, { signal }) => {
    const f = finishedHold();
    const group = kind === "group";
    let args = kind === "cwd" || kind === "argv" ? reviewHolds(f).args : [];
    const expected =
      kind === "creator" ? "creator-live" : group ? "process-group-live" : "process-references";
    const worker = spawn(
      "/bin/sh",
      ["-c", group ? "cat <&3 &" : "cat <&3", ...(kind === "argv" ? ["a".repeat(64)] : [])],
      {
        cwd: kind === "cwd" ? f.anchor : f.home,
        detached: group,
        stdio: ["ignore", "ignore", "ignore", "pipe"],
        env: { ...process.env, HOME: f.home },
      },
    );
    const completed = once(worker, "close");
    try {
      if (group) {
        await withinTest(once(worker, "exit"), signal);
      }
      if (kind === "creator" || group) {
        f.creatorPid = worker.pid!;
        f.anchor = join(f.home, `${ANCHOR_PREFIX}${worker.pid}.live`);
        mkdirSync(f.anchor, { mode: 0o700 });
        expect(hold(f, f.installation).status).toBe(0);
        const { plan } = reviewHolds(f);
        expect(plan.blocked).toMatchObject([{ path: f.anchor, blockers: [expected] }]);
        // Promoting blocked records proves that sealed evidence never authorizes release.
        args = sealPrDependencyPlan(
          f.home,
          JSON.stringify({ ...plan, anchors: plan.blocked, blocked: [] }),
        );
      }
      const result = releaseCommand(f, args);
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toEqual({
        path: f.anchor,
        state: "blocked",
        blockers: [expected],
      });
      expect(readPrCacheState(f.installation).settled).toBe(false);
      expect(existsSync(f.anchor)).toBe(true);
    } finally {
      (worker.stdio[3] as import("node:stream").Writable).end();
      await withinTest(completed, signal);
    }
  });

  it("refuses a failed process scan", () => {
    const f = finishedHold();
    const { args } = reviewHolds(f);
    const bin = join(f.home, "bin");
    mkdirSync(bin);
    const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
      encoding: "utf8",
    });
    expect(python.status, python.stderr).toBe(0);
    symlinkSync(python.stdout.trim(), join(bin, "python3"));
    for (const command of [["--dry-run"], args]) {
      const result = releaseCommand(f, command, bin);
      expect(result.status).toBe(1);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("Unable to inspect processes");
      expect(readPrCacheState(f.installation).anchors).toEqual([f.anchor]);
    }
  });
});

describePosix("PR cache identity recovery", () => {
  it.each(["stage", "renamed", "pending-missing"] as const)(
    "adopts lifetime identities across the %s window with exact recovery replay",
    (phase) => {
      const f = recoveryFixture(false, phase);
      const recovered = f.recover();
      expect(recovered.status, recovered.stderr).toBe(0);
      expect(JSON.parse(recovered.stdout).state).toBe("recovered");
      const bytes = readFileSync(f.database);
      const repeated = f.recover();
      expect(repeated.status, repeated.stderr).toBe(0);
      expect(JSON.parse(repeated.stdout).state).toBe("already-recovered");
      expect(readFileSync(f.database)).toEqual(bytes);
      expect(hold(f, f.installation).status).toBe(0);
      const db = new DatabaseSync(f.database, { readOnly: true });
      try {
        const device = f.plan.physical.cache.dev;
        for (const table of [
          "pending_lifetimes",
          "operation_lifetimes",
          "dependency_transitions",
        ]) {
          expect(
            db
              .prepare(`SELECT anchor_dev FROM ${table}`)
              .all()
              .map((row) => row.anchor_dev),
          ).toEqual([device]);
        }
        expect(db.prepare("SELECT dev FROM operation_lifetimes").get()?.dev).toBe(device);
        expect(db.prepare("SELECT dev FROM dependency_transitions").get()?.dev).toBe(device);
        expect(db.prepare("SELECT COUNT(*) AS count FROM holds").get()?.count).toBe(2);
      } finally {
        db.close();
      }
    },
  );

  it.each(["lease inode", "lease alias", "transition inode", "lifetime row"])(
    "preserves the refused lifetime %s preimage",
    (fault) => {
      const f = recoveryFixture(false, "stage");
      const db = new DatabaseSync(f.database);
      const lease = String(
        db.prepare("SELECT lease_path FROM operation_lifetimes").get()!.lease_path,
      );
      const stage = String(db.prepare("SELECT path FROM dependency_transitions").get()!.path);
      if (fault === "lifetime row") {
        db.exec("UPDATE operation_lifetimes SET retired = 1");
      }
      db.close();
      if (fault !== "lifetime row") {
        const path = fault === "transition inode" ? stage : lease;
        const retained = join(f.home, "retained-resource");
        renameSync(path, retained);
        if (fault === "lease alias") {
          symlinkSync(retained, path);
        } else if (fault === "transition inode") {
          mkdirSync(path, { mode: 0o700 });
        } else {
          copyFileSync(retained, path);
        }
      }
      const before = readFileSync(f.database);
      const recovered = f.recover();
      expect(recovered.status).not.toBe(0);
      expect(recovered.stderr).toContain(
        fault === "lifetime row"
          ? "preimage differs"
          : fault === "lease alias"
            ? "Unsafe PR dependency ledger file"
            : "physical identities differ",
      );
      expect(readFileSync(f.database)).toEqual(before);
      expect(existsSync(f.installation)).toBe(true);
      expect(existsSync(f.anchor)).toBe(true);
    },
  );

  it.each([false, true])(
    "recovers a real hot journal only for its verified owner (retained=%s)",
    (retained) => {
      const f = fixture();
      const database = join(f.cache, "lifetime.sqlite");
      const key = "c".repeat(64);
      entry(f.cache, key);
      const db = new DatabaseSync(database);
      if (retained) {
        db.exec("UPDATE owner SET db_dev=db_dev+1, cache_dev=cache_dev+1");
      }
      db.prepare(
        "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<256) INSERT INTO holds SELECT ?,printf('held-%06d',i),cache_dev,CAST(i AS TEXT),cache_uid,cache_mode FROM n,owner",
      ).run(key);
      const sequence = db.prepare("SELECT sequence FROM owner").get()!.sequence;
      db.close();
      const crash = spawnSync(
        requireNodeTool("node"),
        [
          "--input-type=module",
          "-e",
          "import {DatabaseSync} from 'node:sqlite'; const d=new DatabaseSync(process.argv[1]); d.exec('PRAGMA cache_size=1; PRAGMA cache_spill=1; BEGIN IMMEDIATE'); d.prepare('UPDATE owner SET sequence=sequence+1,db_dev=?,cache_dev=?').run(process.argv[2],process.argv[2]); d.exec('UPDATE holds SET anchor_ino=CAST(anchor_ino AS INTEGER)+1000'); process.kill(process.pid,'SIGKILL');",
          database,
          String(lstatSync(f.cache, { bigint: true }).dev),
        ],
        { encoding: "utf8" },
      );
      expect(crash.signal, crash.stderr).toBe("SIGKILL");
      const journal = database + "-journal";
      const before = readFileSync(database);
      const bytes = readFileSync(journal);
      expect(bytes.length).toBeGreaterThan(512);
      const operation = createIsolatableLifetime(f);
      if (retained) {
        expect(operation.status).not.toBe(0);
        expect(readFileSync(database).equals(before)).toBe(true);
        expect(readFileSync(journal).equals(bytes)).toBe(true);
        expect(existsSync(f.cache + "-isolated")).toBe(false);
        return;
      }
      expect(operation.status, operation.stderr).toBe(0);
      expect(operation.stdout.startsWith(join(f.cache, "lifetime-"))).toBe(true);
      expect(existsSync(journal)).toBe(false);
      const checked = new DatabaseSync(database, { readOnly: true });
      try {
        expect(checked.prepare("SELECT sequence FROM owner").get()?.sequence).toBe(sequence);
        expect(
          checked.prepare("SELECT anchor_ino FROM holds WHERE anchor_path='held-000001'").get()
            ?.anchor_ino,
        ).toBe("1");
      } finally {
        checked.close();
      }
    },
  );

  it("drains an isolated lease after sealed primary recovery, but not while its descriptor is held", () => {
    const f = recoveryFixture();
    const fresh = f.anchor + ".isolated";
    mkdirSync(fresh, { mode: 0o700 });
    const created = createIsolatableLifetime(f, fresh);
    expect(created.status, created.stderr).toBe(0);
    const lease = created.stdout;
    const owner = resolve("scripts/pr-lib/cache-lifetime.mjs");
    const env = { ...process.env, HOME: f.home };
    const collect = () => {
      const r = spawnSync(requireNodeTool("node"), [owner, "collect"], { env, encoding: "utf8" });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toContain("Warning:");
    };
    const anchorFd = openSync(fresh, "r");
    const leaseFd = openSync(lease, "r+");
    const stdio = anchoredStdio(anchorFd);
    stdio[7] = leaseFd;
    try {
      const lock = spawnSync(
        "python3",
        ["-I", "-B", resolve("scripts/pr-lib/cache-lifetime-process.py"), "shared", "7"],
        { stdio, encoding: "utf8" },
      );
      expect(lock.status, lock.stderr).toBe(0);
      const reg = spawnSync(
        requireNodeTool("node"),
        [owner, "register-lifetime", fresh, String(f.creatorPid)],
        { stdio, env: { ...env, OPENCLAW_PR_LIFETIME_FILE: lease }, encoding: "utf8" },
      );
      expect(reg.status, reg.stderr).toBe(0);
      const recovered = f.recover();
      expect(recovered.status, recovered.stderr).toBe(0);
      collect();
      expect(existsSync(fresh)).toBe(true);
      expect(existsSync(lease)).toBe(true);
    } finally {
      closeSync(leaseFd);
      closeSync(anchorFd);
    }
    collect();
    expect(existsSync(fresh)).toBe(false);
    expect(existsSync(lease)).toBe(false);
    expect(readPrCacheState(f.installation).settled).toBe(false);
  });

  it("retains holds, stages and pending leases and refuses a second ambiguous owner", () => {
    const f = recoveryFixture(false, "stage");
    const before = readFileSync(f.database);
    const create = (path: string) => createIsolatableLifetime(f, path);
    for (const path of [f.anchor, f.anchor + ".pending"]) {
      expect(create(path).stderr).toContain("ledger owner differs");
    }
    const fresh = f.anchor + ".new";
    mkdirSync(fresh, { mode: 0o700 });
    const journal = f.database + "-journal";
    writeFileSync(journal, "unresolved", { mode: 0o600 });
    expect(create(fresh).stderr).toContain("journal-free");
    expect(readFileSync(journal, "utf8")).toBe("unresolved");
    rmSync(journal);
    const result = create(fresh);
    expect(result.status, result.stderr).toBe(0);
    const isolated = f.cache + "-isolated";
    expect(result.stdout.startsWith(join(isolated, "lifetime-"))).toBe(true);
    const db = new DatabaseSync(join(isolated, "lifetime.sqlite"));
    try {
      expect(db.prepare("SELECT anchor_path FROM pending_lifetimes").get()?.anchor_path).toBe(
        fresh,
      );
      db.exec("UPDATE owner SET db_ino = db_ino + 1");
    } finally {
      db.close();
    }
    expect(create(fresh).stderr).toContain("ledger owner differs");
    expect(readFileSync(f.database).equals(before)).toBe(true);
    expect(f.recover().status).toBe(0);
  });

  it("adopts the sealed device identities, reconciles a lost reply, and retains historical holds", () => {
    const f = recoveryFixture(true);
    expect(f.plan.before.holds).toHaveLength(12);
    expect(f.plan.before.installations.filter((row) => row.settled === 1)).toHaveLength(3);
    const refused = child(f, "withDependencyCacheLock(cache, () => {});");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("ledger owner differs");
    const recovered = f.recover();
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout).state).toBe("recovered");
    const bytes = readFileSync(f.database);
    const repeated = f.recover();
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(JSON.parse(repeated.stdout).state).toBe("already-recovered");
    expect(readFileSync(f.database)).toEqual(bytes);
    const db = new DatabaseSync(f.database, { readOnly: true });
    try {
      const rows = readPrCacheRows(db);
      expect(rows.holds).toEqual(f.plan.before.holds);
      expect(rows.owner[0]).toEqual({
        ...f.plan.before.owner[0],
        cache_dev: f.plan.physical.cache.dev,
        db_dev: f.plan.physical.database.dev,
      });
      expect(rows.installations).toEqual(
        f.plan.before.installations.map((row) => ({ ...row, dev: f.plan.physical.cache.dev })),
      );
      const after = [...rows.owner, ...rows.installations];
      const before = [...f.plan.before.owner, ...f.plan.before.installations];
      expect(
        after.reduce(
          (count, row, index) =>
            count + Object.keys(row).filter((key) => row[key] !== before[index]![key]).length,
          0,
        ),
      ).toBe(8);
    } finally {
      db.close();
    }
    for (const path of f.installations) {
      expect(readFileSync(join(path, "keep"), "utf8")).toBe("preserved installation");
    }
    const acquired = hold(f, f.installation);
    expect(acquired.status, acquired.stderr).toBe(0);
    expect(readPrCacheState(f.installation).anchors).toHaveLength(2);
    const changed = readFileSync(f.database);
    const stale = f.recover();
    expect(stale.status).not.toBe(0);
    expect(stale.stderr).toContain("preimage differs");
    expect(readFileSync(f.database)).toEqual(changed);
    const retired = retireDependencies(f);
    expect(retired.status, retired.stderr).toBe(0);
    expect(existsSync(f.anchor)).toBe(false);
    for (const key of ["a", "b", "c"]) {
      expect(readPrCacheState(join(f.cache, key.repeat(64))).settled).toBe(false);
    }
    const afterRetirement = new DatabaseSync(f.database, { readOnly: true });
    try {
      expect(readPrCacheRows(afterRetirement).holds).toEqual(f.plan.before.holds);
    } finally {
      afterRetirement.close();
    }
    sweep(f.cache);
    expect(f.installations.every((path) => existsSync(path))).toBe(true);
  });

  it("rolls back every device cell when commit fails after the updates", () => {
    const f = recoveryFixture(true);
    const before = readFileSync(f.database);
    const seal = createHash("sha256").update(readFileSync(f.path)).digest("hex");
    const result = child(
      f,
      `
const { DatabaseSync } = await import("node:sqlite");
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT") throw new Error("fixture recovery commit failure");
  return exec.call(this, sql);
};
recoverDependencyCache(${JSON.stringify(f.path)}, ${JSON.stringify(seal)});
`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("fixture recovery commit failure");
    expect(readFileSync(f.database)).toEqual(before);
    expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(false);
    const recovered = f.recover();
    expect(recovered.status, recovered.stderr).toBe(0);
  });

  it.each([
    ["plan", "plan seal differs"],
    ["ledger inode", "physical identities differ"],
    ["installation inode", "physical identities differ"],
    ["sequence", "preimage differs"],
    ["hold", "preimage differs"],
    ["namespace", "namespace inventory differs"],
    ["journal", "journal-free ledger"],
    ["schema", "schema or integrity differs"],
    ["lock", "metadata is busy"],
  ])("preserves the refused %s preimage", (fault, reason) => {
    const f = recoveryFixture();
    if (fault === "plan") {
      writeFileSync(f.path, readFileSync(f.path, "utf8") + " ");
    } else if (fault === "ledger inode" || fault === "installation inode") {
      const path = fault === "ledger inode" ? f.database : f.installation;
      renameSync(path, join(f.home, "retained"));
      if (fault === "ledger inode") {
        copyFileSync(join(f.home, "retained"), path);
      } else {
        mkdirSync(path, { mode: 0o700 });
      }
    } else if (fault === "namespace" || fault === "journal") {
      writeFileSync(
        join(f.cache, fault === "journal" ? "lifetime.sqlite-journal" : "unknown"),
        "retain",
        { mode: 0o600 },
      );
    } else if (fault === "lock") {
      mkdirSync(join(f.cache, ".metadata-lock"), { mode: 0o700 });
    } else {
      const db = new DatabaseSync(f.database);
      try {
        db.exec(
          fault === "schema"
            ? "CREATE TABLE unknown (value TEXT)"
            : fault === "hold"
              ? "DELETE FROM holds"
              : "UPDATE owner SET sequence = sequence + 1",
        );
      } finally {
        db.close();
      }
    }
    const bytes = readFileSync(f.database);
    const result = f.recover();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(reason);
    expect(readFileSync(f.database)).toEqual(bytes);
    expect(existsSync(f.anchor)).toBe(true);
    expect(existsSync(f.installation)).toBe(true);
  });
});

// Observe real mkdir contention without changing its result. Gates release only
// after the other process has actually attempted this fixture's metadata lock.
function metadataWorker(
  f: ReturnType<typeof fixture>,
  body: string,
  creator = false,
  initializing = false,
) {
  const fd = creator ? openSync(f.anchor, "r") : undefined;
  const worker = spawn(
    requireNodeTool("node"),
    [
      "--input-type=module",
      "-e",
      `
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const cache = ${JSON.stringify(f.cache)};
const initializing = ${JSON.stringify(initializing)};
const mkdir = fs.mkdirSync;
fs.mkdirSync = function (path, ...args) {
  try { return mkdir(path, ...args); }
  catch (error) {
    if (error.code === "EEXIST" && path === cache + "/.metadata-lock") fs.writeSync(1, "contended\\n");
    throw error;
  }
};
const open = fs.openSync;
fs.openSync = function(path, ...args) {
  if (initializing && path === cache + "/lifetime.sqlite") {
    fs.writeSync(1, "initializing\\n");
    fs.readSync(0, Buffer.alloc(1), 0, 1, null);
  }
  return open(path, ...args);
};
const lstat = fs.lstatSync;
fs.lstatSync = function(path, ...args) {
  const result = lstat(path, ...args);
  if (!initializing && path === cache + "/lifetime.sqlite" && !result) fs.writeSync(1, "waiting-ledger\\n");
  return result;
};
syncBuiltinESMExports();
const { claimCreatedAnchor, holdDependencyCache, retireAnchorDependencies, withDependencyCacheLock } = await import(${JSON.stringify(lifetime)});
const gate = () => fs.readSync(0, Buffer.alloc(1), 0, 1, null);
const report = (message) => fs.writeSync(1, message + "\\n");
${body}
`,
    ],
    {
      env: { ...process.env, HOME: f.home },
      stdio: anchoredStdio(fd ?? "ignore", "pipe"),
    },
  );
  if (fd !== undefined) {
    closeSync(fd);
  }
  const { stdin, stdout: output, stderr: errors } = worker;
  if (!stdin || !output || !errors) {
    throw new Error("Metadata worker pipes were not created");
  }
  const completed = once(worker, "close");
  const gates = new Map<string, ReturnType<typeof createDeferred<void>>>();
  let stdout = "";
  let stderr = "";
  output.on("data", (data) => {
    stdout += data;
    for (const [message, ready] of gates) {
      if (stdout.includes(message + "\n")) {
        ready.resolve();
      }
    }
  });
  errors.on("data", (data) => {
    stderr += data;
  });
  return {
    worker,
    completed,
    errors: () => stderr,
    release: () => stdin.end("x"),
    ready(message: string, signal: AbortSignal) {
      const ready = createDeferred();
      gates.set(message, ready);
      if (stdout.includes(message + "\n")) {
        ready.resolve();
      }
      return withinTest(
        awaitGateBeforeSettlement(ready.promise, completed, `${message} not reached: ${stderr}`),
        signal,
      );
    },
    async stop() {
      stdin.end();
      if (worker.exitCode === null && worker.signalCode === null) {
        worker.kill();
      }
      await completed;
    },
  };
}

// Exercise the real owner in an isolated Node process, including its native
// lease helper. Faults affect only this fixture cache; no shared cache is opened.
function metadataAdmissionProbe(f: ReturnType<typeof fixture>, fault: string) {
  const result = spawnSync(
    requireNodeTool("node"),
    [
      "--input-type=module",
      "-e",
      `
import fs from "node:fs";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { withDependencyCacheLock } from ${JSON.stringify(lifetime)};
const cache = ${JSON.stringify(f.cache)};
const fault = ${JSON.stringify(fault)};
const lock = cache + "/.metadata-lock";
const original = { lstat: fs.lstatSync, mkdir: fs.mkdirSync, readdir: fs.readdirSync, spawn: childProcess.spawnSync };
const ledger = fs.readFileSync(cache + "/lifetime.sqlite");
const delay = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_100);
let reads = 0, attempts = 0, inspections = 0, retirements = 0, callbacks = 0;
if (fault === "released before inspection" || fault === "new owner after release") {
  fs.mkdirSync(lock, { mode: 0o700 });
}
if (fault === "retired owner") {
  const child = childProcess.spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
  if (child.status !== 0) throw new Error("fixture child did not settle");
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.mkdirSync(lock + "/owner-" + child.pid + "-abcdef", { mode: 0o700 });
  fs.writeFileSync(lock + "/lifetime", "", { mode: 0o600 });
}
fs.lstatSync = function(path, ...args) {
  if (path === cache && ++reads === 2 && ["slow validation", "replaced cache", "mkdir failure"].includes(fault)) {
    delay();
    if (fault === "replaced cache") {
      fs.renameSync(cache, cache + ".retained");
      original.mkdir(cache, { mode: 0o700 });
    }
  }
  return original.lstat(path, ...args);
};
fs.mkdirSync = function(path, ...args) {
  if (path === lock) {
    attempts++;
    if (fault === "mkdir failure") throw Object.assign(new Error("fixture mkdir failure"), { code: "EACCES" });
  }
  return original.mkdir(path, ...args);
};
fs.readdirSync = function(path, ...args) {
  if (path === lock) {
    inspections++;
    if (inspections === 1 && ["released before inspection", "new owner after release"].includes(fault)) {
      fs.rmSync(lock, { recursive: true });
      delay();
      if (fault === "new owner after release") original.mkdir(lock, { mode: 0o700 });
      throw Object.assign(new Error("fixture owner released"), { code: "ENOENT" });
    }
  }
  return original.readdir(path, ...args);
};
childProcess.spawnSync = function(command, args, ...options) {
  const result = original.spawn(command, args, ...options);
  if (command === "python3" && args.at(-1) === "retire") {
    retirements++;
    delay();
  }
  return result;
};
syncBuiltinESMExports();
let error = "", code = "";
try {
  withDependencyCacheLock(cache, () => { callbacks++; });
} catch (failure) {
  error = failure.message;
  code = failure.code ?? "";
} finally {
  fs.lstatSync = original.lstat;
  fs.mkdirSync = original.mkdir;
  fs.readdirSync = original.readdir;
  childProcess.spawnSync = original.spawn;
  syncBuiltinESMExports();
}
const retained = fault === "replaced cache" ? cache + ".retained" : cache;
process.stdout.write(JSON.stringify({ error, code, callbacks, attempts, inspections, retirements,
  lockPresent: fs.existsSync(lock), ledgerSame: fs.readFileSync(retained + "/lifetime.sqlite").equals(ledger) }));
`,
    ],
    { encoding: "utf8" },
  );
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as {
    error: string;
    code: string;
    callbacks: number;
    attempts: number;
    inspections: number;
    retirements: number;
    lockPresent: boolean;
    ledgerSame: boolean;
  };
}

describePosix("frozen PR dependency identity", () => {
  it("reuses installs across source heads, invalidates inputs, and isolates unaudited hooks", () => {
    const { root, files, write, key } = dependencyIdentityFixture();
    const first = key();
    write("src/page.ts", "export const page = 2;");
    expect(key()).toBe(first);
    for (const [name, value] of Object.entries(files)) {
      if (name === "src/page.ts") {
        continue;
      }
      write(name, `${value}\n`);
      expect(key(), name).not.toBe(first);
      write(name, value);
    }
    write("schema.sql", "CREATE TABLE example (id TEXT);");
    const changedData = key();
    write("src/page.ts", "export const page = 3;");
    expect(key()).not.toBe(changedData);
    rmSync(join(root, "schema.sql"));
    symlinkSync("src/page.ts", join(root, "schema.sql"));
    const indirectData = key();
    write("src/page.ts", "export const page = 4;");
    expect(key()).not.toBe(indirectData);
    rmSync(join(root, "schema.sql"));
    write("schema.sql", files["schema.sql"]);
    write("src/page.ts", "export const page = 3;");
    write("scripts/prepare.mjs", "readFileSync('src/page.ts')");
    const unaudited = key();
    write("src/page.ts", "export const page = 4;");
    expect(key()).not.toBe(unaudited);
    const historical = key(null);
    write("src/page.ts", "export const page = 5;");
    expect(key(null)).not.toBe(historical);
  });
});

describePosix("PR cache anchor lifetime", () => {
  it.each(["slow validation", "released before inspection", "retired owner"])(
    "acquires a free metadata lock after the wait budget: %s",
    (fault) => {
      const result = metadataAdmissionProbe(fixture(), fault);
      expect(result).toMatchObject({ error: "", callbacks: 1, lockPresent: false });
      expect(result.attempts).toBe(fault === "slow validation" ? 1 : 2);
      expect(result.retirements).toBe(fault === "retired owner" ? 1 : 0);
    },
  );

  it("bounds a failed post-expiry attempt before inspecting another owner", () => {
    const result = metadataAdmissionProbe(fixture(), "new owner after release");
    expect(result.error).toContain("metadata is busy");
    expect(result).toMatchObject({
      callbacks: 0,
      attempts: 2,
      inspections: 1,
      retirements: 0,
      lockPresent: true,
      ledgerSame: true,
    });
  });

  it("retains cache identity refusal after slow validation", () => {
    const result = metadataAdmissionProbe(fixture(), "replaced cache");
    expect(result.error).toContain("cache directory changed");
    expect(result).toMatchObject({
      callbacks: 0,
      attempts: 0,
      lockPresent: false,
      ledgerSame: true,
    });
  });

  it("preserves a non-contention acquisition error after slow validation", () => {
    expect(metadataAdmissionProbe(fixture(), "mkdir failure")).toMatchObject({
      error: "fixture mkdir failure",
      code: "EACCES",
      callbacks: 0,
      attempts: 1,
      inspections: 0,
      lockPresent: false,
      ledgerSame: true,
    });
  });

  it("lets an overlapping initializer finish before a peer acquires the new namespace", async ({
    signal,
  }) => {
    const f = fixture(false);
    const initializer = metadataWorker(
      f,
      'withDependencyCacheLock(cache, () => report("acquired"));',
      false,
      true,
    );
    let peer: ReturnType<typeof metadataWorker> | undefined;
    try {
      await initializer.ready("initializing", signal);
      peer = metadataWorker(f, 'withDependencyCacheLock(cache, () => report("acquired"));');
      await peer.ready("waiting-ledger", signal);
      expect(existsSync(join(f.cache, "lifetime.sqlite"))).toBe(false);
      expect(readdirSync(join(f.cache, ".metadata-lock"))).toHaveLength(2);
      initializer.release();
      await peer.ready("acquired", signal);
      expect((await withinTest(initializer.completed, signal))[0], initializer.errors()).toBe(0);
      expect((await withinTest(peer.completed, signal))[0], peer.errors()).toBe(0);
      expect(readdirSync(f.cache)).toEqual(["lifetime.sqlite"]);
    } finally {
      await Promise.all([initializer.stop(), peer?.stop()]);
    }
  });

  it("keeps a held entry beyond four newer unheld installations", () => {
    const f = fixture();
    const held = entry(f.cache, "0".repeat(64));
    const result = hold(f, held);
    expect(result.status, result.stderr).toBe(0);
    const old = new Date(Date.now() - 10 * 3_600_000);
    utimesSync(held, old, old);
    const names = Array.from({ length: 7 }, (_, i) => (i + 1).toString(16).padStart(64, "0"));
    for (const name of names) {
      entry(f.cache, name);
    }
    sweep(f.cache);
    expect(prCacheEntries(f.cache).toSorted()).toEqual(
      ["0".repeat(64), ...names.slice(-4)].toSorted(),
    );
    const retired = retireDependencies(f);
    expect(retired.status, retired.stderr).toBe(0);
    expect(existsSync(f.anchor)).toBe(false);
    sweep(f.cache);
    expect(existsSync(held)).toBe(false);
  });

  it("keeps holds while retirement joins a competing metadata transition", () => {
    const f = fixture();
    const installation = heldEntry(f);
    for (let i = 0; i < 6; i++) {
      entry(f.cache, String(i).repeat(64));
    }
    const result = child(
      f,
      `retireAnchorDependencies(anchor, () => {
      const retired = withDependencyCacheLock(cache, (lock) => {
        holdDependencyCache(lock, ${JSON.stringify(installation)}, anchor);
        const old = new Date(Date.now() - 10 * 3_600_000);
        utimesSync(${JSON.stringify(installation)}, old, old);
        const retired = collectUnusedDependencyCaches(lock);
        if (!existsSync(${JSON.stringify(installation)})) throw new Error("retirement lost its hold");
        return retired;
      });
      for (const path of retired) rmSync(path, { recursive: true });
      rmSync(anchor.path, { recursive: true });
    });`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(readPrCacheState(installation).anchors).toEqual([]);
  });

  it("retains holds when metadata reentry refuses after successful anchor removal", () => {
    const f = fixture();
    const installation = heldEntry(f);
    const result = child(
      f,
      `retireAnchorDependencies(anchor, () => {
      mkdirSync(cache + "/.metadata-lock", { mode: 0o700 });
      rmSync(anchor.path, { recursive: true });
    });`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("metadata is busy");
    expect(existsSync(f.anchor)).toBe(false);
    expect(readPrCacheState(installation).anchors).toHaveLength(1);
    expect(readPrCacheState(installation).settled).toBe(false);
  });

  it("separates retained anchor paths sharing an inode and installation", () => {
    const { installation, target, ...f } = privateTargetFixture();
    const acquire = `withDependencyCacheLock(cache, lock => holdDependencyCache(lock, ${JSON.stringify(installation)}, anchor)); assertDependencyTarget(${JSON.stringify(target)}, anchor.path + "/node_modules");`;
    expect(child(f, acquire).status).toBe(0);
    const identity = lstatSync(f.anchor, { bigint: true });
    const moved = `${f.anchor}-moved`;
    renameSync(f.anchor, moved);
    const current = lstatSync(moved, { bigint: true });
    expect([current.dev, current.ino]).toEqual([identity.dev, identity.ino]);
    const acquired = child(f, acquire, moved);
    expect(acquired.status, acquired.stderr).toBe(0);
    expect(readPrCacheState(installation).anchors.toSorted()).toEqual([f.anchor, moved].toSorted());
    const retired = retireDependencies(f, moved);
    expect(retired.status, retired.stderr).toBe(0);
    expect(existsSync(moved)).toBe(false);
    expect(readPrCacheState(installation)).toEqual({
      registered: true,
      settled: false,
      anchors: [f.anchor],
    });
    for (let index = 0; index < 5; index++) {
      entry(f.cache, String(index).repeat(64));
    }
    sweep(f.cache);
    expect(existsSync(installation)).toBe(true);
  });

  it("refuses and retains an earlier PR-format ledger without rewriting its holds", () => {
    const f = fixture();
    const installation = heldEntry(f);
    const path = join(f.cache, "lifetime.sqlite");
    const db = new DatabaseSync(path);
    try {
      db.exec(`
        ALTER TABLE holds RENAME TO prior_holds;
        CREATE TABLE holds (
          entry_key TEXT NOT NULL REFERENCES installations(key),
          anchor_path TEXT NOT NULL, anchor_dev TEXT NOT NULL, anchor_ino TEXT NOT NULL,
          anchor_uid TEXT NOT NULL, anchor_mode TEXT NOT NULL,
          PRIMARY KEY (entry_key, anchor_dev, anchor_ino)
        ) STRICT;
        INSERT INTO holds SELECT * FROM prior_holds;
        DROP TABLE prior_holds;
      `);
    } finally {
      db.close();
    }
    const before = readFileSync(path);
    const result = retireDependencies(f);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("hold ledger layout differs; retain installations");
    expect(readFileSync(path)).toEqual(before);
    expect(existsSync(f.anchor)).toBe(true);
    expect(existsSync(installation)).toBe(true);
    expect(readPrCacheState(installation)).toEqual({
      registered: true,
      settled: false,
      anchors: [f.anchor],
    });
  });

  it.each(["missing anchor", "missing hold", "replaced entry", "failed retirement"])(
    "retains uncertain holds: %s",
    (fault) => {
      const f = fixture();
      const installation = heldEntry(f);
      if (fault === "missing anchor") {
        rmSync(f.anchor, { recursive: true });
      } else if (fault === "missing hold") {
        const db = new DatabaseSync(join(f.cache, "lifetime.sqlite"));
        try {
          db.prepare("DELETE FROM holds WHERE entry_key = ?").run("a".repeat(64));
        } finally {
          db.close();
        }
      } else if (fault === "replaced entry") {
        renameSync(installation, `${installation}.retained`);
        mkdirSync(installation, { mode: 0o700 });
        const result = retireDependencies(f);
        expect(result.status).not.toBe(0);
        expect(readPrCacheState(installation).anchors).toHaveLength(1);
        return;
      } else {
        expect(
          child(
            f,
            'retireAnchorDependencies(anchor, () => { throw new Error("fixture failure"); });',
          ).status,
        ).not.toBe(0);
      }
      for (let i = 0; i < 5; i++) {
        entry(f.cache, String(i).repeat(64));
      }
      sweep(f.cache);
      expect(existsSync(installation)).toBe(true);
    },
  );

  it.for(["normal release", "replaced cache", "missing cache"])(
    "waits for metadata handoff: %s",
    async (fault, { signal }) => {
      const f = fixture();
      const holder = metadataWorker(
        f,
        'withDependencyCacheLock(cache, () => { report("held"); gate(); });',
      );
      let waiter: ReturnType<typeof metadataWorker> | undefined;
      try {
        await holder.ready("held", signal);
        waiter = metadataWorker(
          f,
          `
const readdir = fs.readdirSync;
fs.readdirSync = function(path, ...args) {
  const entries = readdir(path, ...args);
  if (path === cache + "/.metadata-lock") {
    report("observed-owner");
    gate();
  }
  return entries;
};
syncBuiltinESMExports();
withDependencyCacheLock(cache, () => report("acquired"));
`,
        );
        await waiter.ready("observed-owner", signal);
        if (fault !== "normal release") {
          renameSync(f.cache, `${f.cache}.retained`);
          if (fault === "replaced cache") {
            mkdirSync(f.cache, { mode: 0o700 });
          }
        }
        holder.release();
        const [holderStatus] = await withinTest(holder.completed, signal);
        waiter.release();
        if (fault === "normal release") {
          await waiter.ready("acquired", signal);
        }
        const [status] = await withinTest(waiter.completed, signal);
        if (fault === "normal release") {
          expect(status, waiter.errors()).toBe(0);
          expect(holderStatus, holder.errors()).toBe(0);
          expect(prCacheEntries(f.cache)).toEqual([]);
          expect(existsSync(join(f.cache, "lifetime.sqlite"))).toBe(true);
        } else {
          expect(status).not.toBe(0);
          expect(waiter.errors()).toContain("PR dependency cache directory changed");
          expect(holderStatus).not.toBe(0);
          if (fault === "missing cache") {
            expect(existsSync(f.cache)).toBe(false);
          } else {
            expect(readdirSync(f.cache)).toEqual([]);
          }
          expect(readdirSync(join(`${f.cache}.retained`, ".metadata-lock"))).toHaveLength(2);
        }
      } finally {
        await Promise.all([holder.stop(), waiter?.stop()]);
      }
    },
  );

  it("settles retirement after another process releases metadata ownership", async ({ signal }) => {
    const f = fixture();
    const installation = heldEntry(f);
    const retire = metadataWorker(
      f,
      `
const anchor = claimCreatedAnchor(${JSON.stringify(f.anchor)}, process.ppid);
retireAnchorDependencies(anchor, () => {
  fs.rmSync(anchor.path, { recursive: true });
  report("retiring"); gate();
});`,
      true,
    );
    let holder: ReturnType<typeof metadataWorker> | undefined;
    try {
      await retire.ready("retiring", signal);
      holder = metadataWorker(
        f,
        'withDependencyCacheLock(cache, () => { report("held"); gate(); });',
      );
      await holder.ready("held", signal);
      retire.release();
      await retire.ready("contended", signal);
      // The anchor is gone, but its hold must remain published through reentry.
      expect(readPrCacheState(installation).anchors).toHaveLength(1);
      expect(readPrCacheState(installation).settled).toBe(false);
      holder.release();
      expect((await withinTest(holder.completed, signal))[0], holder.errors()).toBe(0);
      expect((await withinTest(retire.completed, signal))[0], retire.errors()).toBe(0);
      expect(readPrCacheState(installation).anchors).toEqual([]);
      expect(readPrCacheState(installation).settled).toBe(true);
      expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(false);
    } finally {
      await Promise.all([retire.stop(), holder?.stop()]);
    }
  });

  it("refuses a persistently busy owner within a finite budget without stealing its lock", () => {
    const f = fixture();
    withDependencyCacheLock(f.cache, () => {
      const started = performance.now();
      const result = child(
        f,
        "withDependencyCacheLock(cache, () => collectUnusedDependencyCaches({}));",
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("metadata is busy");
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(1_000);
      expect(elapsed).toBeLessThan(3_000);
      expect(readdirSync(join(f.cache, ".metadata-lock"))).toHaveLength(2);
    });
    expect(existsSync(join(f.cache, ".metadata-lock"))).toBe(false);
  });

  it("retains a replaced metadata owner and prioritizes release failure over operation failure", () => {
    const f = fixture();
    let owner = "";
    expect(() =>
      withDependencyCacheLock(f.cache, (lock) => {
        owner = lock.owner;
        renameSync(owner, `${owner}.retained`);
        mkdirSync(owner, { mode: 0o700 });
        throw new Error("operation fixture failure");
      }),
    ).toThrow("PR cache metadata lock changed; retain it");
    expect(existsSync(owner)).toBe(true);
    expect(existsSync(`${owner}.retained`)).toBe(true);
    expect(readdirSync(join(f.cache, ".metadata-lock"))).toHaveLength(3);
  });

  it.each([
    "missing",
    "corrupt",
    "replaced",
    "alias",
    "unknown journal",
    "missing owner",
    "missing installation",
  ])("refuses an uncertain SQLite authority without projecting or deleting: %s", (fault) => {
    const { installation, target, ...f } = privateTargetFixture();
    const path = join(f.cache, "lifetime.sqlite");
    if (fault === "missing") {
      rmSync(path);
    } else if (fault === "corrupt") {
      writeFileSync(path, "not a database");
    } else if (fault === "replaced" || fault === "alias") {
      renameSync(path, path + ".retained");
      if (fault === "replaced") {
        copyFileSync(path + ".retained", path);
      } else {
        symlinkSync(path + ".retained", path);
      }
    } else if (fault === "unknown journal") {
      writeFileSync(path + "-wal", "unknown", { mode: 0o600 });
    } else {
      const db = new DatabaseSync(path);
      try {
        db.exec(fault === "missing owner" ? "DELETE FROM owner" : "DELETE FROM installations");
      } finally {
        db.close();
      }
    }
    const result = child(
      f,
      `
withDependencyCacheLock(cache, lock => holdDependencyCache(lock, ${JSON.stringify(installation)}, anchor));
assertDependencyTarget(${JSON.stringify(target)}, anchor.path + "/node_modules");
`,
    );
    expect(result.status).not.toBe(0);
    expect(existsSync(installation)).toBe(true);
    expect(existsSync(join(f.anchor, "node_modules"))).toBe(false);
    expect(existsSync(f.anchor)).toBe(true);
  });

  it("does not rebuild a crash-created namespace with no ledger", () => {
    const f = fixture();
    rmSync(join(f.cache, "lifetime.sqlite"));
    const result = child(
      f,
      "withDependencyCacheLock(cache, () => { throw new Error('must not enter'); });",
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ledger is missing");
    expect(result.stderr).not.toContain("must not enter");
    expect(readdirSync(f.cache)).toEqual([]);
  });

  it("does not publish readiness or allow reuse when the ready-and-hold commit fails", () => {
    const f = fixture();
    const installation = join(f.cache, "a".repeat(64));
    const result = child(
      f,
      `
const fs = await import("node:fs");
const { DatabaseSync } = await import("node:sqlite");
const stage = fs.mkdtempSync(cache + "/install-" + process.pid + "-");
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT") throw new Error("fixture ready commit failure");
  return exec.call(this, sql);
};
try {
  withDependencyCacheLock(cache, lock => publishDependencyCache(lock, stage, ${JSON.stringify(installation)}, anchor));
  throw new Error("publication must fail");
} catch (error) {
  if (error.message !== "fixture ready commit failure") throw error;
}
`,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(installation)).toBe(true);
    expect(readPrCacheState(installation)).toEqual({
      registered: false,
      settled: false,
      anchors: [],
    });
    const reuse = hold(f, installation);
    expect(reuse.status).not.toBe(0);
    expect(reuse.stderr).toContain("installation ledger differs");
    expect(existsSync(join(f.anchor, "node_modules"))).toBe(false);
  });

  it("retains holds when ledger identity changes during physical anchor retirement", () => {
    const f = fixture();
    const installation = entry(f.cache, "a".repeat(64));
    const result = child(
      f,
      `
const fs = await import("node:fs");
withDependencyCacheLock(cache, lock => holdDependencyCache(lock, ${JSON.stringify(installation)}, anchor));
retireAnchorDependencies(anchor, () => {
  fs.rmSync(anchor.path, { recursive: true });
  fs.renameSync(cache + "/lifetime.sqlite", cache + "/lifetime.sqlite.retained");
  fs.copyFileSync(cache + "/lifetime.sqlite.retained", cache + "/lifetime.sqlite");
});
`,
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ledger owner differs");
    expect(existsSync(f.anchor)).toBe(false);
    expect(readPrCacheState(installation).anchors).toEqual([f.anchor]);
    expect(readPrCacheState(installation).settled).toBe(false);
  });

  it.each(["commit", "detach"])(
    "returns no recursive deletion authority after failed collection %s",
    (fault) => {
      const f = fixture();
      const oldest = entry(f.cache, "0".repeat(64));
      for (let index = 1; index <= 4; index++) {
        entry(f.cache, String(index).repeat(64));
      }
      const result = child(
        f,
        `
const fs = await import("node:fs");
const { syncBuiltinESMExports } = await import("node:module");
const { DatabaseSync } = await import("node:sqlite");
const exec = DatabaseSync.prototype.exec;
const rename = fs.default.renameSync;
const fault = ${JSON.stringify(fault)};
DatabaseSync.prototype.exec = function(sql) {
  if (fault === "commit" && sql === "COMMIT") throw new Error("fixture commit failure");
  return exec.call(this, sql);
};
fs.default.renameSync = function(source, ...args) {
  if (fault === "detach" && source === ${JSON.stringify(oldest)}) throw new Error("fixture detach failure");
  return rename(source, ...args);
};
syncBuiltinESMExports();
let authorized = [];
try {
  authorized = withDependencyCacheLock(cache, lock => collectUnusedDependencyCaches(lock));
  throw new Error("collection must fail");
} catch (error) {
  if (error.message !== "fixture " + fault + " failure") throw error;
}
if (authorized.length || !fs.existsSync(${JSON.stringify(oldest)})) throw new Error("deletion authority escaped");
`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(oldest)).toBe(true);
      expect(prCacheEntries(f.cache)).toHaveLength(5);
      expect(readPrCacheState(oldest).registered).toBe(fault === "commit");
      if (fault === "detach") {
        const reuse = hold(f, oldest);
        expect(reuse.status).not.toBe(0);
        expect(reuse.stderr).toContain("installation ledger differs");
      }
    },
  );

  it("rejects an unheld private-cache donor and accepts it only after acquisition", () => {
    const { installation, target, ...f } = privateTargetFixture();
    const check = `assertDependencyTarget(${JSON.stringify(target)}, anchor.path + "/node_modules");`;
    expect(child(f, check).status).not.toBe(0);
    expect(hold(f, installation, f.anchor, check).status).toBe(0);
    const legacy = target.replace("/v3/", "/v2/");
    expect(
      child(f, `assertDependencyTarget(${JSON.stringify(legacy)}, anchor.path + "/node_modules");`)
        .status,
    ).not.toBe(0);
  });

  it.each(["modules root", "unselected alias", "scope", "markdown workspace"])(
    "detects a private donor through its %s before projection",
    (kind) => {
      const { installation, target, ...f } = privateTargetFixture();
      const donor = join(f.home, "donor");
      const modules =
        kind === "markdown workspace"
          ? join(donor, "packages/markdown-core/node_modules")
          : join(donor, "node_modules");
      mkdirSync(join(modules, ".."), { recursive: true });
      if (kind === "modules root") {
        symlinkSync(join(installation, "node_modules"), modules, "dir");
      } else {
        mkdirSync(modules);
        const alias = join(modules, kind === "scope" ? "@scope/unselected" : "unselected");
        mkdirSync(join(alias, ".."), { recursive: true });
        symlinkSync(target, alias, "dir");
      }
      const result = child(
        f,
        `if (!privateDependencyDonor(${JSON.stringify(donor)}, anchor.path + "/node_modules")) throw new Error("missed private donor");`,
      );
      expect(result.status, result.stderr).toBe(0);
      expect(existsSync(join(f.anchor, "node_modules"))).toBe(false);
    },
  );

  it.each(["present projection", "self-donor workspace"])("requires a hold for %s pins", (kind) => {
    const { installation, target, ...f } = privateTargetFixture();
    const self = kind === "self-donor workspace";
    const modules = join(f.anchor, self ? "packages/markdown-core/node_modules" : "node_modules");
    mkdirSync(modules, { recursive: true });
    symlinkSync(target, join(modules, "pkg"));
    const check = `privateDependencyDonor(${JSON.stringify(self ? f.anchor : f.home)}, anchor.path + "/node_modules");`;
    expect(child(f, check).status).not.toBe(0);
    const result = hold(f, installation, f.anchor, check);
    expect(result.status, result.stderr).toBe(0);
  });

  it.each(["root", "scope", "regular file"])(
    "refuses an unsafe projection %s before calling a helper",
    (kind) => {
      const f = fixture();
      const outside = join(f.home, "external-modules");
      mkdirSync(outside);
      const modules = join(f.anchor, "node_modules");
      if (kind === "regular file") {
        writeFileSync(modules, "not a directory");
      } else if (kind === "root") {
        symlinkSync(outside, modules, "dir");
      } else {
        mkdirSync(modules);
        symlinkSync(outside, join(modules, "@scope"), "dir");
      }
      const result = child(
        f,
        `privateDependencyDonor(${JSON.stringify(f.home)}, anchor.path + "/node_modules");`,
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("owned physical directory");
      expect(result.stderr).not.toContain("ENOTDIR");
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it.each(["existing", "missing"])(
    "refuses a final namespace alias to a %s target before classifying legacy donors",
    (kind) => {
      const f = fixture();
      const outside = join(f.home, "external-cache");
      if (kind === "existing") {
        mkdirSync(outside, { mode: 0o700 });
      }
      rmSync(f.cache, { recursive: true });
      symlinkSync(outside, f.cache, "dir");
      const legacy = join(f.cache, "..", "a".repeat(64), "node_modules/pkg");
      mkdirSync(legacy, { recursive: true });
      const result = child(
        f,
        `assertDependencyTarget(${JSON.stringify(legacy)}, anchor.path + "/node_modules");`,
      );
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsafe PR dependency cache namespace");
      expect(existsSync(join(f.anchor, "node_modules"))).toBe(false);
    },
  );

  it("isolates legacy namespaces and retains unregistered physical entries", () => {
    const f = fixture();
    const legacy = join(f.cache, "..", "v2", "a".repeat(64));
    mkdirSync(legacy, { recursive: true, mode: 0o700 });
    writeFileSync(join(legacy, "keep"), "legacy");
    const unknown = join(f.cache, "b".repeat(64));
    mkdirSync(unknown, { mode: 0o700 });
    const target = join(f.home, "foreign");
    mkdirSync(target);
    writeFileSync(join(target, "keep"), "keep");
    symlinkSync(target, join(f.cache, "c".repeat(64)));
    for (let i = 0; i < 5; i++) {
      entry(f.cache, String(i).repeat(64));
    }
    sweep(f.cache);
    expect(readFileSync(join(legacy, "keep"), "utf8")).toBe("legacy");
    expect(existsSync(unknown)).toBe(true);
    expect(readdirSync(target)).toEqual(["keep"]);
    const result = child(
      f,
      "assertDependencyTarget(" +
        JSON.stringify(join(legacy, "node_modules/pkg")) +
        ', anchor.path + "/node_modules");',
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Legacy private PR dependency caches");
  });
});
