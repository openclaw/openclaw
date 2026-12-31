import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import {
  ANCHOR_PREFIX,
  collectUnusedDependencyCaches,
  withDependencyCacheLock,
} from "../../scripts/pr-lib/cache-lifetime.mjs";
import { requireNodeTool } from "../helpers/node-toolchain.js";
import { awaitGateBeforeSettlement, createDeferred, withinTest } from "../helpers/promise.js";
import { createPrWrapperFixtures } from "./pr-wrapper-fixture.js";
import {
  createSettledPrCacheEntry,
  prDirectoryIdentity as identity,
  runWithPrAnchor,
  prCacheEntries,
  readPrCacheState,
  readPrCacheRows,
  sealPrDependencyPlan,
  delegatingGitFixture,
  linkPrWrapperDependencies,
} from "./pr-wrapper.test-support.js";
import { mockDependencyInstallCapacity } from "./tooling-dependencies.test-support.mts";

const {
  runCommand,
  writeExecutable,
  readScript,
  jsonLines,
  matchingEntries,
  makeMismatchedWrapperRepo,
  runWrapper,
  resolveCommand,
  useOfficialOrigin,
  parkCanonicalOffAnchor,
  materializeAnchor,
  collectFinishedDependencies,
} = createPrWrapperFixtures();
const itPosix = process.platform === "win32" ? it.skip : it;

