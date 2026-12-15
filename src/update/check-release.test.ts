import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { updateAdmitCommand } from "../cli/update-cli/update-command-admit.js";
import { updateMigrateCommand } from "../cli/update-cli/update-command-migrate.js";
import { updateRunHandler } from "../gateway/server-methods/update-run.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { UpdateCampaignController } from "../infra/update-campaign.js";
import { runCampaignUpdate } from "../infra/update-startup-auto-run.js";
import { mockLinuxMountInfo } from "../plugins/test-helpers/linux-mountinfo.js";
import { defaultRuntime } from "../runtime.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "../state/openclaw-schema-versions.js";
import { preflightStateUpgrade } from "../state/state-upgrade-databases.js";
import { UPGRADE_WORK_PREFIX } from "../state/state-upgrade-receipts.js";
import { checkRelease } from "./check-release.js";
import { runReleaseUpdateCli } from "./cli.js";
import { preflight } from "./preflight.js";
import { prepareUpdate } from "./run.js";

let root: string;
let configPath: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-check-release-"));
  configPath = path.join(root, "openclaw.json");
  for (const name of ["OPENCLAW_STATE_DIR", "OPENCLAW_HOME", "HOME", "USERPROFILE"]) {
    vi.stubEnv(name, root);
  }
  vi.stubEnv("OPENCLAW_CONFIG_PATH", configPath);
  await fs.copyFile("test/fixtures/config-corpus/enabled-only.json", configPath);
  await fs.mkdir(path.join(root, "state"));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

it.each([
  ["DELETE", false],
  ["WAL", false],
  ["WAL", true],
] as const)(
  "checks old-schema state without migrating or changing stored data (%s, legacy config: %s)",
  async (journalMode, legacyConfig) => {
    if (legacyConfig) {
      const heartbeat = { every: "4h" };
      await fs.writeFile(
        configPath,
        JSON.stringify({
          agents: {
            defaults: {
              heartbeat,
              compaction: { memoryFlush: { enabled: true, model: "example/model" } },
            },
            entries: { main: { heartbeat } },
          },
        }),
      );
    }
    const file = path.join(root, "state", "openclaw.sqlite");
    const db = openNodeSqliteDatabase(file);
    db.exec(`PRAGMA journal_mode = ${journalMode}`);
    db.exec("PRAGMA user_version=1");
    db.close();
    const before = await fs.readFile(file);
    const configBefore = await fs.readFile(configPath);
    const filesBefore = listDirectoryTreeStrictSync(root);
    const result = await checkRelease();
    expect(result).toMatchObject({ ok: true });
    expect(result.surfaces).toContainEqual({ plugin: "openai", surface: "manifest" });
    expect(await fs.readFile(file)).toEqual(before);
    expect(await fs.readFile(configPath)).toEqual(configBefore);
    const filesAfter = listDirectoryTreeStrictSync(root);
    if (journalMode === "WAL") {
      expect((await fs.stat(`${file}-wal`)).size).toBe(0);
      expect(
        filesAfter.filter(
          ({ relativePath }) =>
            relativePath !== "state/openclaw.sqlite-wal" &&
            relativePath !== "state/openclaw.sqlite-shm",
        ),
      ).toEqual(filesBefore);
    } else {
      expect(filesAfter).toEqual(filesBefore);
    }
  },
);

it.runIf(process.platform === "linux")(
  "refuses a repair that would replace a mounted config",
  async ({ onTestFinished }) => {
    await fs.writeFile(
      configPath,
      JSON.stringify({ agents: { defaults: { heartbeat: { every: "4h" } } } }),
    );
    const mount = mockLinuxMountInfo([await fs.realpath(configPath)]);
    onTestFinished(() => mount.mockRestore());
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringContaining("single-file mount"),
    });
  },
);

it("accepts a config whose agents section has no entries, like every other config reader", async () => {
  await fs.writeFile(
    configPath,
    JSON.stringify({ agents: { defaults: { model: { primary: "openai/gpt-5.5" } } } }),
  );
  expect(await checkRelease()).toMatchObject({ ok: true });
});

it("admits an unavailable configured plugin path and reports its typed warning", async () => {
  const missing = path.join(root, "missing-plugin");
  await fs.writeFile(configPath, JSON.stringify({ plugins: { load: { paths: [missing] } } }));
  const result = await checkRelease();
  expect(result.ok).toBe(true);
  expect(result.warnings).toContainEqual({
    code: "configured-plugin-path-unavailable",
    message: expect.stringContaining(missing),
  });
});

