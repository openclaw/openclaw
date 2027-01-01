import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { bundledModuleRegions } from "../../scripts/lib/bundled-module-regions.mjs";
import { listDirectoryTreeStrict } from "../infra/directory-walk.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import type { LegacyStateMigrationPlan } from "../infra/state-migrations.types.js";
import { CONTROL_PLANE_UPDATE_SENTINEL_META_ENV } from "../infra/update-control-plane-sentinel.js";
import { getUpdateRun } from "../infra/update-run-ledger.js";
import { writePersistedInstalledPluginIndex } from "../plugins/installed-plugin-index-store-write.js";
import { createIndex } from "../plugins/manifest-registry-installed.test-helpers.js";
import { seedLegacyAgentFixture } from "../state/openclaw-agent-db.test-support.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { claimOpenClawStateOwnership } from "../state/openclaw-state-ownership-operations.js";
import { resolveTestNodeExecPath } from "../test-utils/node-process.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import { writeFixtureJson } from "./cli-fixtures.test-support.js";
import { formatCliProcessFailure, runCliProcessChild } from "./cli-process-child.test-helpers.js";
import { updateExecutorNativeEntrypoints } from "./update-cli/update-command-executor-native-runtime.test-support.js";

const tempDirs = useStateDatabaseTempDirs();
const blockedStep = { outcome: "deferred", refusal: { code: "blocked-by-prior-refusal" } };
const clearedChildEnv = Object.fromEntries(
  (
    "ALL_PROXY FORCE_COLOR HTTP_PROXY HTTPS_PROXY NODE_ENV NODE_OPTIONS " +
    "OPENCLAW_DEBUG_PROXY_ENABLED OPENCLAW_DEBUG_PROXY_REQUIRE OPENCLAW_SUPERVISOR_MODE " +
    "VITEST VITEST_POOL_ID VITEST_WORKER_ID all_proxy http_proxy https_proxy"
  )
    .split(" ")
    .map((key) => [key, undefined]),
);

async function writeFixture(filename: string, contents: string | object) {
  await fs.mkdir(path.dirname(filename), { recursive: true });
  await fs.writeFile(filename, typeof contents === "string" ? contents : JSON.stringify(contents));
}

async function createStateFixture(prefix: string, config = "{}\n", stateName = "state") {
  const root = tempDirs.make(prefix);
  const configPath = path.join(root, "config", "openclaw.json");
  const stateDir = path.join(root, stateName);
  await fs.mkdir(stateDir, { recursive: true });
  await writeFixture(configPath, config);
  return { root, configPath, stateDir };
}

function runMigrationPlan(
  root: string,
  stateDir = path.join(root, "state"),
  extra: string[] = [],
  env: NodeJS.ProcessEnv = {},
) {
  return runUpdateProcess(
    root,
    [
      "update",
      "migration-plan",
      "--snapshot-home",
      root,
      "--snapshot-config",
      path.join(root, "config", "openclaw.json"),
      "--snapshot-state",
      stateDir,
      ...extra,
      "--json",
    ],
    env,
  );
}

async function createPrivateTempEnv(root: string) {
  const cache = path.join(root, "cache");
  const temporary = path.join(root, "tmp");
  // A group-writable umask would make the CLI refuse both roots before inspecting the database.
  await fs.mkdir(cache, { mode: 0o700 });
  await fs.mkdir(temporary, { mode: 0o700 });
  return { XDG_CACHE_HOME: cache, TMPDIR: temporary, TEMP: temporary, TMP: temporary };
}

function runPreview(root: string, env: NodeJS.ProcessEnv) {
  return runUpdateProcess(
    root,
    ["--update", "--dry-run", "--no-restart", "--timeout", "1", "--json"],
    env,
  );
}

async function snapshotTree(root: string, includeLogs = false): Promise<string[]> {
  const snapshot: string[] = [];
  const logDirectory = path.join("state", "logs");
  for (const { relativePath, dirent } of await listDirectoryTreeStrict(root)) {
    if (
      !includeLogs &&
      ((relativePath === logDirectory && dirent.isDirectory()) ||
        (path.dirname(relativePath) === logDirectory &&
          dirent.isFile() &&
          /^openclaw-\d{4}-\d{2}-\d{2}\.log$/u.test(dirent.name)))
    ) {
      continue;
    }
    const absolutePath = path.join(root, relativePath);
    if (dirent.isDirectory()) {
      snapshot.push(`d ${relativePath}`);
    } else if (dirent.isSymbolicLink()) {
      snapshot.push(`l ${relativePath} ${await fs.readlink(absolutePath)}`);
    } else {
      snapshot.push(
        `f ${relativePath} ${createHash("sha256")
          .update(await fs.readFile(absolutePath))
          .digest("hex")}`,
      );
    }
  }
  return snapshot;
}