describe("scripts/pr wrappers", () => {
  itPosix("retires an unsupervised wrapper after a cache device change", () => {
    const f = makeMismatchedWrapperRepo({ toolingOnly: true });
    parkCanonicalOffAnchor(f);
    const cache = join(realpathSync(f.env.HOME), ".cache/openclaw/pr-dependencies/v3");
    withDependencyCacheLock(cache, () => {});
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
    db.exec("UPDATE owner SET cache_dev = cache_dev + 1, db_dev = db_dev + 1");
    db.close();
    const result = runWrapper(f, ["ls"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(result.stderr).toContain("scripts/pr dependency-cache-recover");
    expect(matchingEntries(f.root, ANCHOR_PREFIX), result.stderr).toEqual([]);

    const lock = join(cache, ".metadata-lock");
    mkdirSync(lock, { mode: 0o700 });
    const busy = runWrapper(f, ["ls"]);
    expect(busy.status).not.toBe(0);
    expect(busy.stderr).toContain("metadata is busy");
  });

  itPosix("authenticates dependency-cache recovery without packages or developer authority", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    rmSync(join(fixture.canonical, "node_modules"), { recursive: true });
    const cache = join(realpathSync(fixture.env.HOME), ".cache/openclaw/pr-dependencies/v3");
    withDependencyCacheLock(cache, () => {});
    const database = join(cache, "lifetime.sqlite");
    const db = new DatabaseSync(database);
    const oldDevice = String(lstatSync(cache, { bigint: true }).dev + 1n);
    db.prepare("UPDATE owner SET cache_dev = ?, db_dev = ?").run(oldDevice, oldDevice);
    const owner = db.prepare("SELECT * FROM owner").all();
    db.close();
    const plan = JSON.stringify({
      version: 1,
      cache,
      reason: "Explicit fixture identity adoption",
      before: { owner, installations: [], holds: [] },
      physical: { cache: identity(cache), database: identity(database), installations: [] },
    });
    const args = [
      "dependency-cache-recover",
      ...sealPrDependencyPlan(fixture.root, plan, "--confirmed-operator-recovery"),
    ];
    const retirement = ["dependency-cache-retire", "--dry-run", "--key", "a".repeat(64)];
    const untouched = readFileSync(database);
    for (const origin of [
      join(fixture.root, "origin.git"),
      "https://github.com/fixture/repo.git",
    ]) {
      fixture.git(fixture.canonical, ["remote", "set-url", "origin", origin]);
      for (const command of [args, retirement, ["dependency-hold-release", "--dry-run"]]) {
        const rejected = runWrapper(fixture, command, "canonical");
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain("requires the official OpenClaw repository origin");
        expect(readFileSync(database)).toEqual(untouched);
        expect(existsSync(join(cache, ".metadata-lock"))).toBe(false);
      }
    }
    useOfficialOrigin(fixture);
    const recovered = runWrapper(fixture, args, "canonical");
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout).state).toBe("recovered");
    const released = runWrapper(fixture, ["dependency-hold-release", "--dry-run"], "canonical");
    expect(released.status, released.stderr).toBe(0);
    expect(JSON.parse(released.stdout)).toEqual({ version: 1, cache, anchors: [], blocked: [] });
    expect(readdirSync(cache)).toEqual(["lifetime.sqlite"]);
    expect(existsSync(join(fixture.canonical, "node_modules"))).toBe(false);

    const helper = "scripts/pr-lib/cache-lifetime.mjs";
    const marker = join(fixture.root, "unlanded-helper-executed");
    fixture.write(
      helper,
      `${readScript(join(fixture.linked, helper))}\n(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "wrong helper");\n`,
      fixture.linked,
    );
    fixture.commit([helper], false, fixture.linked);
    const repeated = runWrapper(fixture, ["--dev-wrapper", ...args], "linked");
    expect(repeated.status, repeated.stderr).toBe(0);
    expect(repeated.stderr).toContain("classified landing; dev-wrapper opt-in is unavailable");
    expect(JSON.parse(repeated.stdout).state).toBe("already-recovered");
    expect(existsSync(marker)).toBe(false);

    parkCanonicalOffAnchor(fixture);
    const recoveredBytes = readFileSync(database);
    const anchors = matchingEntries(fixture.root, ANCHOR_PREFIX);
    const extracted = runWrapper(fixture, args, "linked");
    expect(extracted.status, extracted.stderr).toBe(0);
    expect(extracted.stderr).toContain("running wrapper code materialized from");
    expect(JSON.parse(extracted.stdout).state).toBe("already-recovered");
    const retained = matchingEntries(fixture.root, ANCHOR_PREFIX).filter(
      (name) => !anchors.includes(name),
    );
    expect(retained).toHaveLength(1);
    expect(extracted.stderr).toContain(
      "Retaining PR recovery anchor without cache cleanup: " + join(fixture.root, retained[0]!),
    );
    expect(readFileSync(database)).toEqual(recoveredBytes);
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(join(fixture.canonical, "node_modules"))).toBe(false);

    fixture.write(
      helper,
      `${readScript(join(fixture.canonical, helper))}\n// unlanded canonical edit\n`,
    );
    fixture.commit([helper]);
    const before = readFileSync(database);
    const refused = runWrapper(fixture, args, "canonical");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("complete authenticated official-main wrapper");
    expect(readFileSync(database)).toEqual(before);
  });

  itPosix("plans one idle dependency install without loading packages", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const cache = join(realpathSync(fixture.env.HOME), ".cache/openclaw/pr-dependencies/v3");
    const retirementKey = "a".repeat(64);
    const retirement = ["dependency-cache-retire", "--dry-run", "--key", retirementKey];
    rmSync(join(fixture.canonical, "node_modules"), { recursive: true });
    useOfficialOrigin(fixture);
    const entry = createSettledPrCacheEntry(cache, retirementKey);
    fixture.git(fixture.linked, ["checkout", "--detach", "refs/remotes/origin/main"]);
    const database = join(cache, "lifetime.sqlite");
    const before = readFileSync(database);
    for (const location of ["canonical", "linked"] as const) {
      const prepared = runWrapper(fixture, retirement, location);
      expect(prepared.status, prepared.stderr).toBe(0);
      expect(JSON.parse(prepared.stdout)).toMatchObject({
        key: retirementKey,
        kind: "dependency-cache-retirement",
      });
      expect(readFileSync(database)).toEqual(before);
      expect(readdirSync(cache).toSorted()).toEqual([retirementKey, "lifetime.sqlite"].toSorted());
      expect(matchingEntries(fixture.root, ANCHOR_PREFIX)).toEqual([]);
      expect(existsSync(join(fixture[location], "node_modules"))).toBe(false);
    }
    expect(existsSync(entry)).toBe(true);
    const resolver = join(fixture.canonical, "packages/normalization-core/src/number-coercion.ts");
    writeFileSync(resolver, readFileSync(resolver, "utf8") + "\n// fixture closure drift\n");
    const refused = runWrapper(fixture, retirement, "canonical");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("complete authenticated official-main wrapper");
    expect(readFileSync(database)).toEqual(before);
    expect(existsSync(entry)).toBe(true);
  });

  itPosix.each(["canonical", "extracted"])(
    "refuses retirement before handing off to a legacy %s wrapper",
    (route) => {
      const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
      const cache = join(realpathSync(fixture.env.HOME), ".cache/openclaw/pr-dependencies/v3");
      const key = "a".repeat(64);
      createSettledPrCacheEntry(cache, key);
      const database = join(cache, "lifetime.sqlite");
      const before = readFileSync(database);
      fixture.write(
        "scripts/pr",
        readScript(join(fixture.canonical, "scripts/pr")).replaceAll(
          "dependency-cache-retire",
          "unsupported-cache-command",
        ),
      );
      fixture.commit(["scripts/pr"], true);
      if (route === "extracted") {
        parkCanonicalOffAnchor(fixture);
      }
      useOfficialOrigin(fixture);
      rmSync(join(fixture.canonical, "node_modules"), { recursive: true });
      const calls = join(fixture.root, "unexpected-cache-work");
      writeExecutable(
        join(fixture.bin, "node"),
        `#!/bin/sh
for argument do
  case "$argument" in
    collect|create-lifetime|register-lifetime|retire-created|/*/materialize-dependencies.mjs)
      printf '%s\\n' "$argument" >> "$PR_TEST_BOOTSTRAP_CALLS"; exit 86 ;;
  esac
done
exec "$PR_TEST_REAL_NODE" "$@"
`,
      );
      writeExecutable(
        join(fixture.bin, "pnpm"),
        '#!/bin/sh\nprintf "install\\n" >> "$PR_TEST_BOOTSTRAP_CALLS"; exit 86\n',
      );
      const env = {
        ...fixture.env,
        PR_TEST_REAL_NODE: requireNodeTool("node"),
        PR_TEST_BOOTSTRAP_CALLS: calls,
      };
      const dry = ["dependency-cache-retire", "--dry-run", "--key", key];
      const apply = [
        "dependency-cache-retire",
        join(fixture.root, "unread-plan.json"),
        "--plan-sha256",
        "0".repeat(64),
        "--confirmed-no-running-tools",
      ];
      for (const args of [dry, apply, ["--dev-wrapper", ...dry]]) {
        const result = runWrapper(fixture, args, "linked", { env });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("no mismatched wrapper handoff or dev-wrapper opt-in");
        expect(readFileSync(database)).toEqual(before);
        expect(readdirSync(cache).toSorted()).toEqual([key, "lifetime.sqlite"].toSorted());
        expect(matchingEntries(fixture.root, ANCHOR_PREFIX)).toEqual([]);
        expect(existsSync(calls)).toBe(false);
        expect(existsSync(join(fixture.canonical, "node_modules"))).toBe(false);
        expect(existsSync(join(fixture.linked, "node_modules"))).toBe(false);
      }
    },
  );

  itPosix("preserves a real hot journal when extracted recovery refuses the ledger", () => {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const cache = join(realpathSync(fixture.env.HOME), ".cache/openclaw/pr-dependencies/v3");
    const key = "a".repeat(64);
    createSettledPrCacheEntry(cache, key);
    const database = join(cache, "lifetime.sqlite");
    const journal = database + "-journal";
    const db = new DatabaseSync(database);
    const oldDevice = String(lstatSync(cache, { bigint: true }).dev + 1n);
    db.prepare("UPDATE owner SET cache_dev = ?, db_dev = ?, sequence = sequence + 128").run(
      oldDevice,
      oldDevice,
    );
    db.prepare(
      "UPDATE installations SET dev = ?, settled = 0, last_used = (SELECT sequence FROM owner)",
    ).run(oldDevice);
    const hold = db.prepare("INSERT INTO holds VALUES (?, ?, ?, ?, ?, ?)");
    for (let index = 0; index < 128; index += 1) {
      hold.run(
        key,
        join(fixture.root, "absent-" + index),
        oldDevice,
        String(index + 1000),
        String(process.getuid!()),
        String(lstatSync(cache).mode),
      );
    }
    const before = readPrCacheRows(db);
    db.close();
    const plan = JSON.stringify({
      version: 1,
      cache,
      reason: "Explicit fixture identity adoption",
      before,
      physical: {
        cache: identity(cache),
        database: identity(database),
        installations: [{ key, ...identity(join(cache, key)) }],
      },
    });
    const args = sealPrDependencyPlan(fixture.root, plan, "--confirmed-operator-recovery");
    useOfficialOrigin(fixture);
    parkCanonicalOffAnchor(fixture);
    const writer = runCommand(
      requireNodeTool("node"),
      [
        "--input-type=module",
        "-e",
        `
import { DatabaseSync } from "node:sqlite";
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA cache_size=1; PRAGMA cache_spill=1; BEGIN IMMEDIATE");
db.exec("UPDATE owner SET sequence = sequence + 1");
db.exec("UPDATE holds SET anchor_ino = CAST(anchor_ino AS INTEGER) + 1000");
process.kill(process.pid, "SIGKILL");
`,
        database,
      ],
      fixture.env,
      fixture.canonical,
    );
    expect(writer.signal, writer.stderr).toBe("SIGKILL");
    const databaseBytes = readFileSync(database);
    const journalBytes = readFileSync(journal);
    expect(journalBytes.length).toBeGreaterThan(512);
    const probe = join(fixture.root, "probe.sqlite");
    cpSync(database, probe);
    cpSync(journal, probe + "-journal");
    const rolledBack = new DatabaseSync(probe);
    const rows = readPrCacheRows(rolledBack);
    expect(rows.owner).toEqual(before.owner);
    expect(rows.holds).toEqual(before.holds);
    rolledBack.close();
    expect(existsSync(probe + "-journal")).toBe(false);
    expect(readFileSync(probe)).not.toEqual(databaseBytes);
    const result = runWrapper(fixture, ["dependency-cache-recover", ...args], "linked");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("running wrapper code materialized from");
    expect(result.stderr).toContain("journal-free ledger");
    expect(result.stderr).toContain("Retaining PR recovery anchor without cache cleanup:");
    expect(existsSync(journal)).toBe(true);
    expect(readFileSync(database)).toEqual(databaseBytes);
    expect(readFileSync(journal)).toEqual(journalBytes);
    expect(existsSync(join(cache, ".metadata-lock"))).toBe(false);
    const ordinary = runWrapper(fixture, ["ls"]);
    expect(ordinary.status, ordinary.stderr).toBe(0);
    expect(existsSync(journal)).toBe(false);
    expect(readFileSync(database)).toEqual(readFileSync(probe));
  });

  function makeToolingRootFixture({ dispatchBody }: { dispatchBody?: string } = {}) {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true, dispatchBody });
    const tooling = join(fixture.root, "tooling");
    const origin = fixture.gitText(["remote", "get-url", "origin"]);
    fixture.git(fixture.root, ["clone", "--no-local", "--quiet", origin, tooling]);
    writeFileSync(join(tooling, ".git/info/exclude"), "node_modules/\n");
    linkPrWrapperDependencies(tooling);
    const stale = join(fixture.root, "stale-tsx");
    mkdirSync(stale);
    writeFileSync(join(stale, "package.json"), '{"name":"tsx","version":"0.0.0"}\n');
    rmSync(join(fixture.canonical, "node_modules/tsx"));
    symlinkSync(stale, join(fixture.canonical, "node_modules/tsx"), "dir");
    parkCanonicalOffAnchor(fixture);
    const run = (env: Record<string, string> = {}) =>
      runWrapper(fixture, ["unknown-command"], "linked", {
        env: { ...fixture.env, ...env },
        maxBuffer: 8 * 1024 * 1024,
      });
    return { ...fixture, tooling, stale, run };
  }

  const itRecovery = process.platform === "linux" ? it : it.skip;

  const mvHelp =
    process.platform === "linux" ? spawnSync("mv", ["--help"], { encoding: "utf8" }).stdout : "";

  const itExchange = mvHelp?.includes("--exchange") && mvHelp.includes("--no-copy") ? it : it.skip;

  function recoveryFixture({ legacy = false } = {}) {
    const fixture = makeMismatchedWrapperRepo({ toolingOnly: true });
    const runtime = runCommand(
      requireNodeTool("node"),
      [
        "-p",
        "JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch })",
      ],
      fixture.env,
    );
    expect(runtime.status, runtime.stderr).toBe(0);
    parkCanonicalOffAnchor(fixture);
    let { anchor } = materializeAnchor(fixture);
    if (legacy) {
      const retained = anchor.replace("openclaw-pr-anchor-v3.", "openclaw-pr-anchor.");
      renameSync(anchor, retained);
      anchor = retained;
    }
    fixture.git(fixture.canonical, ["checkout", "main"]);
    const modules = join(anchor, "node_modules");
    const donor = join(fixture.root, "isolated-tooling");
    const origin = fixture.gitText(["remote", "get-url", "origin"]);
    fixture.git(fixture.root, ["clone", "--quiet", origin, donor]);
    writeFileSync(join(donor, ".git/info/exclude"), "node_modules/\n");
    const manifest = JSON.parse(readScript(join(donor, "package.json")));
    const donorModules = join(donor, "node_modules");
    const store = join(donorModules, ".pnpm");
    mkdirSync(store, { recursive: true });
    writeFileSync(
      join(donorModules, ".modules.yaml"),
      JSON.stringify({
        packageManager: manifest.packageManager.split("+")[0],
        nodeLinker: "isolated",
        virtualStoreDir: ".pnpm",
      }),
    );
    writeFileSync(join(store, "lock.yaml"), "lockfileVersion: '9.0'\n");
    const packages: Record<string, string> = {};
    for (const entry of readdirSync(modules)) {
      const names = entry.startsWith("@")
        ? readdirSync(join(modules, entry)).map((name) => `${entry}/${name}`)
        : [entry];
      for (const name of names) {
        const version = manifest.dependencies?.[name] ?? manifest.devDependencies?.[name];
        const target = join(store, `${name.replace("/", "+")}@${version}`, "node_modules", name);
        mkdirSync(target, { recursive: true });
        writeFileSync(join(target, "package.json"), JSON.stringify({ name, version }));
        mkdirSync(join(donorModules, name, ".."), { recursive: true });
        symlinkSync(target, join(donorModules, name));
        packages[name] = target;
      }
    }
    const recoveryIdentity = (path: string) => identity(path, ["dev", "ino", "uid", "gid", "mode"]);
    const projection = (directory: string) => {
      const entries: Record<string, Record<string, string>> = {};
      const visit = (name: string) => {
        const path = join(directory, name);
        entries[name] = recoveryIdentity(path);
        if (lstatSync(path).isSymbolicLink()) {
          entries[name].target = readlinkSync(path);
        } else {
          for (const child of readdirSync(path).toSorted()) {
            visit(name ? `${name}/${child}` : child);
          }
        }
      };
      visit("");
      return entries;
    };
    const hash = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
    rmSync(join(modules, "yaml"));
    symlinkSync(join(fixture.root, "removed-install/yaml"), join(modules, "yaml"));
    const helper = join(anchor, "scripts/pr-lib/materialize-dependencies.mjs");
    const frozenHelper = readFileSync(helper);
    const plan = {
      version: 1,
      pr: 123,
      revision: fixture.gitText(["rev-parse", "HEAD"], donor),
      runtime: JSON.parse(runtime.stdout),
      anchor: {
        path: anchor,
        identity: recoveryIdentity(anchor),
        parentIdentity: recoveryIdentity(fixture.root),
        projection: projection(modules),
      },
      donor: {
        path: donor,
        identity: recoveryIdentity(donor),
        parentIdentity: recoveryIdentity(fixture.root),
        modulesSha256: hash(join(donorModules, ".modules.yaml")),
        installLockSha256: hash(join(store, "lock.yaml")),
        packages,
      },
    };
    const planPath = join(fixture.root, "recovery.json");
    const run = () => {
      writeFileSync(planPath, JSON.stringify(plan));
      return runWrapper(
        fixture,
        [
          "tooling-recover",
          "123",
          planPath,
          "--plan-sha256",
          hash(planPath),
          "--confirmed-quiescent",
        ],
        "canonical",
      );
    };
    const validate = () =>
      runCommand(requireNodeTool("node"), [helper, donorModules, modules], fixture.env);
    return {
      ...fixture,
      anchor,
      modules,
      donor,
      plan,
      run,
      validate,
      projection,
      identity: recoveryIdentity,
      helper,
      frozenHelper,
    };
  }

  itExchange.each([false, true])(
    "recovers a frozen dangling projection through the locked wrapper (exchange reports failure: %s)",
    (reportsFailure) => {
      const fixture = recoveryFixture();
      rmSync(join(fixture.modules, "zod"));
      chmodSync(fixture.modules, 0o2775);
      chmodSync(join(fixture.modules, "@openclaw"), 0o1775);
      fixture.plan.anchor.projection = fixture.projection(fixture.modules);
      expect(fixture.validate().status).toBe(78);
      const original = fixture.projection(fixture.modules);
      const yamlPackage = fixture.plan.donor.packages.yaml;
      if (!yamlPackage) {
        throw new Error("Fixture yaml package missing");
      }
      const donorBytes = readFileSync(join(yamlPackage, "package.json"));
      const alias = readlinkSync(join(fixture.canonical, "node_modules/yaml"));
      writeFileSync(join(fixture.anchor, "retained-evidence"), "unchanged");
      const mv = resolveCommand("mv");
      fixture.write(
        "mv",
        `#!/bin/sh\n"${mv}" "$@"\n${reportsFailure ? "exit 7" : "exit $?"}\n`,
        fixture.bin,
      );
      chmodSync(join(fixture.bin, "mv"), 0o755);
      const result = fixture.run();
      expect(result.status, result.stdout + result.stderr).toBe(0);
      const receipt = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect(receipt.state).toBe("complete");
      expect(fixture.projection(receipt.stage)).toEqual(original);
      expect(fixture.identity(fixture.modules)).toEqual(receipt.installed);
      expect(fixture.identity(fixture.modules).mode).toBe(original[""]?.mode);
      expect(fixture.identity(join(fixture.modules, "@openclaw")).mode).toBe(
        original["@openclaw"]?.mode,
      );
      for (const [name, target] of Object.entries(fixture.plan.donor.packages)) {
        expect(readlinkSync(join(fixture.modules, name))).toBe(target);
      }
      expect(fixture.validate().status).toBe(0);
      expect(readFileSync(fixture.helper)).toEqual(fixture.frozenHelper);
      expect(readFileSync(join(yamlPackage, "package.json"))).toEqual(donorBytes);
      expect(readlinkSync(join(fixture.canonical, "node_modules/yaml"))).toBe(alias);
      expect(readScript(join(fixture.anchor, "retained-evidence"))).toBe("unchanged");
      const repeat = fixture.run();
      expect(repeat.status).not.toBe(0);
      expect(repeat.stderr).toContain("Projection preimage differs");
    },
  );

  itExchange("recovers an explicitly qualified legacy anchor without adopting its lifetime", () => {
    const fixture = recoveryFixture({ legacy: true });
    const result = fixture.run();
    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(existsSync(fixture.anchor)).toBe(true);
    expect(readFileSync(fixture.helper)).toEqual(fixture.frozenHelper);
    expect(fixture.validate().status).toBe(0);
  });

  itRecovery("refuses changed recovery inputs before replacing the retained projection", () => {
    const fixture = recoveryFixture();
    const original = fixture.projection(fixture.modules);
    const check = (message: string) => {
      const result = fixture.run();
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      expect(result.stderr).toContain(message);
      expect(fixture.projection(fixture.modules)).toEqual(original);
      expect(readFileSync(fixture.helper)).toEqual(fixture.frozenHelper);
    };
    fixture.plan.anchor.identity.ino += "1";
    check("directory identity differs");
    fixture.plan.anchor.identity = fixture.identity(fixture.anchor);
    const yamlEntry = fixture.plan.anchor.projection.yaml;
    const yamlPackage = fixture.plan.donor.packages.yaml;
    if (!yamlEntry || !yamlPackage) {
      throw new Error("Fixture yaml projection missing");
    }
    yamlEntry.target = "changed-preimage";
    check("Projection preimage differs");
    fixture.plan.anchor.projection = fixture.projection(fixture.modules);
    const packagePath = join(yamlPackage, "package.json");
    const packageBytes = readFileSync(packagePath);
    writeFileSync(packagePath, '{"name":"yaml","version":"0.0.0"}');
    check("prerequisite command failed");
    writeFileSync(packagePath, packageBytes);
    const packageModules = join(yamlPackage, "..");
    symlinkSync(fixture.canonical, join(packageModules, "borrowed-workspace"));
    check("escapes the isolated installation");
    rmSync(join(packageModules, "borrowed-workspace"));
    const nestedModules = join(yamlPackage, "node_modules");
    mkdirSync(nestedModules);
    symlinkSync(fixture.canonical, join(nestedModules, "borrowed-workspace"));
    check("escapes the isolated installation");
    rmSync(nestedModules, { recursive: true });
    fixture.plan.donor.packages.yaml = fixture.canonical;
    check("Qualified package path differs");
  });

  itRecovery.each(["unchanged", "unknown"])(
    "retains both projection directories after an %s exchange outcome",
    (state) => {
      const fixture = recoveryFixture();
      const original = fixture.projection(fixture.modules);
      const mv = resolveCommand("mv");
      fixture.write(
        "mv",
        state === "unchanged"
          ? "#!/bin/sh\nexit 7\n"
          : `#!/bin/sh\n"${mv}" "$6" "$6.displaced"\nexit 7\n`,
        fixture.bin,
      );
      chmodSync(join(fixture.bin, "mv"), 0o755);
      const result = fixture.run();
      expect(result.status, result.stdout + result.stderr).not.toBe(0);
      const receipt = JSON.parse(result.stdout.trim().split("\n").at(-1)!);
      expect(receipt.state).toBe(state);
      expect(result.stderr).toContain("do not retry");
      expect(existsSync(receipt.stage)).toBe(true);
      expect(
        fixture.projection(
          state === "unchanged" ? fixture.modules : `${fixture.modules}.displaced`,
        ),
      ).toEqual(original);
    },
  );

  itPosix(
    "sources anchor dependencies from the environment tooling root without changing canonical",
    () => {
      const fixture = makeToolingRootFixture();
      const canonicalHead = fixture.git(fixture.canonical, ["rev-parse", "HEAD"]).stdout;
      fixture.git(fixture.canonical, [
        "config",
        "openclaw.pr.toolingRoot",
        join(fixture.root, "invalid-config-root"),
      ]);
      const { anchor, result } = materializeAnchor(fixture, {
        ...fixture.env,
        OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
      });
      expect(result.stderr).toContain(`scripts/pr tooling root: ${fixture.tooling}`);
      expect(result.stderr).toContain("running wrapper code materialized from");
      expect(realpathSync(join(anchor, "node_modules/tsx"))).toBe(
        realpathSync(join(fixture.tooling, "node_modules/tsx")),
      );
      expect(fixture.git(fixture.canonical, ["rev-parse", "HEAD"]).stdout).toBe(canonicalHead);
      expect(realpathSync(join(fixture.canonical, "node_modules/tsx"))).toBe(fixture.stale);
      expect(result.stderr).not.toContain("Refreshing scripts/pr tooling root");
    },
  );

  function makeFrozenDependencyFixture({
    oldHelper = false,
    dispatchBody,
  }: { oldHelper?: boolean; dispatchBody?: string } = {}) {
    const base = makeToolingRootFixture({ dispatchBody });
    const env: typeof base.env & { NODE_OPTIONS?: string } = base.env;
    env.NODE_OPTIONS = mockDependencyInstallCapacity(base.root);
    const fixture = { ...base, env };
    fixture.git(fixture.canonical, ["checkout", "main"]);
    const helper = "scripts/pr-lib/materialize-dependencies.mjs";
    const materializerCalls = join(fixture.root, "materializer-calls");
    if (oldHelper) {
      const source = readScript(helper).replace(
        "    assertDependencyTarget(target, process.argv[3]);\n",
        "",
      );
      fixture.write(
        helper,
        `import * as fixtureFs from "node:fs";
import * as fixturePath from "node:path";
import { DatabaseSync as FixtureDatabase } from "node:sqlite";
import { withDependencyCacheLock as fixtureWithCacheLock } from "./cache-lifetime.mjs";
const fixtureEntry = fixturePath.dirname(process.argv[2]);
const fixtureLedger = fixturePath.join(fixturePath.dirname(fixtureEntry), "lifetime.sqlite");
let fixtureHolds = 0;
if (fixtureFs.existsSync(fixtureLedger)) {
  fixtureWithCacheLock(fixturePath.dirname(fixtureEntry), () => {
    const db = new FixtureDatabase(fixtureLedger, { readOnly: true });
    try { fixtureHolds = db.prepare("SELECT count(*) AS count FROM holds WHERE entry_key = ?").get(fixturePath.basename(fixtureEntry)).count; }
    finally { db.close(); }
  });
}
fixtureFs.appendFileSync(${JSON.stringify(materializerCalls)}, JSON.stringify({ source: process.argv[2], destination: process.argv[3], holds: fixtureHolds }) + "\\n");
${source}`,
      );
    }
    const markdownManifest = "packages/markdown-core/package.json";
    mkdirSync(join(fixture.canonical, "packages/markdown-core"), { recursive: true });
    fixture.write(markdownManifest, readScript(markdownManifest));
    const inventory = "scripts/pr-lib/wrapper-components.txt";
    fixture.write(
      inventory,
      `${readScript(join(fixture.canonical, inventory))}${markdownManifest}\n`,
    );
    fixture.commit([markdownManifest, inventory, ...(oldHelper ? [helper] : [])], true);
    fixture.git(fixture.canonical, ["fetch", "origin", "main"]);
    fixture.git(fixture.canonical, ["checkout", "parked"]);
    const calls = join(fixture.root, "frozen-install-calls");
    writeFileSync(join(fixture.stale, "package.json"), '{"name":"tsx","version":"99.0.0"}');
    const expected = realpathSync(join(fixture.tooling, "node_modules/tsx"));
    rmSync(join(fixture.tooling, "node_modules/tsx"));
    symlinkSync(fixture.stale, join(fixture.tooling, "node_modules/tsx"), "dir");
    fixture.write(
      "pnpm",
      `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + "\\n");
const root = args[1];
if (root === ${JSON.stringify(fixture.tooling)}) process.exit(0);
if (process.env.PR_TEST_INSTALL_GIT) {
  const result = spawnSync("git", ["--version"], { stdio: "inherit", env: { ...process.env, PR_TEST_GIT_PHASE: "install-child" } });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
fs.cpSync(fs.realpathSync(${JSON.stringify(join(fixture.tooling, "node_modules"))}), path.join(root, "node_modules"), { recursive: true });
fs.unlinkSync(path.join(root, "node_modules/tsx"));
fs.symlinkSync(${JSON.stringify(expected)}, path.join(root, "node_modules/tsx"), "dir");
const workspaceModules = path.join(root, "packages/markdown-core/node_modules");
fs.mkdirSync(workspaceModules, { recursive: true });
for (const name of Object.keys(${JSON.stringify(JSON.parse(readScript("packages/markdown-core/package.json")).dependencies)})) {
  if (name !== "micromark" && !name.startsWith("mdast-") && !name.startsWith("micromark-")) continue;
  const target = path.join(root, "node_modules/.workspace", name);
  fs.cpSync(fs.realpathSync(path.join(${JSON.stringify(fixture.tooling)}, "packages/markdown-core/node_modules", name)), target, { recursive: true });
  fs.symlinkSync(path.relative(workspaceModules, target), path.join(workspaceModules, name), "dir");
}
if (process.env.PR_TEST_INSTALL_GATE) {
  console.log("frozen install ready");
  const fd = fs.openSync(process.env.PR_TEST_INSTALL_GATE, "r");
  fs.readSync(fd, Buffer.alloc(1), 0, 1, null);
  fs.closeSync(fd);
}
`,
      fixture.bin,
    );
    return { ...fixture, calls, expected, materializerCalls };
  }

  function privateToolingDonor(fixture: ReturnType<typeof makeFrozenDependencyFixture>) {
    const cache = join(fixture.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
    const donorEntry = join(cache, "a".repeat(64));
    withDependencyCacheLock(cache, () => {});
    mkdirSync(donorEntry, { mode: 0o700 });
    renameSync(join(fixture.tooling, "node_modules"), join(donorEntry, "node_modules"));
    rmSync(join(donorEntry, "node_modules/tsx"));
    symlinkSync(fixture.expected, join(donorEntry, "node_modules/tsx"), "dir");
    symlinkSync(join(donorEntry, "node_modules"), join(fixture.tooling, "node_modules"), "dir");
    return donorEntry;
  }

  itPosix.each(["install", "hold", "settle"])(
    "recovers the next scripts/pr invocation after SIGKILL during %s",
    (phase) => {
      const fixture = makeFrozenDependencyFixture();
      const cache = join(fixture.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
      let anchor;
      if (phase === "install") {
        const installer = join(fixture.bin, "pnpm");
        writeFileSync(
          installer,
          `${readScript(installer)}
const anchor = fs.readdirSync(${JSON.stringify(fixture.root)}).find(name => name.startsWith("openclaw-pr-anchor-v3."));
if (!anchor) throw new Error("Missing actual wrapper anchor");
const creator = Number(anchor.split(".")[1]);
process.kill(creator, "SIGKILL");
if (process.ppid !== creator) process.kill(process.ppid, "SIGKILL");
process.kill(process.pid, "SIGKILL");
`,
        );
        const killed = fixture.run({ OPENCLAW_PR_TOOLING_ROOT: fixture.tooling });
        expect(killed.signal, killed.stdout + killed.stderr).toBe("SIGKILL");
        const anchors = matchingEntries(fixture.root, "openclaw-pr-anchor-v3.");
        expect(anchors).toHaveLength(1);
        anchor = join(fixture.root, anchors[0]!);
        expect(readdirSync(cache).filter((name) => name.startsWith("install-"))).toHaveLength(1);
      } else {
        ({ anchor } = materializeAnchor(fixture, {
          ...fixture.env,
          OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
        }));
        expect(prCacheEntries(cache)).toHaveLength(1);
        expect(readPrCacheState(join(cache, prCacheEntries(cache)[0]!)).anchors).toEqual([anchor]);
      }
      fixture.git(fixture.canonical, ["checkout", "main"]);
      if (phase === "settle") {
        const preload = join(fixture.root, "interrupt-settlement.cjs");
        writeFileSync(
          preload,
          `
const { existsSync } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function(sql) {
  if (sql === "COMMIT" && !existsSync(${JSON.stringify(anchor)})) {
    process.kill(process.ppid, "SIGKILL");
    process.kill(process.pid, "SIGKILL");
  }
  return exec.call(this, sql);
};
`,
        );
        const killed = runWrapper(fixture, ["unknown-command"], "canonical", {
          env: {
            ...fixture.env,
            NODE_OPTIONS: `${fixture.env.NODE_OPTIONS} --require ${JSON.stringify(preload)}`,
          },
        });
        expect(killed.signal, killed.stdout + killed.stderr).toBe("SIGKILL");
        expect(existsSync(anchor)).toBe(false);
        expect(existsSync(join(cache, ".metadata-lock"))).toBe(true);
      }
      const resumed = runWrapper(fixture, ["unknown-command"], "canonical", { env: fixture.env });
      expect(resumed.status, resumed.stdout + resumed.stderr).toBe(2);
      expect(resumed.stderr).not.toContain("dependency cache cleanup failed");
      expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
      expect(prCacheEntries(cache)).toHaveLength(phase === "install" ? 0 : 1);
      for (const key of prCacheEntries(cache)) {
        expect(readPrCacheState(join(cache, key))).toEqual({
          registered: true,
          settled: true,
          anchors: [],
        });
      }
      expect(
        readdirSync(cache).some((name) =>
          /^(?:install-|retired-|lifetime-|\.metadata-lock)/.test(name),
        ),
      ).toBe(false);
    },
  );

  itPosix(
    "keeps a live package reader after its creator exits, then releases its finished hold",
    async ({ signal }) => {
      const fixture = makeFrozenDependencyFixture();
      const env = { ...fixture.env, OPENCLAW_PR_GIT: resolveCommand("git") };
      const node = requireNodeTool("node");
      const sourceOnly = "cache-pressure.txt";
      const prepare = (index: number) => {
        fixture.git(fixture.canonical, ["checkout", "main"]);
        fixture.write(sourceOnly, String(index));
        fixture.commit([sourceOnly], true);
        const revision = fixture.gitText(["rev-parse", "HEAD"]);
        expect(fixture.gitText(["rev-parse", "refs/remotes/origin/main"])).toBe(revision);
        const archive = join(fixture.root, `creator-${index}.tar`);
        fixture.git(fixture.canonical, [
          "archive",
          "--format=tar",
          `--output=${archive}`,
          revision,
        ]);
        return { archive, revision };
      };
      const creatorSource = `
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
const [root, archive, revision, retain, prefix] = process.argv.slice(1);
const anchor = realpathSync(mkdtempSync(join(root, prefix + process.pid + ".")));
const extract = spawnSync("tar", ["-xf", archive, "-C", anchor], { encoding: "utf8" });
if (extract.status !== 0) throw new Error(extract.stderr);
const fd = openSync(anchor, "r");
const stdio = ["pipe", "pipe", "pipe", "ignore", "ignore", "ignore", "ignore", "ignore", "ignore", fd];
const owner = join(anchor, "scripts/pr-lib/materialize-dependencies.mjs");
const bootstrap = readFileSync(join(anchor, "scripts/pr"), "utf8").split("<<'EOF_TOOLING'\\n")[1].split("\\nEOF_TOOLING")[0];
const installed = spawnSync(process.execPath, [
  "--input-type=module", "-", owner, process.cwd(), join(anchor, "node_modules"), revision,
  join(anchor, "scripts/pr-lib/cache-lifetime.mjs"), revision, join(anchor, "scripts/pr-lib/cache-lifetime.mjs"), "bash", "-p", join(anchor, "scripts/pr-lib/export-tree.sh"),
], { input: bootstrap, encoding: "utf8", stdio });
if (installed.status !== 0) throw new Error(installed.stderr);
const receiptPrefix = "Using frozen scripts/pr dependency installation: ";
const installation = installed.stderr.split(String.fromCharCode(10)).find(line => line.startsWith(receiptPrefix))?.slice(receiptPrefix.length);
if (!installation) throw new Error("Actual frozen installation receipt is missing");
if (retain === "yes") {
  const reader = spawn(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(`
import { readFileSync, readSync } from "node:fs";
const path = process.argv[1];
console.log("cache-reader=" + JSON.stringify({ event: "ready", pid: process.pid, path }));
const command = Buffer.alloc(1);
while (readSync(0, command, 0, 1, null) > 0) {
  if (command.toString() === "q") break;
  if (command.toString() === "r") {
    console.log("cache-reader=" + JSON.stringify({ event: "read", value: readFileSync(path, "utf8") }));
  }
}
`)}, join(anchor, "node_modules/micromark/package.json")], { stdio: [3, 1, 2] });
  reader.unref();
} else {
  const retired = spawnSync(process.execPath, [join(anchor, "scripts/pr-lib/materialized-anchor.mjs"), "retire-created", anchor], { encoding: "utf8", stdio });
  if (retired.status !== 0) throw new Error(retired.stderr);
  console.log(JSON.stringify({ anchor, installation }));
}
closeSync(fd);
`;
      const creatorArgs = (index: number, retain: string) => {
        const { archive, revision } = prepare(index);
        return [
          "--input-type=module",
          "-e",
          creatorSource,
          fixture.root,
          archive,
          revision,
          retain,
          ANCHOR_PREFIX,
        ];
      };
      const materialize = (index: number) => {
        const result = runCommand(node, creatorArgs(index, "no"), env, fixture.canonical);
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout);
      };
      const release = (args: string[]) => {
        const result = runCommand(
          node,
          [join(process.cwd(), "scripts/pr-lib/dependency-hold-release.mjs"), ...args],
          env,
        );
        expect(result.status, result.stderr).toBe(0);
        return result.stdout;
      };
      const creator = spawn(node, creatorArgs(0, "yes"), {
        cwd: fixture.canonical,
        env,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      });
      const exited = once(creator, "exit");
      const closed = once(creator, "close");
      const control = creator.stdio[3];
      if (!control || !("write" in control) || !creator.stdout || !creator.stderr) {
        throw new Error("Creator fixture pipes were not created");
      }
      const ready = createDeferred<{ pid: number; path: string }>();
      const read = createDeferred<string>();
      let output = "",
        errors = "";
      creator.stderr.on("data", (data) => {
        errors += data;
      });
      creator.stdout.on("data", (data) => {
        output += data;
        let newline;
        while ((newline = output.indexOf("\n")) >= 0) {
          const line = output.slice(0, newline);
          output = output.slice(newline + 1);
          if (!line.startsWith("cache-reader=")) {
            continue;
          }
          const value = JSON.parse(line.slice("cache-reader=".length));
          if (value.event === "ready") {
            ready.resolve(value);
          }
          if (value.event === "read") {
            read.resolve(value.value);
          }
        }
      });
      try {
        const reader = await withinTest(
          awaitGateBeforeSettlement(ready.promise, closed, "Package reader did not start"),
          signal,
        );
        expect((await withinTest(exited, signal))[0], errors).toBe(0);
        expect(() => process.kill(reader.pid, 0)).not.toThrow();
        const original = readScript(reader.path);
        const pressureEntries = new Set<string>();
        for (let index = 1; index <= 5; index++) {
          const retired = materialize(index);
          expect(existsSync(retired.anchor)).toBe(false);
          expect(existsSync(retired.installation)).toBe(true);
          expect(readPrCacheState(retired.installation)).toEqual({
            registered: true,
            settled: true,
            anchors: [],
          });
          pressureEntries.add(retired.installation);
        }
        expect(pressureEntries.size).toBe(5);
        expect(jsonLines(fixture.calls)).toHaveLength(6);
        expect(() => process.kill(reader.pid, 0)).not.toThrow();
        control.write("r");
        expect(
          await withinTest(
            awaitGateBeforeSettlement(
              read.promise,
              closed,
              "Live package reader lost its projection",
            ),
            signal,
          ),
        ).toBe(original);
        const anchor = realpathSync(dirname(dirname(dirname(reader.path))));
        const packagePath = realpathSync(reader.path);
        const live = JSON.parse(release(["--dry-run"]));
        expect(live.blocked).toMatchObject([
          { path: anchor, blockers: ["process-references"], evidence: { creator: "gone" } },
        ]);
        const key = live.blocked[0].holds[0].key;
        const installation = join(live.cache, key);
        control.end("q");
        await withinTest(closed, signal);
        const bytes = release(["--dry-run"]);
        const plan = JSON.parse(bytes);
        expect(plan.anchors).toMatchObject([{ path: anchor }]);
        expect(plan.blocked).toEqual([]);
        const args = sealPrDependencyPlan(fixture.root, bytes);
        expect(JSON.parse(release(args))).toMatchObject({ state: "released", settled: [key] });
        expect(existsSync(anchor)).toBe(false);
        expect(existsSync(installation)).toBe(true);
        expect(readScript(packagePath)).toBe(original);
        expect(readPrCacheState(installation)).toEqual({
          registered: true,
          settled: true,
          anchors: [],
        });
        expect(JSON.parse(release(args)).state).toBe("already-released");
        materialize(6);
        expect(existsSync(installation)).toBe(false);
      } finally {
        if (!control.writableEnded) {
          control.end("q");
        }
        await closed;
      }
    },
  );

  itPosix(
    "settles dependency holds on the next invocation after a closed reader signals the creator",
    () => {
      const fixture = makeFrozenDependencyFixture();
      const wrapper = join(fixture.linked, "scripts/pr");
      const shell = `"$0" unknown-command 2>&1 | true; echo "\${PIPESTATUS[0]}"`;
      const result = runCommand("/bin/bash", ["-c", shell, wrapper], fixture.env, fixture.linked);
      expect(result.stdout.trim()).toBe("141");
      collectFinishedDependencies(fixture);
      const cache = join(fixture.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
      const state = readPrCacheState(join(cache, prCacheEntries(cache)[0]!));
      expect(state).toMatchObject({ anchors: [], settled: true });
    },
  );

  itPosix(
    "reuses an older frozen install through collection and supervised dispatch at low capacity",
    () => {
      const fixture = makeFrozenDependencyFixture({
        dispatchBody: 'printf "frozen reuse dispatch\\n";',
      });
      const { calls } = fixture;
      const before = fixture.gitText(["rev-parse", "HEAD"], fixture.tooling);
      const cache = join(fixture.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
      let entry = "";
      let requested: ReturnType<typeof identity> | undefined;
      const newer: string[] = [];
      const retired: string[] = [];
      for (let run = 0; run < 2; run++) {
        const result =
          run === 0
            ? fixture.run({ OPENCLAW_PR_TOOLING_ROOT: fixture.tooling })
            : runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
                env: {
                  ...fixture.env,
                  NODE_OPTIONS: mockDependencyInstallCapacity(fixture.root, 0),
                },
              });
        expect(result.status, result.stdout + result.stderr).toBe(run === 0 ? 2 : 0);
        expect(result.stderr).toContain("running wrapper code materialized from");
        const installMessages = result.stderr
          .split("\n")
          .filter((line) => line.startsWith("Installing frozen scripts/pr dependencies for "));
        expect(installMessages).toHaveLength(run === 0 ? 1 : 0);
        if (run === 0) {
          expect(installMessages[0]).toMatch(
            /key scope: full-tree, (?:runtime-mismatch|audit-inputs-changed)\)\.$/,
          );
        }
        expect(result.stdout).not.toContain("key scope:");
        if (run === 0) {
          entry = prCacheEntries(cache)[0]!;
          requested = identity(join(cache, entry));
          for (let index = 1; index <= 4; index++) {
            newer.push(createSettledPrCacheEntry(cache, index.toString(16).padStart(64, "0")));
          }
          withDependencyCacheLock(cache, () => {
            const db = new DatabaseSync(join(cache, "lifetime.sqlite"));
            try {
              for (let index = 0; index < 4; index++) {
                const path = join(cache, `retired-${index}`);
                mkdirSync(path, { mode: 0o700 });
                retired.push(path);
                const stat = identity(path);
                db.prepare(
                  "INSERT INTO dependency_transitions VALUES (?, ?, 'retire', NULL, NULL, NULL, ?, ?, ?, ?)",
                ).run(
                  path,
                  (100 + index).toString(16).padStart(64, "0"),
                  stat.dev!,
                  stat.ino!,
                  stat.uid!,
                  stat.mode!,
                );
              }
            } finally {
              db.close();
            }
          });
        } else {
          expect(result.stdout).toContain("frozen reuse dispatch");
          expect(newer.every(existsSync)).toBe(true);
          expect(retired.some(existsSync)).toBe(false);
        }
      }
      expect(jsonLines(calls)).toHaveLength(1);
      expect(identity(join(cache, entry))).toEqual(requested);
      expect(realpathSync(join(cache, entry, "node_modules/tsx"))).toBe(fixture.expected);
      expect(existsSync(join(cache, entry, "packages/markdown-core/package.json"))).toBe(true);
      expect(
        lstatSync(join(cache, entry, "node_modules/mdast-util-from-markdown"), {
          throwIfNoEntry: false,
        }),
      ).toBeUndefined();
      expect(jsonLines(calls)[0].slice(2)).toEqual([
        "install",
        "--frozen-lockfile",
        "--prefer-offline",
      ]);
      expect(fixture.gitText(["rev-parse", "HEAD"], fixture.tooling)).toBe(before);
      expect(realpathSync(join(fixture.tooling, "node_modules/tsx"))).toBe(fixture.stale);
    },
  );

  itPosix(
    "shares one frozen install across source revisions with independent anchor lifetimes",
    () => {
      const fixture = makeFrozenDependencyFixture();
      const guard = delegatingGitFixture(fixture.root, {
        ...fixture.env,
        PR_TEST_INSTALL_GIT: "1",
      });
      fixture.git(fixture.canonical, ["checkout", "main"]);
      const sourceOnly = "source-only.txt";
      const auditPath = "scripts/pr-lib/dependency-inputs.json";
      fixture.write(sourceOnly, "first source revision\n");
      fixture.commit([sourceOnly]);
      const rows = fixture.gitText(["ls-tree", "-r", "-z", "HEAD"]).split("\0").filter(Boolean);
      const inputs = rows.filter((row) => {
        const name = row.slice(row.indexOf("\t") + 1);
        return name !== sourceOnly && name !== auditPath;
      });
      const node = requireNodeTool("node");
      const runtime = runCommand(
        node,
        [
          "-p",
          "JSON.stringify({ platform: process.platform, arch: process.arch, modules: process.versions.modules })",
        ],
        fixture.env,
      );
      expect(runtime.status, runtime.stderr).toBe(0);
      fixture.write(
        auditPath,
        JSON.stringify({
          files: inputs.map((row) => row.slice(row.indexOf("\t") + 1)),
          directories: [],
          presence: ["scripts"],
          runtime: JSON.parse(runtime.stdout),
          manifestMetadata: {
            "package.json": {
              blob: fixture.gitText(["rev-parse", "HEAD:package.json"]),
              field: "testCommands",
            },
          },
          auditSha256: createHash("sha256").update(inputs.join("\0")).digest("hex"),
        }),
      );
      fixture.commit([auditPath], true);
      fixture.git(fixture.canonical, ["fetch", "origin", "main"]);

      const createdRun = (anchor: string, args: string[], input?: string) => {
        return runWithPrAnchor(anchor, args, {
          cwd: fixture.canonical,
          env: guard.env,
          input,
          runtime: node,
        });
      };

      const materialize = (revision: string, installScope?: string) => {
        const anchor = realpathSync(
          mkdtempSync(join(fixture.root, `openclaw-pr-anchor-v3.${process.pid}.`)),
        );
        const archive = join(fixture.root, "shared-source.tar");
        fixture.git(fixture.canonical, [
          "archive",
          "--format=tar",
          `--output=${archive}`,
          revision,
        ]);
        const extraction = runCommand("tar", ["-xf", archive, "-C", anchor], fixture.env);
        expect(extraction.status, extraction.stderr).toBe(0);
        rmSync(archive);
        const owner = join(anchor, "scripts/pr-lib/materialize-dependencies.mjs");
        expect(readScript(owner)).toBe(
          fixture.git(fixture.canonical, [
            "show",
            `${revision}:scripts/pr-lib/materialize-dependencies.mjs`,
          ]).stdout,
        );
        const bootstrap = readScript(join(anchor, "scripts/pr"))
          .split("<<'EOF_TOOLING'\n")[1]!
          .split("\nEOF_TOOLING")[0]!;
        const result = createdRun(
          anchor,
          [
            "--input-type=module",
            "-",
            owner,
            fixture.canonical,
            join(anchor, "node_modules"),
            revision,
            join(anchor, "scripts/pr-lib/cache-lifetime.mjs"),
            revision,
            join(anchor, "scripts/pr-lib/cache-lifetime.mjs"),
            "bash",
            "-p",
            join(anchor, "scripts/pr-lib/export-tree.sh"),
          ],
          bootstrap,
        );
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(result.stderr).toContain("Using frozen scripts/pr dependency installation:");
        expect(
          result.stderr
            .split("\n")
            .filter((line) => line.startsWith("Installing frozen scripts/pr dependencies for ")),
        ).toEqual(
          installScope
            ? [
                `Installing frozen scripts/pr dependencies for ${revision} (key scope: ${installScope}).`,
              ]
            : [],
        );
        expect(result.stdout).not.toContain("key scope:");
        return anchor;
      };
      const firstRevision = fixture.gitText(["rev-parse", "HEAD"]);
      const first = materialize(firstRevision, "audited-inputs");
      const cache = join(fixture.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
      const entries = prCacheEntries(cache);
      expect(entries).toHaveLength(1);
      const installation = realpathSync(join(cache, entries[0]!));
      const publish = (name: string, contents: string) => {
        fixture.write(name, contents);
        fixture.commit([name], true);
        fixture.git(fixture.canonical, ["fetch", "origin", "main"]);
        return fixture.gitText(["rev-parse", "HEAD"]);
      };
      const secondRevision = publish(sourceOnly, "second source revision\n");
      expect(secondRevision).not.toBe(firstRevision);
      expect(fixture.gitText(["rev-parse", `${secondRevision}^{tree}`])).not.toBe(
        fixture.gitText(["rev-parse", `${firstRevision}^{tree}`]),
      );
      for (const name of [auditPath, "package.json", "packages/markdown-core/package.json"]) {
        expect(fixture.gitText(["rev-parse", `${secondRevision}:${name}`])).toBe(
          fixture.gitText(["rev-parse", `${firstRevision}:${name}`]),
        );
      }
      const second = materialize(secondRevision);
      expect(prCacheEntries(cache)).toEqual(entries);
      expect(jsonLines(fixture.calls)).toHaveLength(1);
      expect(readScript(guard.calls)).toContain("install-child --version\n");
      const consumers = () => readPrCacheState(installation).anchors;
      expect(consumers()).toEqual([first, second].toSorted());
      const usableProjection = (anchor: string) => {
        const projected = join(anchor, "node_modules/micromark");
        expect(realpathSync(projected)).toBe(
          join(installation, "node_modules/.workspace/micromark"),
        );
        const manifest = JSON.parse(
          readScript(join(anchor, "packages/markdown-core/package.json")),
        );
        expect(JSON.parse(readScript(join(projected, "package.json"))).version).toBe(
          manifest.dependencies.micromark,
        );
        expect(consumers()).toContain(anchor);
      };
      usableProjection(first);
      usableProjection(second);
      const retire = (anchor: string) => {
        const result = createdRun(anchor, [
          join(anchor, "scripts/pr-lib/materialized-anchor.mjs"),
          "retire-created",
          anchor,
        ]);
        expect(result.status, result.stderr).toBe(0);
        expect(existsSync(anchor)).toBe(false);
      };
      const canReadLocalBlobs =
        runCommand(guard.selected, ["--no-lazy-fetch", "--version"], guard.env).status === 0;
      const fallback = "full-tree, audit-inputs-changed";
      const installCount = canReadLocalBlobs ? 2 : 3;
      const manifest = JSON.parse(fixture.gitText(["show", "HEAD:package.json"]));
      manifest.scripts.test = "node --test updated.test.mjs";
      const changed = materialize(
        publish("package.json", `${JSON.stringify(manifest, null, 2)}\n`),
        canReadLocalBlobs ? "audited-inputs" : fallback,
      );
      const next = materialize(
        publish(sourceOnly, "another source change\n"),
        canReadLocalBlobs ? undefined : fallback,
      );
      expect(prCacheEntries(cache)).toHaveLength(installCount);
      expect(consumers()).toEqual([first, second].toSorted());
      retire(changed);
      retire(next);
      utimesSync(installation, new Date(0), new Date(0));
      retire(first);
      expect(consumers()).toEqual([second]);
      expect(readPrCacheState(installation).settled).toBe(false);
      for (let index = 0; index < 5; index++) {
        createSettledPrCacheEntry(cache, String(index).repeat(64));
      }
      const sweep = () => {
        const retired = withDependencyCacheLock(cache, (lock) =>
          collectUnusedDependencyCaches(lock),
        );
        for (const entry of retired) {
          rmSync(entry, { recursive: true });
        }
      };
      sweep();
      usableProjection(second);
      expect(consumers()).toEqual([second]);
      retire(second);
      expect(consumers()).toEqual([]);
      expect(readPrCacheState(installation).settled).toBe(true);
      sweep();
      expect(existsSync(installation)).toBe(false);
      expect(jsonLines(fixture.calls)).toHaveLength(installCount);
    },
  );

  itPosix("restores and holds a precommit stage through a fresh deferred wrapper", () => {
    const fixture = makeFrozenDependencyFixture({
      dispatchBody: `
node --input-type=module - "$script_parent_dir/.." "$script_parent_dir/pr-lib/cache-lifetime.mjs" <<'EOF_RESTORED_HOLD'
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
const { dependencyCacheRoot, withDependencyCacheLock } = await import(pathToFileURL(process.argv[3]).href);
const cache = dependencyCacheRoot();
const held = withDependencyCacheLock(cache, () => {
  const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
  try { return db.prepare("SELECT entry_key FROM holds WHERE anchor_path = ?").all(resolve(process.argv[2])); }
  finally { db.close(); }
});
console.log("restored-hold=" + JSON.stringify(held));
EOF_RESTORED_HOLD
`,
    });
    const env = { ...fixture.env, OPENCLAW_PR_TOOLING_ROOT: fixture.tooling };
    const first = runWrapper(fixture, ["ci-dispatch", "123"], "linked", { env });
    expect(first.status, first.stdout + first.stderr).toBe(0);
    collectFinishedDependencies(fixture);
    const cache = join(realpathSync(fixture.env.HOME), ".cache/openclaw/pr-dependencies/v3");
    const keys = prCacheEntries(cache);
    expect(keys).toHaveLength(1);
    const [key] = keys;
    if (!key) throw new Error("Fixture did not publish its installation");
    const entry = join(cache, key);
    const prepared = runCommand(
      requireNodeTool("node"),
      [
        join(process.cwd(), "scripts/pr-lib/dependency-cache-retire.mjs"),
        "--dry-run",
        "--key",
        key,
      ],
      fixture.env,
    );
    expect(prepared.status, prepared.stderr).toBe(0);
    const plan = JSON.parse(prepared.stdout);
    const locator = structuredClone(plan);
    for (const identity of [locator.cacheIdentity, locator.ledgerIdentity, locator.installation]) {
      identity.dev = "0";
    }
    const stage = join(
      cache,
      "operator-retired-" +
        createHash("sha256").update(JSON.stringify(locator)).digest("base64url"),
    );
    renameSync(entry, stage);
    const before = lstatSync(stage, { bigint: true });
    const resumed = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
      env: { ...env, OPENCLAW_PR_DEFER_CACHE_COLLECTION: "1" },
    });
    expect(resumed.status, resumed.stdout + resumed.stderr).toBe(0);
    const receipt = resumed.stdout.split("\n").find((line) => line.startsWith("restored-hold="));
    if (!receipt) throw new Error("Fresh wrapper did not report its native hold");
    expect(JSON.parse(receipt.slice("restored-hold=".length))).toEqual([{ entry_key: key }]);
    expect(lstatSync(entry, { bigint: true }).ino).toBe(before.ino);
    expect(existsSync(stage)).toBe(false);
    expect(jsonLines(fixture.calls)).toHaveLength(1);
    const db = new DatabaseSync(join(cache, "lifetime.sqlite"), { readOnly: true });
    try {
      expect(
        Number(db.prepare("SELECT last_used FROM installations WHERE key = ?").get(key)?.last_used),
      ).toBeGreaterThan(plan.lastUsed);
    } finally {
      db.close();
    }
    collectFinishedDependencies(fixture);
    expect(readPrCacheState(entry)).toEqual({ registered: true, settled: true, anchors: [] });
  });

  itPosix("guards an older selected helper before private-cache donor projection", () => {
    const fixture = makeFrozenDependencyFixture({ oldHelper: true });
    const rejected = "scripts/pr-lib/cache-lifetime.mjs";
    const marker = join(fixture.root, "rejected-parent-helper-ran");
    fixture.write(
      rejected,
      `import { writeFileSync as markRejectedParent } from "node:fs";\nmarkRejectedParent(${JSON.stringify(marker)}, "ran");\n${readScript(join(fixture.linked, rejected))}`,
      fixture.linked,
    );
    fixture.commit([rejected], false, fixture.linked);
    const donorEntry = privateToolingDonor(fixture);
    const oldOwner = join(fixture.root, "old-owner");
    mkdirSync(join(oldOwner, "packages/markdown-core"), { recursive: true });
    const oldSource = fixture.gitText([
      "show",
      "refs/remotes/origin/main:scripts/pr-lib/materialize-dependencies.mjs",
    ]);
    writeFileSync(join(oldOwner, "materialize-dependencies.mjs"), oldSource);
    for (const name of ["cache-lifetime.mjs", "cache-lifetime-process.py"]) {
      cpSync(join("scripts/pr-lib", name), join(oldOwner, name));
    }
    for (const manifest of ["package.json", "packages/markdown-core/package.json"]) {
      writeFileSync(
        join(oldOwner, manifest),
        fixture.gitText(["show", `refs/remotes/origin/main:${manifest}`]),
      );
    }
    const counterfactual = runCommand(
      requireNodeTool("node"),
      [
        join(oldOwner, "materialize-dependencies.mjs"),
        join(fixture.tooling, "node_modules"),
        join(oldOwner, "node_modules"),
      ],
      fixture.env,
    );
    expect(counterfactual.status, counterfactual.stderr).toBe(0);
    expect(realpathSync(join(oldOwner, "node_modules/tsx"))).toBe(fixture.expected);
    const previousCalls = readFileSync(fixture.materializerCalls, "utf8").trim().split("\n").length;
    const result = fixture.run({ OPENCLAW_PR_TOOLING_ROOT: fixture.tooling });
    expect(result.status, result.stdout + result.stderr).toBe(2);
    collectFinishedDependencies(fixture);
    expect(jsonLines(fixture.calls)).toHaveLength(1);
    const invocations = readFileSync(fixture.materializerCalls, "utf8")
      .trim()
      .split("\n")
      .slice(previousCalls)
      .map((line) => JSON.parse(line) as { source: string; destination: string; holds: number });
    expect(invocations.some((call) => call.source === join(fixture.tooling, "node_modules"))).toBe(
      false,
    );
    const projected = invocations.filter(
      (call) =>
        call.destination.endsWith("/node_modules") &&
        /\/[a-f0-9]{64}\/node_modules$/.test(call.source),
    );
    expect(projected.length).toBeGreaterThan(0);
    expect(projected.every((call) => call.holds > 0)).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
    expect(readPrCacheState(donorEntry).anchors).toEqual([]);
  });

  itPosix.each([false, true])(
    "reuses held private dependencies through supervised dispatch (older helper: %s)",
    (oldHelper) => {
      const fixture = makeFrozenDependencyFixture({
        oldHelper,
        dispatchBody: `
test -z "\${OPENCLAW_PR_ANCHOR_CREATOR_PID:-}\${OPENCLAW_PR_ANCHOR_FD:-}" || return
if { : <&9; } 2>/dev/null; then return 8; fi
test "\${OPENCLAW_PR_LOCK_SUPERVISOR_PID:-}" = "$PPID" || return
node --input-type=module - "$script_parent_dir/../node_modules" "$script_parent_dir/pr-lib/cache-lifetime.mjs" <<'EOF_HELD_PROJECTION'
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
const { withDependencyCacheLock } = await import(pathToFileURL(process.argv[3]).href);
const modules = realpathSync(process.argv[2]);
const require = createRequire(join(modules, "projection-check.cjs"));
const yaml = require("yaml");
const packagePath = realpathSync(join(modules, "yaml"));
const entry = dirname(dirname(packagePath));
const anchor = dirname(modules);
const { DatabaseSync } = require("node:sqlite");
const matchingHolds = withDependencyCacheLock(dirname(entry), () => {
  const db = new DatabaseSync(join(dirname(entry), "lifetime.sqlite"), { readOnly: true });
  try { return db.prepare("SELECT anchor_path FROM holds WHERE entry_key = ? AND anchor_path = ?").all(require("node:path").basename(entry), anchor); }
  finally { db.close(); }
});
console.log("supervised-projection=" + JSON.stringify({ anchor, entry, matchingHolds: matchingHolds.length, usable: yaml.parse("held: true").held }));
EOF_HELD_PROJECTION
`,
      });
      const donorEntry = privateToolingDonor(fixture);
      const yaml = join(donorEntry, "node_modules/yaml");
      const packagePath = realpathSync(yaml);
      rmSync(yaml);
      cpSync(packagePath, yaml, { recursive: true });
      const result = runWrapper(fixture, ["ci-dispatch", "123"], "linked", {
        env: { ...fixture.env, OPENCLAW_PR_TOOLING_ROOT: fixture.tooling },
      });
      expect(result.status, result.stdout + result.stderr).toBe(0);
      collectFinishedDependencies(fixture);
      const line = result.stdout
        .split("\n")
        .find((value) => value.startsWith("supervised-projection="));
      expect(line).toBeDefined();
      const receipt = JSON.parse(line!.slice("supervised-projection=".length));
      expect(receipt.usable).toBe(true);
      expect(receipt.matchingHolds).toBe(1);
      expect(receipt.entry).not.toBe(donorEntry);
      expect(jsonLines(fixture.calls)).toHaveLength(1);
      expect(existsSync(receipt.anchor)).toBe(false);
      expect(readPrCacheState(receipt.entry).anchors).toEqual([]);
      expect(readPrCacheState(receipt.entry).settled).toBe(true);
      expect(readPrCacheState(donorEntry).anchors).toEqual([]);
      expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
      expect(
        fixture.gitText([
          "for-each-ref",
          "--format=%(refname)",
          "refs/openclaw/pr-operation-locks/123",
        ]),
      ).toBe("");
    },
  );

  itPosix(
    "normalizes symlinked temporary and cache roots through frozen fallback and retirement",
    () => {
      const fixture = makeFrozenDependencyFixture();
      const temporaryAlias = join(fixture.root, "temporary-alias");
      symlinkSync(fixture.root, temporaryAlias, "dir");
      const cacheOwner = join(fixture.root, "cache-owner");
      mkdirSync(cacheOwner, { mode: 0o700 });
      symlinkSync(cacheOwner, join(fixture.env.HOME!, ".cache"), "dir");
      for (let run = 0; run < 2; run++) {
        const result = fixture.run({
          OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
          TMPDIR: temporaryAlias,
        });
        expect(result.status, result.stdout + result.stderr).toBe(2);
        collectFinishedDependencies(fixture);
        expect(result.stderr).toContain("running wrapper code materialized from");
        expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
      }
      expect(jsonLines(fixture.calls)).toHaveLength(1);
      const cache = join(cacheOwner, "openclaw/pr-dependencies/v3");
      const entries = prCacheEntries(cache);
      expect(entries).toHaveLength(1);
      expect(readPrCacheState(join(cache, entries[0]!)).anchors).toEqual([]);
      expect(readPrCacheState(join(cache, entries[0]!)).settled).toBe(true);
    },
  );

  itPosix("publishes one complete dependency installation when creators overlap", async () => {
    const fixture = makeFrozenDependencyFixture({ oldHelper: true });
    const start = (name: string) => {
      const gate = join(fixture.root, `install-gate-${name}`);
      expect(runCommand("mkfifo", [gate], fixture.env).status).toBe(0);
      const child = spawn(join(fixture.linked, "scripts/pr"), ["unknown-command"], {
        cwd: fixture.linked,
        env: {
          ...fixture.env,
          OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
          PR_TEST_INSTALL_GATE: gate,
        },
        stdio: "pipe",
      });
      let stderr = "";
      child.stderr.on("data", (data) => {
        stderr += data;
      });
      const ready = new Promise<void>((accept, reject) => {
        child.stdout.on("data", (data) => {
          if (String(data).includes("frozen install ready")) {
            accept();
          }
        });
        child.on("exit", (code) => reject(new Error(`Installer exited ${code}: ${stderr}`)));
      });
      return { child, gate, ready, result: once(child, "exit"), errors: () => stderr };
    };
    const creators = [start("first"), start("second")];
    try {
      await Promise.all(creators.map((creator) => creator.ready));
      await Promise.all(creators.map((creator) => writeFile(creator.gate, "x")));
      for (const creator of creators) {
        const code = (await creator.result)[0];
        expect(code, creator.errors()).toBe(2);
        expect(creator.errors()).toContain("running wrapper code materialized from");
      }
      const cache = join(fixture.env.HOME!, ".cache/openclaw/pr-dependencies/v3");
      collectFinishedDependencies(fixture);
      expect(prCacheEntries(cache)).toHaveLength(1);
      expect(readdirSync(cache).toSorted()).toEqual(
        ["lifetime.sqlite", ...prCacheEntries(cache)].toSorted(),
      );
      expect(jsonLines(fixture.calls)).toHaveLength(2);
      expect(realpathSync(join(cache, prCacheEntries(cache)[0]!, "node_modules/tsx"))).toBe(
        fixture.expected,
      );
      expect(matchingEntries(fixture.root, "openclaw-pr-anchor-v3.")).toEqual([]);
      expect(readPrCacheState(join(cache, prCacheEntries(cache)[0]!)).anchors).toEqual([]);
      expect(readPrCacheState(join(cache, prCacheEntries(cache)[0]!)).settled).toBe(true);
      const previousCalls = existsSync(fixture.materializerCalls)
        ? jsonLines(fixture.materializerCalls).length
        : 0;
      const consumer = fixture.run({ OPENCLAW_PR_TOOLING_ROOT: fixture.tooling });
      expect(consumer.status, consumer.stdout + consumer.stderr).toBe(2);
      collectFinishedDependencies(fixture);
      expect(consumer.stderr).toContain("running wrapper code materialized from");
      expect(jsonLines(fixture.calls)).toHaveLength(2);
      expect(prCacheEntries(cache)).toHaveLength(1);
      expect(readdirSync(cache).toSorted()).toEqual(
        ["lifetime.sqlite", ...prCacheEntries(cache)].toSorted(),
      );
      const projections = jsonLines(fixture.materializerCalls)
        .slice(previousCalls)
        .filter(
          (call: { source: string; destination: string }) =>
            call.destination.endsWith("/node_modules") &&
            /\/[a-f0-9]{64}\/node_modules$/.test(call.source),
        );
      expect(projections.length).toBeGreaterThan(0);
      for (const call of projections) {
        expect(call.holds).toBeGreaterThan(0);
        const anchor = join(call.destination, "..");
        expect(existsSync(anchor)).toBe(false);
        expect(readPrCacheState(join(cache, prCacheEntries(cache)[0]!)).anchors).not.toContain(
          anchor,
        );
      }
    } finally {
      for (const creator of creators) {
        if (creator.child.exitCode === null) {
          creator.child.kill();
        }
      }
    }
  });

  itPosix.each(["changed manifest", "extra hook"])(
    "refuses unverified frozen install source (%s) before package hooks",
    (fault) => {
      const fixture = makeFrozenDependencyFixture();
      writeExecutable(
        join(fixture.bin, "bash"),
        `#!/bin/sh
case "\${2-}:\${6-}" in
  */export-tree.sh:*/install-*)
    '${resolveCommand("bash")}' "$@" || exit
    ${fault === "changed manifest" ? "printf 'changed manifest' > \"$6/package.json\"" : 'touch "$6/.pnpmfile.cjs"'} ;;
  *) exec '${resolveCommand("bash")}' "$@" ;;
esac
`,
      );
      const result = fixture.run({
        OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
      });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(
        fault === "changed manifest"
          ? "Frozen install source differs: package.json"
          : "Unexpected frozen install source: .pnpmfile.cjs",
      );
      expect(existsSync(fixture.calls)).toBe(false);
    },
  );

  itPosix.each(["sparse", "unrelated", "subdirectory"])(
    "refuses an unsafe %s tooling root without installation",
    (condition) => {
      const fixture = makeToolingRootFixture();
      let root = fixture.tooling;
      rmSync(join(fixture.tooling, "node_modules/tsx"));
      symlinkSync(fixture.stale, join(fixture.tooling, "node_modules/tsx"), "dir");
      if (condition === "sparse") {
        fixture.git(root, ["config", "core.sparseCheckout", "true"]);
      }
      if (condition === "unrelated") {
        fixture.git(root, ["remote", "set-url", "origin", "https://github.com/other/repo.git"]);
      }
      if (condition === "subdirectory") {
        root = join(root, "scripts");
      }
      const installed = join(fixture.root, "installed");
      fixture.write("pnpm", `#!/bin/sh\ntouch '${installed}'\nexit 1\n`, fixture.bin);
      const result = fixture.run({ OPENCLAW_PR_TOOLING_ROOT: root });
      expect(result.status, result.stdout + result.stderr).toBe(1);
      expect(result.stderr).toContain(root);
      expect(result.stderr).toContain("full Git work tree of this repository");
      expect(existsSync(installed)).toBe(false);
      expect(result.stderr).not.toContain("running wrapper code materialized from");
    },
  );

  itPosix("does not install dependencies when the materialization destination is invalid", () => {
    const fixture = makeToolingRootFixture();
    writeExecutable(
      join(fixture.bin, "node"),
      `#!/bin/sh
if [ "$1" = --input-type=module ] && [ "$2" = - ] && [ "\${5##*/}" = node_modules ]; then
  printf 'not a directory\\n' > "$5"
fi
exec "$OPENCLAW_TEST_NODE" "$@"
`,
    );
    const installed = join(fixture.root, "installed");
    fixture.write("pnpm", `#!/bin/sh\ntouch '${installed}'\nexit 1\n`, fixture.bin);
    const result = fixture.run({
      OPENCLAW_PR_TOOLING_ROOT: fixture.tooling,
      OPENCLAW_TEST_NODE: requireNodeTool("node"),
    });
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stderr).toMatch(
      /Dependency materialization failed in [^\r\n]+\/node_modules: PR dependency projection is not an owned physical directory/u,
    );
    expect(existsSync(installed)).toBe(false);
  });
});