it.each(["state", "agent"] as const)(
  "refuses a newer %s schema by reading its file directly",
  async (kind) => {
    const dir =
      kind === "state" ? path.join(root, "state") : path.join(root, "agents", "main", "agent");
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, kind === "state" ? "openclaw.sqlite" : "openclaw-agent.sqlite");
    const db = openNodeSqliteDatabase(file);
    db.exec(
      `PRAGMA user_version=${(kind === "state" ? OPENCLAW_STATE_SCHEMA_VERSION : OPENCLAW_AGENT_SCHEMA_VERSION) + 1}`,
    );
    db.close();
    const before = await fs.readFile(file);
    expect(await checkRelease()).toMatchObject({
      ok: false,
      reason: expect.stringContaining(
        kind === "state"
          ? `uses newer schema version ${OPENCLAW_STATE_SCHEMA_VERSION + 1}`
          : "agent-schema-newer",
      ),
    });
    expect(await fs.readFile(file)).toEqual(before);
  },
);

it("refuses with named HOLD across checkRelease, preflightStateUpgrade, and update preflight when a historical upgrade plan is pending (bytes unchanged)", async () => {
  const stateDb = path.join(root, "state", "openclaw.sqlite");
  const db = openNodeSqliteDatabase(stateDb);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("PRAGMA user_version = 39");
  db.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('original');");
  db.close();

  const workDir = path.join(root, `${UPGRADE_WORK_PREFIX}2026.11.10-preflight`);
  await fs.mkdir(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  await fs.writeFile(
    planPath,
    JSON.stringify({
      appVersion: "2026.11.10",
      ops: [{ live: stateDb, next: path.join(workDir, "openclaw.sqlite"), kind: "replace" }],
    }),
  );

  const stateBefore = await fs.readFile(stateDb);
  const planBefore = await fs.readFile(planPath);

  const checkResult = await checkRelease({ env, configPath });
  expect(checkResult).toMatchObject({
    ok: false,
    reason: expect.stringMatching(/HOLD:.*2026\.11\.10/u),
  });

  await expect(preflightStateUpgrade(env, {})).rejects.toThrow(/HOLD:.*2026\.11\.10/u);

  const prefix = path.join(root, "install-prefix");
  await fs.mkdir(prefix, { recursive: true });
  const preflightResult = await preflight({
    target: {
      kind: "package",
      spec: "openclaw@2026.12.1",
      version: "2026.12.1",
      engines: { node: ">=20.0.0" },
    },
    runningRoot: prefix,
    prefix,
    env,
  });
  expect(preflightResult).toMatchObject({
    ok: false,
    reason: "historical-upgrade-plan-hold",
    message: expect.stringMatching(/HOLD:.*2026\.11\.10/u),
  });

  expect(await fs.readFile(stateDb)).toEqual(stateBefore);
  expect(await fs.readFile(planPath)).toEqual(planBefore);
});

it.runIf(
  process.platform !== "win32" && typeof process.getuid === "function" && process.getuid() !== 0,
)(
  "fails closed with named HOLD across checkRelease, preflightStateUpgrade, and update preflight when stateDir parent is not searchable (EACCES)",
  async () => {
    const lockedParent = path.join(root, "locked-parent");
    const lockedStateDir = path.join(lockedParent, "state-root");
    const workDir = path.join(lockedStateDir, `${UPGRADE_WORK_PREFIX}2026.11.10-eacces`);
    await fs.mkdir(workDir, { recursive: true });
    await fs.writeFile(
      path.join(workDir, "plan.json"),
      JSON.stringify({ appVersion: "2026.11.10", ops: [] }),
    );
    const lockedEnv: NodeJS.ProcessEnv = {
      ...env,
      OPENCLAW_STATE_DIR: lockedStateDir,
    };
    const prefix = path.join(root, "install-prefix-eacces");
    await fs.mkdir(prefix, { recursive: true });

    await fs.chmod(lockedParent, 0o000);
    try {
      expect(await checkRelease({ env: lockedEnv, configPath })).toMatchObject({
        ok: false,
        reason: expect.stringMatching(/HOLD:.*Cannot inspect/u),
      });
      await expect(preflightStateUpgrade(lockedEnv, {})).rejects.toThrow(/HOLD:.*Cannot inspect/u);
      expect(
        await preflight({
          target: {
            kind: "package",
            spec: "openclaw@2026.12.1",
            version: "2026.12.1",
            engines: { node: ">=20.0.0" },
          },
          runningRoot: prefix,
          prefix,
          env: lockedEnv,
        }),
      ).toMatchObject({
        ok: false,
        reason: "historical-upgrade-plan-hold",
        message: expect.stringMatching(/HOLD:.*Cannot inspect/u),
      });
    } finally {
      await fs.chmod(lockedParent, 0o700);
    }
  },
);

it("refuses prepareUpdate, inspectUpdateAdmission, and updateMigrateCommand with HOLD before any state write, backup capture, or plugin dispatch", async () => {
  const stateDb = path.join(root, "state", "openclaw.sqlite");
  const db = openNodeSqliteDatabase(stateDb);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("PRAGMA user_version = 39");
  db.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('original');");
  db.close();

  const workDir = path.join(root, `${UPGRADE_WORK_PREFIX}2026.11.10-c3`);
  await fs.mkdir(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  await fs.writeFile(
    planPath,
    JSON.stringify({
      appVersion: "2026.11.10",
      ops: [{ live: stateDb, next: path.join(workDir, "openclaw.sqlite"), kind: "replace" }],
    }),
  );

  const stateBefore = await fs.readFile(stateDb);
  const planBefore = await fs.readFile(planPath);

  // 1. prepareUpdate refuses before acquiring lock, staging, ledger writes, or current() plugin dispatch.
  await expect(
    prepareUpdate({
      runId: "c3-hold-run",
      runningRoot: root,
      runningVersion: "2026.12.1",
      channel: "stable",
      env,
    }),
  ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);

  // 2. openclaw update admit --context (updateAdmitCommand) refuses with named HOLD instead of verdict "admit".
  const prevStateDir = process.env.OPENCLAW_STATE_DIR;
  const prevConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  const prevExitCode = process.exitCode;
  process.env.OPENCLAW_STATE_DIR = root;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  try {
    const contextFile = path.join(root, "admit-context.json");
    await fs.writeFile(
      contextFile,
      JSON.stringify({
        protocol: 1,
        installation: {
          root,
          canonicalRoot: root,
          version: "2026.11.10",
          installKind: "package",
          packageManager: "npm",
        },
        target: {
          spec: "openclaw@2026.12.1",
          version: "2026.12.1",
          source: "registry",
          channel: "stable",
          tag: "2026.12.1",
        },
        request: {
          yes: true,
          noRestart: false,
          acceptCapabilities: false,
          json: true,
          timeoutMs: 30_000,
        },
        run: { id: "c3-admit-run" },
        supervisor: { version: "2026.11.10", host: "test-host", pid: process.pid },
      }),
    );
    const written: unknown[] = [];
    const writeJsonSpy = vi.spyOn(defaultRuntime, "writeJson").mockImplementation((value) => {
      written.push(value);
    });
    try {
      await updateAdmitCommand(contextFile);
    } finally {
      writeJsonSpy.mockRestore();
    }
    expect(process.exitCode).toBe(3);
    expect(written).toHaveLength(1);
    expect(written[0]).toMatchObject({
      verdict: "refuse",
      reasons: expect.arrayContaining([
        expect.objectContaining({
          code: "historical-upgrade-plan-hold",
          message: expect.stringMatching(/HOLD:.*2026\.11\.10/u),
        }),
      ]),
    });

    // 3. openclaw update migrate --backup-root refuses before creating any backup or receipt.
    const backupRoot = path.join(root, "migrate-backup");
    await expect(updateMigrateCommand(backupRoot)).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    await expect(fs.stat(backupRoot)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    process.exitCode = prevExitCode;
    if (prevStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.OPENCLAW_CONFIG_PATH;
    } else {
      process.env.OPENCLAW_CONFIG_PATH = prevConfigPath;
    }
  }

  expect(await fs.readFile(stateDb)).toEqual(stateBefore);
  expect(await fs.readFile(planPath)).toEqual(planBefore);
});

it("refuses runReleaseUpdateCli before saveChannel and runCampaignUpdate before createUpdateRun when a historical plan exists", async () => {
  const stateDb = path.join(root, "state", "openclaw.sqlite");
  const db = openNodeSqliteDatabase(stateDb);
  db.exec("PRAGMA journal_mode = DELETE");
  db.exec("PRAGMA user_version = 39");
  db.exec("CREATE TABLE markers (value TEXT); INSERT INTO markers VALUES ('original');");
  db.close();

  const workDir = path.join(root, `${UPGRADE_WORK_PREFIX}2026.11.10-c4`);
  await fs.mkdir(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  await fs.writeFile(
    planPath,
    JSON.stringify({
      appVersion: "2026.11.10",
      ops: [
        { live: configPath, next: path.join(workDir, "openclaw.json"), kind: "replace" },
        { live: stateDb, next: path.join(workDir, "openclaw.sqlite"), kind: "replace" },
      ],
    }),
  );

  const configBefore = await fs.readFile(configPath);
  const stateBefore = await fs.readFile(stateDb);
  const planBefore = await fs.readFile(planPath);

  const prevStateDir = process.env.OPENCLAW_STATE_DIR;
  const prevConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  process.env.OPENCLAW_STATE_DIR = root;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  try {
    // 1. runReleaseUpdateCli must refuse with HOLD BEFORE saveChannel writes update.channel to openclaw.json.
    await expect(
      runReleaseUpdateCli({
        runningRoot: root,
        channel: "beta",
        tag: "2026.12.1",
        restart: false,
        yes: true,
        json: true,
      }),
    ).rejects.toThrow(/HOLD:.*2026\.11\.10/u);
    expect(await fs.readFile(configPath)).toEqual(configBefore);

    // 2. runCampaignUpdate must refuse with HOLD BEFORE creating any update_runs row or invoking runAuto.
    const campaign = new UpdateCampaignController({
      now: () => Date.now(),
      schedule: () => ({ cancel: () => {} }),
    } as unknown as ConstructorParameters<typeof UpdateCampaignController>[0]);
    campaign.announce({
      target: { kind: "package", version: "2026.12.1" },
      apply: async () => "failed",
      onChange: () => {},
    });
    const runAuto = vi.fn(async () => ({ status: "handoff" as const }));
    const onAttempt = vi.fn();
    const onUpdateRunCreated = vi.fn();
    const logs: string[] = [];
    const result = await runCampaignUpdate({
      channel: "stable",
      mode: "npm",
      version: "2026.12.1",
      tag: "2026.12.1",
      forced: false,
      log: { info: (msg) => logs.push(msg) },
      runAuto,
      canApply: () => true,
      campaign,
      onAttempt,
      onUpdateRunCreated,
    });
    expect(result).toBe("failed");
    expect(runAuto).not.toHaveBeenCalled();
    expect(onAttempt).not.toHaveBeenCalled();
    expect(onUpdateRunCreated).not.toHaveBeenCalled();
    expect(logs.some((msg) => /HOLD:.*2026\.11\.10/u.test(msg))).toBe(true);
    expect(campaign.getState()?.state).not.toBe("applying");
    campaign.clear();
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.OPENCLAW_CONFIG_PATH;
    } else {
      process.env.OPENCLAW_CONFIG_PATH = prevConfigPath;
    }
  }

  expect(await fs.readFile(configPath)).toEqual(configBefore);
  expect(await fs.readFile(stateDb)).toEqual(stateBefore);
  expect(await fs.readFile(planPath)).toEqual(planBefore);
});

it("refuses native update.run RPC with HOLD before readInstallStatus creates or recovers the shared DB", async () => {
  const workDir = path.join(root, `${UPGRADE_WORK_PREFIX}2026.11.10-rpc`);
  await fs.mkdir(workDir, { recursive: true });
  const planPath = path.join(workDir, "plan.json");
  await fs.writeFile(planPath, JSON.stringify({ appVersion: "2026.11.10", ops: [] }));

  const stateDb = path.join(root, "state", "openclaw.sqlite");
  await expect(fs.stat(stateDb)).rejects.toMatchObject({ code: "ENOENT" });

  const prevStateDir = process.env.OPENCLAW_STATE_DIR;
  const prevConfigPath = process.env.OPENCLAW_CONFIG_PATH;
  process.env.OPENCLAW_STATE_DIR = root;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  try {
    const respond = vi.fn();
    await updateRunHandler({
      req: { type: "req", id: "c5-hold", method: "update.run", params: {} },
      params: {},
      client: null,
      isWebchatConnect: () => false,
      respond,
      context: {
        getRuntimeConfig: () => ({}),
      } as unknown as Parameters<typeof updateRunHandler>[0]["context"],
    });
    expect(respond).toHaveBeenCalledOnce();
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(respond.mock.calls[0]?.[1]).toMatchObject({
      runId: null,
      ok: false,
      code: "historical-upgrade-plan-hold",
      message: expect.stringMatching(/HOLD:.*2026\.11\.10/u),
    });
  } finally {
    if (prevStateDir === undefined) {
      delete process.env.OPENCLAW_STATE_DIR;
    } else {
      process.env.OPENCLAW_STATE_DIR = prevStateDir;
    }
    if (prevConfigPath === undefined) {
      delete process.env.OPENCLAW_CONFIG_PATH;
    } else {
      process.env.OPENCLAW_CONFIG_PATH = prevConfigPath;
    }
  }

  // Must remain strictly read-only: no shared DB, WAL, or SHM created.
  await expect(fs.stat(stateDb)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.stat(`${stateDb}-wal`)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(fs.stat(`${stateDb}-shm`)).rejects.toMatchObject({ code: "ENOENT" });
});