function runUpdateProcess(
  root: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
  preload?: string,
  nodeExecutable?: string,
) {
  return runCliProcessChild({
    nodeExecutable,
    nodeArgs: [...(preload ? ["--import", preload] : []), path.resolve("openclaw.mjs"), ...args],
    env: {
      ...process.env,
      ...clearedChildEnv,
      HOME: root,
      USERPROFILE: root,
      NODE_DISABLE_COMPILE_CACHE: "1",
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      NO_COLOR: "1",
      OPENCLAW_CONFIG_PATH: path.join(root, "config", "openclaw.json"),
      OPENCLAW_HIDE_BANNER: "1",
      OPENCLAW_HOME: root,
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_STATE_DIR: path.join(root, "state"),
      ...env,
    },
    maxBuffer: 4 * 1024 * 1024,
    timeoutMs: 60_000,
  });
}

async function expectUnrecordedPreview(root: string, before: string[]): Promise<void> {
  expect(await snapshotTree(root, true)).toEqual(before);

  const status = await runUpdateProcess(root, ["update", "status", "--timeout", "1", "--json"]);
  expect(status.code, status.stderr).toBe(0);
  const { activeRun, lastRun } = JSON.parse(status.stdout);
  expect([activeRun, lastRun]).toEqual([undefined, undefined]);
  expect(await snapshotTree(root, true)).toEqual(before);
}

async function expectImmutableRefusal(
  root: string,
  before: string[],
  result: Awaited<ReturnType<typeof runUpdateProcess>>,
  ...messages: RegExp[]
) {
  expect(result.signal).toBeNull();
  expect(result.code).not.toBe(0);
  for (const message of messages) {
    expect(`${result.stdout}\n${result.stderr}`).toMatch(message);
  }
  expect(await snapshotTree(root)).toEqual(before);
}

describe("update process state", () => {
  it("completes startup plugin maintenance on a fresh default configuration", async () => {
    const { root } = await createStateFixture("openclaw-startup-plugin-maintenance-");
    const result = await runUpdateProcess(root, [
      "update",
      "plugins",
      "--json",
      "--channel",
      "stable",
      "--timeout",
      "5",
    ]);
    const failure = formatCliProcessFailure({ reason: "startup plugin maintenance", ...result });
    expect(result, failure).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({ status: "ok", changed: false });
  });

  it("keeps registry timeout status byte-identical, including file logs", async () => {
    const { root } = await createStateFixture(
      "openclaw-status-timeout-",
      JSON.stringify({ update: { channel: "stable" } }),
    );
    let requests = 0;
    await using registry = http.createServer(() => {
      requests += 1;
    });
    registry.listen(0, "127.0.0.1");
    await once(registry, "listening");
    const { port } = registry.address() as AddressInfo;
    const args = ["update", "status", "--timeout", "8", "--json"];
    const before = await snapshotTree(root, true);
    const status = await runUpdateProcess(root, args, {
      // Stable also checks release tags in a Git checkout. Keep this timeout test on loopback.
      GIT_ALLOW_PROTOCOL: "",
      GIT_NO_LAZY_FETCH: "1",
      npm_config_registry: `http://127.0.0.1:${port}/`,
    });
    registry.closeAllConnections();
    expect(status.code, status.stderr).toBe(0);
    expect(requests).toBe(1);
    const { activeRun, lastRun, update } = JSON.parse(status.stdout);
    expect([activeRun, lastRun]).toEqual([undefined, undefined]);
    expect(update.registry.error).toContain("TimeoutError: request timed out");
    expect(await snapshotTree(root, true)).toEqual(before);
  });

  it("allows cleanup after an admitted updater dies without finishing its ledger", async () => {
    const root = tempDirs.make("openclaw-cleanup-orphan-");
    const configPath = path.join(root, "config", "openclaw.json");
    const env = {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      OPENCLAW_HOME: root,
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_STATE_DIR: path.join(root, "state"),
    };
    await writeFixture(configPath, { gateway: { mode: "local" } });
    const entry = path.join(root, "admit.mjs");
    const admissionModule = resolveRuntimeWorkerUrl(updateExecutorNativeEntrypoints.commandRun);
    await fs.writeFile(
      entry,
      `import { admitUpdateCommandRun } from ${JSON.stringify(admissionModule.href)};
const run = await admitUpdateCommandRun({ env: process.env, opts: { dryRun: true }, root: ${JSON.stringify(path.resolve("."))} });
process.stdout.write(JSON.stringify({ runId: run.runId }) + "\\n");
process.stdin.resume();
`,
    );
    const admitted = await runCliProcessChild({
      nodeArgs: [
        ...(admissionModule.pathname.endsWith(".ts")
          ? ["--import", path.resolve("scripts/tsx.mjs")]
          : []),
        entry,
      ],
      env,
      interact: async (child) => {
        await once(child.stdout, "data");
        child.kill("SIGKILL");
      },
    });
    expect(admitted.signal, formatCliProcessFailure({ reason: "updater death", ...admitted })).toBe(
      "SIGKILL",
    );
    const { runId } = JSON.parse(admitted.stdout) as { runId: string };
    expect(getUpdateRun(runId, { env })).toMatchObject({ status: "running", finishedAtMs: null });

    const cleanup = await runUpdateProcess(root, ["update", "cleanup", "--yes", "--json"]);

    expect(JSON.parse(cleanup.stdout)).toMatchObject({
      status: "complete",
      artifacts: [],
      totals: { removedFiles: 0 },
    });
    expect(cleanup.code, cleanup.stderr).toBe(0);
    expect(getUpdateRun(runId, { env })).toMatchObject({ status: "running", finishedAtMs: null });
  });

  it.each([true, false])(
    "keeps cleanup preview/refusal byte-identical (dryRun=%s)",
    async (dryRun) => {
      const root = tempDirs.make("openclaw-cleanup-process-");
      const config = path.join(root, "config", "openclaw.json");
      const runs = path.join(root, "state", "session-sqlite-migration-runs");
      const tempEnv = await createPrivateTempEnv(root);
      const logs = tempDirs.make("openclaw-cleanup-logs-");
      const loggingPreload = path.join(logs, "logging.mjs");
      await fs.writeFile(
        loggingPreload,
        `if (!process.versions.bun) await import(${JSON.stringify(pathToFileURL(path.resolve("scripts/tsx.mjs")).href)});
const { setLoggerOverride } = await import(${JSON.stringify(pathToFileURL(path.resolve("src/logging/logger.ts")).href)});
setLoggerOverride({ file: ${JSON.stringify(path.join(logs, "openclaw.log"))} });
`,
      );
      await fs.mkdir(runs, { recursive: true });
      await writeFixture(config, "{ invalid-config");
      await fs.writeFile(path.join(runs, "unknown.json"), "{ invalid-manifest");
      const before = await snapshotTree(root);
      const result = await runUpdateProcess(
        root,
        dryRun ? ["update", "--json", "--dry-run", "cleanup"] : ["update", "cleanup", "--json"],
        tempEnv,
        loggingPreload,
      );
      expect(result.code, result.stderr).toBe(dryRun ? 0 : 1);
      expect(JSON.parse(result.stdout)).toMatchObject({ status: dryRun ? "preview" : "refused" });
      expect(await snapshotTree(root)).toEqual(before);
    },
  );

  it("resolves bridge manifests only for installable bundled plugins during startup maintenance", async () => {
    const { root, stateDir } = await createStateFixture(
      "openclaw-plugin-maintenance-bridges-",
      JSON.stringify({ plugins: { enabled: false } }),
    );
    const index = createIndex(path.join(root, "previous-install"));
    await writePersistedInstalledPluginIndex(
      {
        ...index,
        plugins: index.plugins.flatMap((record) => [
          record,
          { ...record, origin: "bundled", pluginId: "qqbot" },
        ]),
      },
      { stateDir },
    );

    const result = await runUpdateProcess(
      root,
      ["update", "plugins", "--channel", "stable", "--timeout", "5", "--json"],
      { OPENCLAW_PLUGIN_LIFECYCLE_TRACE: "1" },
    );
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "ok",
      changed: false,
      npm: { outcomes: [] },
    });
    expect(result.stderr, result.stderr).toMatch(
      /phase="manifest registry"[^\n]* includeDisabled=true pluginIdCount=1 indexPluginCount=2/u,
    );
  });

  it("keeps installer implementations out of fresh startup plugin maintenance", async () => {
    const { root } = await createStateFixture("openclaw-plugin-maintenance-imports-");
    const maintenance = "src/update/plugins.ts";
    const owners = [
      maintenance,
      "src/plugins/install-npm.ts",
      "src/plugins/clawhub.ts",
      "src/plugins/git-install.ts",
      "src/plugins/marketplace.ts",
    ];
    const dist = await fs.realpath(path.resolve("dist"));
    const chunks: Record<string, string[]> = {};
    for (const entry of await fs.readdir(dist, { withFileTypes: true })) {
      if (!entry.isFile() || !/\.m?js$/u.test(entry.name)) {
        continue;
      }
      const filename = path.join(dist, entry.name);
      const source = await fs.readFile(filename, "utf8");
      const regions = new Set(Array.from(bundledModuleRegions(source), ([, owner]) => owner));
      const present = owners.filter((owner) => regions.has(owner));
      if (present.length) {
        chunks[pathToFileURL(filename).href] = present;
      }
    }
    expect(new Set(Object.values(chunks).flat())).toEqual(new Set(owners));
    const observations = path.join(root, "loads.jsonl");
    const preload = path.join(root, "observe.mjs");
    await fs.writeFile(
      preload,
      [
        'import { registerHooks } from "node:module";',
        'import { appendFileSync } from "node:fs";',
        "const chunks = " + JSON.stringify(chunks) + ";",
        "registerHooks({ load(url, context, nextLoad) {",
        "  const result = nextLoad(url, context);",
        "  if (chunks[url]) appendFileSync(" +
          JSON.stringify(observations) +
          ', JSON.stringify(chunks[url]) + "\\n");',
        "  return result;",
        "} });",
      ].join("\n"),
    );
    const result = await runUpdateProcess(
      root,
      ["update", "plugins", "--channel", "stable", "--timeout", "5", "--json"],
      { NODE_OPTIONS: "--import=" + pathToFileURL(preload).href },
      undefined,
      resolveTestNodeExecPath(),
    );
    expect(
      result,
      formatCliProcessFailure({ reason: "plugin maintenance imports", ...result }),
    ).toMatchObject({ code: 0, signal: null });
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "ok",
      changed: false,
      npm: { outcomes: [] },
    });
    const loaded = (await fs.readFile(observations, "utf8"))
      .trim()
      .split("\n")
      .flatMap((line) => JSON.parse(line) as string[]);
    expect(new Set(loaded)).toEqual(new Set([maintenance]));
  });

  it.each([
    { initialized: false, json: false },
    { initialized: false, json: true },
    { initialized: true, json: false },
    { initialized: true, json: true },
    { initialized: true, json: false, channel: "stable" },
    { initialized: true, json: true, channel: "stable" },
  ])(
    "keeps malformed previews artifact-free (DB=$initialized, JSON=$json, channel=$channel)",
    async ({ initialized, json, channel }) => {
      const { root, configPath, stateDir } = await createStateFixture(
        "openclaw-update-malformed-",
        "{ definitely-not-json\n",
      );
      const tempEnv = await createPrivateTempEnv(root);
      if (initialized) {
        openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } });
        await closeOpenClawStateDatabaseAsync();
      }
      const preload = path.join(root, "observe.mjs");
      await fs.writeFile(
        preload,
        `import { channel } from "node:diagnostics_channel";
channel("openclaw.database.statement").subscribe(() => process.stderr.write("DATABASE_INSPECTION\\n"));
// The launcher probes SQLite capabilities in memory before loading configuration.
channel("sqlite.db.query").subscribe(({ database }) => {
  if (database.location()) process.stderr.write("DATABASE_INSPECTION\\n");
});
`,
      );
      const before = await snapshotTree(root, true);
      const result = await runUpdateProcess(
        root,
        [
          "update",
          "--dry-run",
          "--no-restart",
          "--timeout",
          "1",
          ...(json ? ["--json"] : []),
          ...(channel ? ["--channel", channel] : []),
        ],
        tempEnv,
        preload,
      );
      expect(result.code, result.stderr).toBe(0);
      let refusal = result.stdout;
      if (json) {
        const preview = JSON.parse(result.stdout);
        expect(preview).toMatchObject({
          dryRun: true,
          runId: expect.any(String),
          actions: expect.arrayContaining([expect.any(String)]),
          failures: expect.arrayContaining([expect.objectContaining({ reason: "invalid-config" })]),
        });
        expect(preview.run).toBeUndefined();
        refusal = preview.notes.find((note: string) => note.startsWith("Would refuse update:"));
      } else {
        expect(result.stdout).toContain("Update dry-run");
      }
      expect(refusal).toContain(`Would refuse update: configuration is invalid at ${configPath}.`);
      expect(refusal).toContain(`Fix the syntax error in ${configPath},`);
      expect(result.stderr).not.toContain("DATABASE_INSPECTION");
      for (const artifact of ["update-reports", "logs/support"]) {
        expect(await fs.stat(path.join(stateDir, artifact)).catch(() => undefined)).toBeUndefined();
      }
      if (initialized) {
        await expectUnrecordedPreview(root, before);
      } else {
        expect(await snapshotTree(root, true)).toEqual(before);
      }
    },
  );

  async function seedOfflineStore(stateDir: string, configPath: string, custom: boolean) {
    const offlineStore = custom
      ? path.join(stateDir, "offline", "history.sqlite")
      : path.join(stateDir, "agents", "offline", "agent", "openclaw-agent.sqlite");
    if (custom) {
      await writeFixture(configPath, {
        session: { store: path.join(stateDir, "offline", "history.json") },
      });
    }
    await fs.mkdir(path.dirname(offlineStore), { recursive: true });
    using db = new DatabaseSync(offlineStore);
    if (custom) {
      seedLegacyAgentFixture(db, "main");
      db.exec("PRAGMA journal_mode = WAL; PRAGMA application_id = 817364");
    } else {
      db.exec(
        "PRAGMA journal_mode = WAL; PRAGMA user_version = 1; PRAGMA application_id = 817364; CREATE TABLE witness (value); INSERT INTO witness VALUES (1)",
      );
    }
    return offlineStore;
  }

  it.each(["empty", "native", "custom"])(
    "prints the update plan with unavailable temporary storage for %s state",
    async (layout) => {
      const { root, stateDir, configPath } = await createStateFixture("openclaw-update-no-tmp-");
      const populated = layout !== "empty";
      if (populated) {
        await seedOfflineStore(stateDir, configPath, layout === "custom");
      }
      const before = await snapshotTree(stateDir, true);
      const result = await runPreview(root, {
        TMPDIR: configPath,
        TMP: configPath,
        TEMP: configPath,
      });
      expect(result.code, result.stderr).toBe(0);
      const plan = JSON.parse(result.stdout);
      expect(plan.dryRun).toBe(true);
      const refusals = (plan.notes ?? []).filter((note: string) =>
        note.startsWith("Would refuse update:"),
      );
      if (populated) {
        const variable = process.platform === "win32" ? "TEMP" : "TMPDIR";
        expect(refusals).toContainEqual(expect.stringContaining(configPath));
        expect(refusals).toContainEqual(
          expect.stringContaining(`set ${variable} to a writable filesystem`),
        );
        expect(plan.failures).toContainEqual(
          expect.objectContaining({
            reason: "database-schema-preflight",
            message: expect.stringContaining(configPath),
          }),
        );
      } else {
        expect(refusals).not.toContainEqual(expect.stringContaining(configPath));
      }
      expect(await snapshotTree(stateDir, true)).toEqual(before);
    },
  );

  it("previews the refusal the real update would hit for a malformed agent store", async () => {
    const { root, stateDir } = await createStateFixture("openclaw-update-malformed-agent-");
    const tempEnv = await createPrivateTempEnv(root);
    const beta = path.join(stateDir, "agents", "beta", "agent", "openclaw-agent.sqlite");
    await fs.mkdir(path.dirname(beta), { recursive: true });
    {
      using db = new DatabaseSync(beta);
      db.exec("CREATE TABLE rows (v)");
    }
    const file = await fs.open(beta, "r+");
    await file.write(Buffer.alloc(400, 0xff), 0, 400, 100);
    await file.close();
    const before = await snapshotTree(root, true);
    const result = await runPreview(root, tempEnv);
    expect(result.code, result.stderr).toBe(0);
    const notes: string[] = JSON.parse(result.stdout).notes;
    expect(notes).toContainEqual(
      expect.stringContaining(`Would refuse update: Cannot inspect database ${beta}.`),
    );
    expect(notes.join("\n")).toContain("--session-sqlite-agent beta");
    const ownState = (entries: string[]) => entries.filter((entry) => !/^. \.npm\b/u.test(entry));
    expect(ownState(await snapshotTree(root, true))).toEqual(ownState(before));
  });

  it.each([
    ["update", ["update", "--yes", "--no-restart", "--timeout", "1", "--json"]],
    ["dry-run", ["update", "--dry-run", "--no-restart", "--timeout", "1", "--json"]],
  ])("names a malformed shared state database on %s", async (_name, args) => {
    const { root, stateDir } = await createStateFixture("openclaw-update-malformed-state-");
    const tempEnv = await createPrivateTempEnv(root);
    const state = path.join(stateDir, "state", "openclaw.sqlite");
    await fs.mkdir(path.dirname(state), { recursive: true });
    {
      using db = new DatabaseSync(state);
      db.exec("CREATE TABLE rows (v)");
    }
    const file = await fs.open(state, "r+");
    await file.write(Buffer.alloc(400, 0xff), 0, 400, 100);
    await file.close();
    const before = await snapshotTree(path.dirname(state), true);
    const result = await runUpdateProcess(root, args, tempEnv);
    const output = `${result.stdout}\n${result.stderr}`;
    expect(output, output).toContain(state);
    expect(output).toMatch(/openclaw doctor/u);
    expect(output).toContain("malformed");
    expect(await snapshotTree(path.dirname(state), true)).toEqual(before);
  });

  it("keeps migration-pending config and state immutable during preview", async () => {
    const { root, stateDir } = await createStateFixture(
      "openclaw-update-migration-pending-",
      '{ "heartbeat": { "model": "anthropic/claude-3-5-haiku-20241022", "every": "30m" } }\n',
    );
    const tempEnv = await createPrivateTempEnv(root);
    const legacyStore = path.join(stateDir, "tasks", "runs.sqlite");
    await writeFixture(`${legacyStore}.migrated`, "legacy migration marker\n");
    await writeFixture(`${legacyStore}-wal`, "legacy WAL marker\n");
    const treeBefore = await snapshotTree(root, true);
    const result = await runPreview(root, tempEnv);
    expect(result.code, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      runId: expect.any(String),
      dryRun: true,
    });
    await expectUnrecordedPreview(root, treeBefore);
  });

  it.each(["native", "custom"])("preserves offline WAL for %s stores", async (layout) => {
    const { root, stateDir, configPath } = await createStateFixture("openclaw-update-offline-wal-");
    const tempEnv = await createPrivateTempEnv(root);
    openOpenClawStateDatabase({ env: { ...process.env, OPENCLAW_STATE_DIR: stateDir } });
    await closeOpenClawStateDatabaseAsync();
    const custom = layout === "custom";
    const offlineStore = await seedOfflineStore(stateDir, configPath, custom);
    await fs.mkdir(path.join(stateDir, "agents", "empty"), { recursive: true });
    const observer = path.join(root, "observe-offline-wal.mjs");
    await fs.writeFile(
      observer,
      `import { DatabaseSync } from "node:sqlite";
const prepare = DatabaseSync.prototype.prepare;
DatabaseSync.prototype.prepare = function (sql) {
  const statement = prepare.call(this, sql);
  if (sql === "PRAGMA user_version") {
    const database = this;
    const get = statement.get;
    statement.get = function (...args) {
      const row = get.apply(this, args);
      if (Number(row?.user_version) === ${custom ? 24 : 1}) {
        const identity = prepare.call(database, "PRAGMA application_id");
        try {
          if (identity.get()?.application_id === 817364) {
            process.stderr.write("OFFLINE_WAL_INSPECTED\\n");
          }
        } finally {
          identity[Symbol.dispose]?.();
        }
      }
      return row;
    };
  }
  return statement;
};
`,
    );
    const cacheBefore = await snapshotTree(tempEnv.XDG_CACHE_HOME, true);
    const tempBefore = await snapshotTree(tempEnv.TMPDIR, true);
    const before = await fs.stat(path.dirname(offlineStore), { bigint: true });
    const treeBefore = await snapshotTree(path.dirname(offlineStore), true);
    const result = await runUpdateProcess(
      root,
      ["update", "--dry-run", "--no-restart", "--timeout", "1", "--json"],
      tempEnv,
      observer,
      resolveTestNodeExecPath(),
    );
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).toContain("OFFLINE_WAL_INSPECTED");
    expect(JSON.parse(result.stdout)).toMatchObject({
      runId: expect.any(String),
      dryRun: true,
    });
    expect(JSON.parse(result.stdout).notes ?? []).not.toContainEqual(
      expect.stringMatching(/Would refuse update:.*offline/u),
    );
    expect((await fs.stat(path.dirname(offlineStore), { bigint: true })).ctimeNs).toBe(
      before.ctimeNs,
    );
    expect(await snapshotTree(path.dirname(offlineStore), true)).toEqual(treeBefore);
    expect(await snapshotTree(tempEnv.XDG_CACHE_HOME, true)).toEqual(cacheBefore);
    expect(await snapshotTree(tempEnv.TMPDIR, true)).toEqual(tempBefore);
  });

  it.each([false, true])(
    "describes Doctor migrations but refuses without staged candidate identity (unknownPlugin=%s)",
    async (unknownPlugin) => {
      const { root, stateDir } = await createStateFixture(
        "openclaw-update-migration-plan-",
        unknownPlugin ? '{ "plugins": { "entries": { "candidate": {} } } }\n' : "{}\n",
      );
      const execPath = path.join(stateDir, "exec-approvals.json");
      const tuiPath = path.join(stateDir, "tui", "last-session.json");
      await writeFixture(execPath, {
        version: 1,
        defaults: { security: "allowlist", ask: "on-miss" },
      });
      await writeFixture(tuiPath, {
        terminal: { sessionKey: "agent:main:tui:plan", updatedAt: 1 },
      });
      const before = await snapshotTree(root);

      const result = await runMigrationPlan(root);

      expect(result.code, result.stderr).toBe(1);
      const plan = JSON.parse(result.stdout) as LegacyStateMigrationPlan;
      expect(plan).toMatchObject({
        mutationAllowed: false,
        outcome: "refused",
        refusal: {
          code: "candidate-artifact-digest-required",
          message: expect.stringContaining("`openclaw update` verifies the staged candidate"),
        },
        candidate: {
          root: path.resolve("."),
          version: expect.any(String),
          artifact: {
            outcome: "deferred",
            refusal: { code: "candidate-artifact-digest-required" },
          },
        },
        snapshot: {
          configDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
          stateDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
        },
      });
      const stateDatabase = {
        kind: "sqlite",
        path: path.join(stateDir, "state", "openclaw.sqlite"),
      } as const;
      for (const [id, source] of [
        ["tui-last-session", [{ kind: "path", path: tuiPath }]],
        ["exec-approvals", [{ kind: "path", path: execPath }, stateDatabase]],
      ] as const) {
        expect(plan.steps.find((step) => step.id === id)).toMatchObject({
          outcome: unknownPlugin ? "deferred" : "planned",
          requiredness: "required",
          source,
          target: [stateDatabase],
          ...(unknownPlugin ? { refusal: { code: "blocked-by-prior-refusal" } } : {}),
        });
      }
      expect(plan.steps.findIndex((step) => step.id === "tui-last-session")).toBeLessThan(
        plan.steps.findIndex((step) => step.id === "exec-approvals"),
      );
      expect(plan.steps.find((step) => step.id === "plugin-doctor-state")).toMatchObject(
        blockedStep,
      );
      if (unknownPlugin) {
        const preparationIndex = plan.steps.findIndex(
          (step) => step.id === "plugin-migration-preparation",
        );
        expect(preparationIndex).toBeGreaterThanOrEqual(0);
        expect(plan.steps[preparationIndex]).toMatchObject({
          outcome: "deferred",
          source: expect.arrayContaining([{ kind: "owner", id: "plugin:candidate" }]),
          refusal: { code: "plugin-planning-deferred" },
        });
        for (const step of plan.steps.slice(preparationIndex + 1)) {
          expect(step).toMatchObject(blockedStep);
        }
      }
      expect(await snapshotTree(root)).toEqual(before);
    },
  );

  it("preserves snapshot path bytes and rejects blank snapshot paths", async () => {
    const { root, stateDir } = await createStateFixture(
      "openclaw-update-migration-plan-paths-",
      "{}\n",
      " copied state ",
    );
    await fs.mkdir(path.join(root, "state"));
    const before = await snapshotTree(root);

    const valid = await runMigrationPlan(root, stateDir);
    expect(valid.code, valid.stderr).toBe(1);
    expect(JSON.parse(valid.stdout)).toMatchObject({
      outcome: "refused",
      snapshot: { stateDir },
    });

    const blank = await runMigrationPlan(root, " \t ");
    expect(blank.code).toBe(1);
    expect(blank.stderr).toContain("--snapshot-state must not be blank");
    expect(await snapshotTree(root)).toEqual(before);
  });

  it("refuses configured session stores outside the copied state snapshot", async () => {
    const { root, configPath, stateDir } = await createStateFixture(
      "openclaw-update-migration-plan-session-root-",
    );
    const externalStore = path.join(root, "external", "sessions.json");
    await writeFixture(externalStore, {});

    await writeFixture(configPath, { session: { store: externalStore } });
    const externalBefore = await snapshotTree(root);
    const external = await runMigrationPlan(root);
    expect(external.code, external.stderr).toBe(1);
    const externalPlan = JSON.parse(external.stdout) as LegacyStateMigrationPlan;
    expect(externalPlan).toMatchObject({
      outcome: "refused",
      refusal: { code: "session-target-outside-snapshot" },
    });
    expect(externalPlan.steps[3]).toMatchObject({
      id: "agent-migration-targets",
      source: expect.arrayContaining([{ kind: "path", path: externalStore }]),
      target: [],
      outcome: "deferred",
      refusal: { code: "session-target-outside-snapshot" },
    });
    expect(externalPlan.steps.slice(0, 4).map((step) => step.id)).toEqual([
      "state-schema",
      "retired-core-state",
      "config-machine-state",
      "agent-migration-targets",
    ]);
    for (const step of externalPlan.steps.slice(4)) {
      expect(step).toMatchObject(blockedStep);
    }
    expect(await snapshotTree(root)).toEqual(externalBefore);

    const copiedStore = path.join(stateDir, "sessions.json");
    await writeFixture(copiedStore, {});
    await writeFixture(configPath, { session: { store: copiedStore } });
    const copiedBefore = await snapshotTree(root);
    const copied = await runMigrationPlan(root);
    expect(copied.code, copied.stderr).toBe(1);
    const copiedPlan = JSON.parse(copied.stdout) as LegacyStateMigrationPlan;
    expect(copiedPlan).toMatchObject({
      refusal: { code: "candidate-artifact-digest-required" },
      steps: expect.arrayContaining([expect.objectContaining({ id: "orphan-session-keys" })]),
    });
    expect(externalPlan.steps.map((step) => step.id)).toEqual(
      copiedPlan.steps.map((step) => step.id),
    );
    expect(await snapshotTree(root)).toEqual(copiedBefore);
  });

  it("rejects caller-supplied snapshot identity without touching the copy", async () => {
    const { root } = await createStateFixture("openclaw-update-migration-plan-identity-");
    const before = await snapshotTree(root);

    const result = await runMigrationPlan(root, undefined, [
      "--config-digest",
      "sha256:caller-claim",
    ]);

    expect(result.signal).toBeNull();
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain('does not recognize option "--config-digest"');
    expect(await snapshotTree(root)).toEqual(before);
  });

  it("refuses a copied state path that is not a directory", async () => {
    const { root } = await createStateFixture("openclaw-update-migration-plan-unbound-");
    const stateDir = path.join(root, "copied-state-file");
    await fs.writeFile(stateDir, "not a state directory\n");
    const before = await snapshotTree(root);

    const result = await runMigrationPlan(root, stateDir);

    expect(result.code).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      mutationAllowed: false,
      outcome: "refused",
      refusal: { code: "snapshot-identity-unavailable" },
      snapshot: { configDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u) },
    });
    expect(await snapshotTree(root)).toEqual(before);
  });

  it.each(["update", "repair"])(
    "keeps rejected %s arguments from touching legacy state",
    async (command) => {
      const root = tempDirs.make("openclaw-update-legacy-state-");
      const configPath = path.join(root, "config", "openclaw.json");
      const sessionsDir = path.join(root, "state", "sessions");
      const sessionId = "legacy-会議-session";
      await writeFixture(configPath, { gateway: { mode: "local" } });
      await writeFixture(path.join(sessionsDir, "sessions.json"), {
        "agent:main:discord:direct:user": {
          sessionId,
          sessionFile: path.join(sessionsDir, `${sessionId}.jsonl`),
          updatedAt: 1,
        },
      });
      await writeFixture(path.join(sessionsDir, `${sessionId}.jsonl`), {
        type: "session",
        id: sessionId,
      });
      const before = await snapshotTree(root, true);

      const result = await runUpdateProcess(root, [
        "update",
        ...(command === "repair" ? ["repair"] : []),
        "--timeout",
        "invalid",
        ...(command === "update" ? ["--no-restart"] : []),
        "--json",
      ]);

      expect(result.code, result.stderr).toBe(1);
      expect(result.stderr).toContain("--timeout must be a positive integer");
      expect(await snapshotTree(root, true)).toEqual(before);
    },
  );

  it("keeps an orphaned SQLite journal immutable when a managed handoff is refused", async () => {
    const root = tempDirs.make("openclaw-update-refused-handoff-");
    const configPath = path.join(root, "config", "openclaw.json");
    const stateDir = path.join(root, "state");
    const metaPath = path.join(root, "handoff.json");
    await writeFixture(configPath, { gateway: { mode: "local" } });
    await writeFixture(path.join(stateDir, "state", "openclaw.sqlite-journal"), "orphan journal\n");
    await writeFixture(metaPath, { version: 1, meta: { root: path.join(root, "wrong-install") } });
    const before = await snapshotTree(root);

    const result = await runUpdateProcess(root, ["update", "--no-restart", "--json"], {
      [CONTROL_PLANE_UPDATE_SENTINEL_META_ENV]: metaPath,
    });

    await expectImmutableRefusal(root, before, result, /Managed update handoff root mismatch/iu);
  });

  it.each(["update", "repair", "cleanup"])(
    "fences the mutable %s path before observation or action",
    async (command) => {
      const root = tempDirs.make("openclaw-update-owned-state-");
      const configPath = path.join(root, "config", "openclaw.json");
      const stateDir = path.join(root, "state");
      await writeFixture(configPath, { gateway: { mode: "local" } });
      const externalEnv = {
        ...process.env,
        HOME: root,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_HOME: root,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_SUPERVISOR_MODE: "external",
      };
      claimOpenClawStateOwnership("gateway-supervisor", { env: externalEnv });
      openOpenClawStateDatabase({ env: externalEnv });
      closeOpenClawStateDatabaseForTest();
      const before = await snapshotTree(root);

      const refused = await runUpdateProcess(
        root,
        command === "cleanup"
          ? ["update", "cleanup", "--yes", "--json"]
          : [
              "update",
              ...(command === "repair" ? ["repair"] : ["--no-restart"]),
              "--timeout",
              "1",
              "--json",
            ],
      );

      await expectImmutableRefusal(
        root,
        before,
        refused,
        /gateway-supervisor/u,
        /OPENCLAW_SUPERVISOR_MODE=external/u,
      );
    },
  );
});

it.each([
  { entry: "cli", signal: false, plugin: false },
  { entry: "dedicated", signal: false, plugin: true },
  { entry: "dedicated", signal: true, plugin: true },
])(
  "exits the $entry node worker with held-open stdin (signal=$signal, plugin=$plugin)",
  async (scenario) => {
    const root = tempDirs.make("openclaw-worker-exit-");
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "openclaw.json");
    const marker = path.join(root, "plugin-child-closed");
    const pluginDir = path.join(root, "worker-plugin");
    if (scenario.plugin) {
      await fs.mkdir(pluginDir);
      await writeFixtureJson(path.join(pluginDir, "openclaw.plugin.json"), {
        id: "worker-exit-fixture",
        configSchema: { type: "object", properties: {} },
      });
      await fs.writeFile(
        path.join(pluginDir, "index.cjs"),
        [
          'const { spawn } = require("node:child_process");',
          'const { once } = require("node:events");',
          'const { writeFileSync } = require("node:fs");',
          'module.exports = { id: "worker-exit-fixture", register(api) {',
          '  const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "pipe", "pipe"] });',
          '  const closed = once(child, "close");',
          "  api.lifecycle.onDispose(async () => {",
          "    child.stdin.end();",
          "    await closed;",
          "    writeFileSync(" + JSON.stringify(marker) + ', "closed");',
          "  });",
          "} };",
        ].join("\n"),
      );
    }
    await writeFixtureJson(configPath, {
      nodeHost: { skills: { enabled: false } },
      ...(scenario.plugin
        ? {
            plugins: {
              allow: ["worker-exit-fixture"],
              load: { paths: [path.join(pluginDir, "index.cjs")] },
              slots: { memory: "none" },
            },
          }
        : {}),
    });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      NODE_DISABLE_COMPILE_CACHE: "1",
      OPENCLAW_CONFIG_PATH: configPath,
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
      OPENCLAW_NO_RESPAWN: "1",
      OPENCLAW_STATE_DIR: stateDir,
    };
    delete env.VITEST;
    delete env.VITEST_POOL_ID;
    delete env.VITEST_WORKER_ID;
    const result = await runCliProcessChild({
      nodeArgs: [
        path.resolve(scenario.entry === "cli" ? "openclaw.mjs" : "dist/mac-node-worker.js"),
        "node",
        "worker",
      ],
      env,
      interact: async (child) => {
        let stdout = "";
        let stderr = "";
        child.stderr.on("data", (chunk: string) => {
          stderr += chunk;
        });
        await new Promise<void>((resolve, reject) => {
          const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
            reject(new Error(`worker exited before ready: ${code ?? signal}`));
          };
          const onData = (chunk: string) => {
            stdout += chunk;
            if (stdout.includes('"type":"ready"')) {
              child.stdout.off("data", onData);
              child.off("exit", onExit);
              resolve();
            }
          };
          child.stdout.on("data", onData);
          child.once("exit", onExit);
        });
        if (scenario.signal) {
          child.kill("SIGTERM");
        } else {
          child.stdin.write('{"type":"stop"}\n');
        }
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            reject(
              new Error(
                formatCliProcessFailure({
                  reason: "worker stayed alive after stop while stdin remained open",
                  stdout,
                  stderr,
                }),
              ),
            );
          }, 2_500);
          timer.unref();
          void once(child, "exit").then(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
    });

    expect(result.code).toBe(scenario.signal ? 143 : 0);
    expect(result.signal).toBeNull();
    if (scenario.plugin) {
      expect(await fs.readFile(marker, "utf8")).toBe("closed");
    }
  },
);
