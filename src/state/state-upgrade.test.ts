import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { load as loadSqliteVec } from "sqlite-vec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import { readAdmittedConfigSnapshot } from "../commands/config-preflight-snapshot.js";
import * as retiredMemory from "../commands/doctor-retired-memory.js";
import * as startupMigrations from "../commands/doctor-startup-migrations.js";
import * as automaticConfigRepair from "../commands/doctor/shared/automatic-config-repair.js";
import * as legacyConfig from "../commands/doctor/shared/legacy-config-compat.js";
import { createTestModelDefinition } from "../commands/test-runtime-config-helpers.js";
import { createConfigIO } from "../config/io.factory.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { createJob } from "../cron/service/jobs.js";
import { loadCronJobsStore, saveCronJobsStore, saveCronQuarantinedJobs } from "../cron/store.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import { acquireGatewayLock, type GatewayLockHandle } from "../infra/gateway-lock.js";
import {
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
} from "../infra/outbound/delivery-queue-namespaces.js";
import { createUnmodifiedPreparedOutboundBatch } from "../infra/outbound/prepared-batch.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import * as snapshotStaging from "../infra/sqlite-snapshot-staging.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { readStartupMigrationWarning } from "../infra/state-migrations.messages.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { LEGACY_ROLLBACK_SOURCE } from "../update/legacy-rollback-source.js";
import { MANIFEST_RESTORE_SOURCE } from "../update/rollback-source.js";
import { createTrialPending, resolvePrefix, writeTrial, type Trial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { readConfigMachineState as readMachineState } from "./config-machine-state.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import {
  seedCurrentAgentDatabase,
  snapshotLogical,
  upgradeEnvironment,
} from "./state-upgrade-database.test-support.js";
import { withUpgradeLock } from "./state-upgrade-lock.test-support.js";
import type { StateUpgradeRecoveryCleanup } from "./state-upgrade-restore.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";
import { recordCommittedTrialConvergence, upgradeStateDirectory } from "./state-upgrade.js";

const locks: Array<GatewayLockHandle | null> = [];
const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    for (const lock of locks.splice(0)) {
      await lock?.release();
    }
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

it("preserves explicit native Codex provider routes across gateway startup", async () => {
  await withOpenClawTestState({ label: "boot-native-codex-provider" }, async (state) => {
    const primary = "openai-compatible/vendor/project/primary";
    const child = "openai-compatible/vendor/project/child";
    const provider = {
      baseUrl: "http://127.0.0.1:9/v1",
      api: "openai-responses" as const,
      nativeCodexRouting: true,
      models: [createTestModelDefinition(primary), createTestModelDefinition(child)],
    };
    const defaults = {
      model: "codex/" + primary,
      subagents: { model: "codex/" + child },
      models: { ["codex/" + primary]: {}, ["codex/" + child]: {} },
    };
    await state.writeConfig({
      gateway: { mode: "local" },
      plugins: { allow: ["codex"] },
      models: { providers: { codex: provider } },
      agents: { defaults },
    });
    const readSnapshot = async () => ({
      snapshot: await createConfigIO({
        env: state.env,
        configPath: state.configPath,
        observe: false,
      }).readConfigFileSnapshot(),
    });
    for (let start = 0; start < 2; start++) {
      const { snapshot } = await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(snapshot.valid).toBe(true);
      const persisted = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
      expect(persisted.models.providers).toEqual({ codex: provider });
      expect(persisted.agents.defaults).toMatchObject({
        ...defaults,
        modelPolicy: { allow: Object.keys(defaults.models) },
      });
    }
  });
});

it("retries config repair after trial rollback and records trial convergence at commit", async () => {
  await withOpenClawTestState(
    { label: "boot-implicit-primary", env: { OPENAI_API_KEY: "synthetic-openai-key" } },
    async (state) => {
      const cfg: OpenClawConfig = {
        meta: { lastTouchedVersion: "2026.11.6" },
        gateway: { mode: "local" },
        plugins: { enabled: false },
        agents: {
          entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
        },
      };
      await state.writeConfig({ plugins: cfg.plugins, agents: cfg.agents });
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      const authored = JSON.stringify(cfg);
      fs.writeFileSync(state.configPath, authored);
      const planning = vi.spyOn(automaticConfigRepair, "planAutomaticConfigRepair");
      const snapshot = await createConfigIO({
        env: state.env,
        configPath: state.configPath,
        observe: false,
        pluginValidation: "core-only",
      }).readConfigFileSnapshot();
      expect(snapshot.valid).toBe(true);
      const prefix = resolvePrefix(state.env);
      const target = path.join(prefix, "releases", "candidate", "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const pending = await createTrialPending(
        { runId: "config-convergence", target, previous: state.stateDir, version: "synthetic" },
        prefix,
      );
      await writeTrial({ ...pending, phase: "trial" }, prefix);
      const readSnapshot = vi.fn(async () => ({
        snapshot: await createConfigIO({
          env: state.env,
          configPath: state.configPath,
          observe: false,
        }).readConfigFileSnapshot(),
      }));
      const admitted = await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(admitted.snapshot.config).toHaveProperty(
        "agents.defaults.model.primary",
        "openai/gpt-6-astra",
      );
      expect(JSON.parse(fs.readFileSync(state.configPath, "utf8"))).toHaveProperty(
        "agents.defaults.model.primary",
        "openai/gpt-6-astra",
      );
      expect(fs.readFileSync(`${state.configPath}.bak`, "utf8")).toBe(authored);
      const migrated = fs.readFileSync(state.configPath, "utf8");
      const readsAfterMigration = readSnapshot.mock.calls.length;
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(readSnapshot).toHaveBeenCalledTimes(readsAfterMigration + 1);
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(migrated);
      expect(fs.readFileSync(`${state.configPath}.bak`, "utf8")).toBe(authored);
      const manifest = JSON.parse(
        fs.readFileSync(path.join(path.dirname(target), ".restore"), "utf8"),
      ) as { files: Array<{ live: string; preimage: string | null }> };
      const sharedPath = state.statePath("state", "openclaw.sqlite");
      expect(manifest.files).not.toContainEqual(expect.objectContaining({ live: sharedPath }));
      expect(manifest.files).toContainEqual({
        live: state.configPath,
        preimage: expect.any(String),
      });
      await closeOpenClawStateDatabaseAsync();
      const generation = resolveRuntimeServiceBuildId() ?? VERSION;
      runInNewContext(
        `${LEGACY_ROLLBACK_SOURCE}\nconst files=collectPreserved(stateDir,suffix,0,4,[]); retirePlans(stateDir,generation); restoreState(files,suffix);`,
        { fs, path, stateDir: state.stateDir, generation, suffix: `.pre-${generation}` },
      );
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      await writeTrial({ ...pending, phase: "rolled-back" }, prefix);
      const retryTarget = path.join(prefix, "releases", "candidate-retry", "openclaw");
      fs.mkdirSync(retryTarget, { recursive: true });
      const retry = await createTrialPending(
        {
          runId: "config-convergence-retry",
          target: retryTarget,
          previous: state.stateDir,
          version: "synthetic",
        },
        prefix,
      );
      await writeTrial({ ...retry, phase: "trial" }, prefix);
      const retried = await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(planning).toHaveBeenCalledTimes(3);
      expect(retried.snapshot.config).toHaveProperty(
        "agents.defaults.model.primary",
        "openai/gpt-6-astra",
      );
      expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeUndefined();

      await writeTrial({ ...retry, phase: "committed" }, prefix);
      await recordCommittedTrialConvergence();
      expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeDefined();
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(planning).toHaveBeenCalledTimes(3);
    },
  );
});

async function createHeartbeatFixture(
  state: OpenClawTestState,
  options: { guestWorkspace?: string; olderDatabase?: boolean } = {},
) {
  const agents = { main: "Check the oven.", ops: "Check the servers." };
  const files = Object.entries(agents).map(([id, content]) => ({
    live: state.statePath(`workspace-${id}`, "HEARTBEAT.md"),
    content,
  }));
  await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
  if (options.olderDatabase) {
    const databasePath = state.statePath("state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    using db = new DatabaseSync(databasePath);
    db.exec(getOpenClawStatePredecessorSchema(41));
    db.exec(`PRAGMA user_version = 41;
      INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
        VALUES ('primary', 'global', 41, 1, 1);`);
  } else {
    openOpenClawStateDatabase({ env: state.env });
    await closeOpenClawStateDatabaseAsync();
  }
  const authored = JSON.stringify({
    gateway: { mode: "local" },
    plugins: { enabled: false },
    agents: {
      defaults: { heartbeat: { every: "30m" } },
      entries: {
        ...Object.fromEntries(
          Object.keys(agents).map((id) => [id, { workspace: state.statePath(`workspace-${id}`) }]),
        ),
        ...(options.guestWorkspace ? { guest: { workspace: options.guestWorkspace } } : {}),
      },
    },
  });
  fs.writeFileSync(state.configPath, authored);
  for (const { live, content } of files) {
    fs.mkdirSync(path.dirname(live), { recursive: true });
    fs.writeFileSync(live, content);
  }
  const prefix = resolvePrefix(state.env);
  return {
    authored,
    files,
    async startTrial(runId: string): Promise<Trial> {
      const target = path.join(prefix, "releases", runId, "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const pending = await createTrialPending(
        { runId, target, previous: state.stateDir, version: "synthetic" },
        prefix,
      );
      await writeTrial({ ...pending, phase: "trial" }, prefix);
      return pending;
    },
    async upgrade() {
      await upgradeStateOnGatewayStart(state.env, () => true);
      await closeOpenClawStateDatabaseAsync();
    },
    async rollBack(trial: Trial) {
      runInNewContext(
        `${MANIFEST_RESTORE_SOURCE}\nrestoreManifestFiles(readRestoreManifest(trial, false));`,
        { fs, path, trial, linked: (target: string) => path.resolve(prefix, target) },
      );
      await writeTrial({ ...trial, phase: "rolled-back" }, prefix);
    },
    async automationTexts() {
      const { db } = openOpenClawStateDatabase({ env: state.env });
      const rows = db.prepare("SELECT content FROM cron_job_scratch ORDER BY content").all();
      await closeOpenClawStateDatabaseAsync();
      return rows.map((row) => row.content);
    },
  };
}

it.each([
  { database: "older", retained: 0 },
  { database: "current", retained: 2 },
])(
  "restores every agent's HEARTBEAT.md after a trial rollback and keeps its text on the next update: $database database",
  async ({ database, retained }) => {
    await withOpenClawTestState({ label: "heartbeat-rollback" }, async (state) => {
      const f = await createHeartbeatFixture(state, { olderDatabase: database === "older" });
      const first = await f.startTrial("heartbeat-first");
      await f.upgrade();
      await f.upgrade();
      expect(f.files.filter(({ live }) => fs.existsSync(live))).toEqual([]);
      await f.rollBack(first);
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(f.authored);
      for (const { live, content } of f.files) {
        expect(fs.readFileSync(live, "utf8")).toBe(content);
      }

      await f.startTrial("heartbeat-second");
      await f.upgrade();
      expect(f.files.filter(({ live }) => fs.existsSync(live))).toHaveLength(retained);
      expect(await f.automationTexts()).toEqual(["Check the oven.", "Check the servers."]);
    });
  },
);

it("rolls back a trial when two agents share the workspace with HEARTBEAT.md", async () => {
  await withOpenClawTestState({ label: "heartbeat-shared" }, async (state) => {
    const f = await createHeartbeatFixture(state, {
      guestWorkspace: state.statePath("workspace-ops"),
    });
    const trial = await f.startTrial("heartbeat-shared");
    await f.upgrade();
    await f.rollBack(trial);
    expect(fs.readFileSync(state.configPath, "utf8")).toBe(f.authored);
    for (const { live, content } of f.files) {
      expect(fs.readFileSync(live, "utf8")).toBe(content);
    }
  });
});

it("keeps older copies of HEARTBEAT.md and starts when the file returns during a trial", async () => {
  await withOpenClawTestState({ label: "heartbeat-cleanup" }, async (state) => {
    const outside = state.path("elsewhere");
    const f = await createHeartbeatFixture(state, { guestWorkspace: outside });
    const live = f.files[0]!.live;
    fs.writeFileSync(`${live}.pre-2026.12.10`, "old copy");
    const own = path.join(outside, "HEARTBEAT.md.pre-2026.12.10");
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(own, "my copy");
    await f.startTrial("heartbeat-cleanup");
    await f.upgrade();
    expect(await f.automationTexts()).toEqual(["Check the oven.", "Check the servers."]);
    fs.writeFileSync(live, "New text.");
    fs.writeFileSync(state.configPath, f.authored);
    await expect(f.upgrade()).resolves.toBeUndefined();
    expect(fs.readFileSync(`${live}.pre-2026.12.10`, "utf8")).toBe("old copy");
    expect(fs.readFileSync(own, "utf8")).toBe("my copy");
  });
});

it("rolls back to the current HEARTBEAT.md when a copy from the same version is left over", async () => {
  await withOpenClawTestState({ label: "heartbeat-leftover" }, async (state) => {
    const f = await createHeartbeatFixture(state);
    const { live, content } = f.files[0]!;
    const copies = () =>
      fs
        .readdirSync(path.dirname(live))
        .filter((name) => name.startsWith("HEARTBEAT.md.pre-"))
        .map((name) => fs.readFileSync(path.join(path.dirname(live), name), "utf8"));
    const first = await f.startTrial("heartbeat-leftover-first");
    await f.upgrade();
    await writeTrial({ ...first, phase: "committed" }, resolvePrefix(state.env));
    expect(copies()).toEqual([content]);

    fs.writeFileSync(live, "New text.");
    fs.writeFileSync(state.configPath, f.authored);
    const second = await f.startTrial("heartbeat-leftover-second");
    await f.upgrade();
    expect(copies()).toEqual(["New text."]);
    await f.rollBack(second);
    expect(fs.readFileSync(live, "utf8")).toBe("New text.");
  });
});

function saveSweepAndAuthoredJob(store: string) {
  return saveCronJobsStore(store, {
    version: 1,
    jobs: [
      makeCronJob({
        id: "owned",
        name: "Memory Dreaming Promotion",
        declarationKey: "memory-core:memory-dreaming-promotion",
        payload: {
          kind: "agentTurn",
          message: "__openclaw_memory_core_short_term_promotion_dream__",
        },
      }),
      makeCronJob({ id: "authored", enabled: false }),
    ],
  });
}

it.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["locked", "symlinked"])(
  "retires managed sweeps while a valid config is %s and retries the config later",
  async (mode) => {
    await withOpenClawTestState({ label: "locked-config", layout: "split" }, async (state) => {
      await state.writeConfig({
        plugins: { entries: { "memory-core": { config: { dreaming: { enabled: true } } } } },
      });
      const original = fs.readFileSync(state.configPath, "utf8");
      const store = state.statePath("cron", "jobs.json");
      await saveSweepAndAuthoredJob(store);
      const directory = path.dirname(state.configPath);
      const originalPath = path.join(directory, "source.json");
      if (mode === "symlinked") {
        fs.renameSync(state.configPath, originalPath);
        fs.symlinkSync(originalPath, state.configPath);
      } else {
        fs.chmodSync(directory, 0o500);
      }
      try {
        await upgradeStateOnGatewayStart(state.env, () => true);
        expect((await loadCronJobsStore(store)).jobs.map((job) => job.id)).toEqual(["authored"]);
        expect(fs.readFileSync(state.configPath, "utf8")).toBe(original);
      } finally {
        if (mode === "symlinked") {
          fs.renameSync(originalPath, state.configPath);
        } else {
          fs.chmodSync(directory, 0o700);
        }
      }
      await upgradeStateOnGatewayStart(state.env, () => true);
      expect(fs.readFileSync(state.configPath, "utf8")).not.toContain('"dreaming"');
    });
  },
);

it.each([false, true])(
  "keeps retired plugin files at Gateway start and in status, with broken database=%s",
  (broken) =>
    withOpenClawTestState({ label: "retired-plugin-files" }, async (state) => {
      await state.writeConfig({ plugins: { allow: ["device-pair"] } });
      const source = state.statePath("device-pair-notify.json");
      fs.writeFileSync(source, "{}");
      await state.writeText("tui/last-session.json", "{}");
      if (broken) {
        await state.writeText("state/openclaw.sqlite", "broken database ".repeat(512));
        await expect(upgradeStateOnGatewayStart(state.env, () => true)).rejects.toThrow();
      } else {
        await upgradeStateOnGatewayStart(state.env, () => true);
        expect(readStartupMigrationWarning()).toContain(`no longer used: ${source}`);
      }
      expect(fs.readFileSync(source, "utf8")).toBe("{}");
    }),
);

it("keeps cron and legacy migration independent of a failed retirement backup", async () => {
  await withOpenClawTestState({ label: "legacy-retirement-backup" }, async (state) => {
    const cfg = {
      agents: { defaults: { workspace: state.workspaceDir } },
      plugins: { allow: ["memory-core"] },
    };
    await state.writeConfig(cfg);
    setRuntimeConfigSnapshot(cfg);
    const legacy = state.statePath("tui", "last-session.json");
    fs.mkdirSync(path.dirname(legacy), { recursive: true });
    fs.writeFileSync(legacy, "{}");
    const corpus = path.join(state.workspaceDir, "memory/.dreams/session-corpus/2026-01-01.txt");
    fs.mkdirSync(path.dirname(corpus), { recursive: true });
    const raw = "[main/sessions/main/old#L1] User: an old quoted message.\n";
    fs.writeFileSync(corpus, raw);
    const store = state.statePath("cron", "jobs.json");
    await saveSweepAndAuthoredJob(store);
    const plan = retiredMemory.planRetiredMemoryStartup;
    const fail = vi
      .spyOn(retiredMemory, "planRetiredMemoryStartup")
      .mockImplementation(async (...args) => {
        const owner = await plan(...args);
        if (!owner) {
          throw new Error("missing retirement owner");
        }
        return {
          ...owner,
          prepareBackup: async () => {
            throw new Error("agent backup failed");
          },
        };
      });
    try {
      await upgradeStateOnGatewayStart(state.env, () => true);
      expect((await loadCronJobsStore(store)).jobs.map((job) => job.id)).toEqual(["authored"]);
      expect(fs.readFileSync(corpus, "utf8")).toBe(raw);
      expect(fs.existsSync(legacy)).toBe(false);
      expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeUndefined();
    } finally {
      fail.mockRestore();
    }
    await upgradeStateOnGatewayStart(state.env, () => true);
    expect(fs.existsSync(corpus)).toBe(false);
    expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeDefined();
  });
});

it.each(["valid", "invalid"] as const)(
  "keeps committed config and owner changes after a later owner fails: %s",
  async (mode) => {
    await withOpenClawTestState(
      { label: "boot-migration-retry", env: { OPENAI_API_KEY: "synthetic-openai-key" } },
      async (state) => {
        await state.writeConfig({ plugins: { enabled: false } });
        openOpenClawStateDatabase({ env: state.env });
        await closeOpenClawStateDatabaseAsync();
        fs.writeFileSync(
          state.configPath,
          JSON.stringify({
            meta: { lastTouchedVersion: "2026.11.6" },
            plugins: { enabled: false },
            ...(mode === "invalid" ? { session: { idleMinutes: 45 } } : {}),
          }),
        );
        const quarantinePath = state.statePath("cron", "jobs-quarantine.json");
        fs.mkdirSync(path.dirname(quarantinePath), { recursive: true });
        fs.writeFileSync(
          quarantinePath,
          JSON.stringify({
            version: 1,
            jobs: [{ reason: "invalid-schedule", job: makeCronJob({}) }],
          }),
        );
        const plan = startupMigrations.planDoctorStartupMigrations;
        const fail = vi
          .spyOn(startupMigrations, "planDoctorStartupMigrations")
          .mockImplementation(async (params) => [
            ...(await plan(params)),
            {
              id: "synthetic-failure",
              pending: "work",
              databasePaths: [],
              apply: async () => {
                throw new Error("forced owner failure");
              },
            },
          ]);
        const warn = vi.fn();
        await withUpgradeLock(state.env, async (lock) => {
          await expect(
            lock.run(() =>
              upgradeStateDirectory({
                env: state.env,
                log: { info() {}, warn },
              }),
            ),
          ).resolves.toMatchObject({ status: "upgraded" });
        });
        const repaired = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
        expect(repaired).toHaveProperty("agents.defaults.model.primary", "openai/gpt-6-astra");
        if (mode === "invalid") {
          expect(repaired).toHaveProperty("session.reset.idleMinutes", 45);
        }
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining("earlier migration changes remain committed"),
        );
        expect((await loadCronJobsStore(state.statePath("cron", "jobs.json"))).jobs).toMatchObject([
          { id: "job-1" },
        ]);
        expect(
          readMachineState("state.upgrade.convergedBuild", { env: state.env }),
        ).toBeUndefined();
        fail.mockRestore();
        await expect(upgradeStateOnGatewayStart(state.env, () => true)).resolves.toMatchObject({
          status: "current",
        });
        expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeDefined();
      },
    );
  },
);

it("reports a config warning once and retries only recovery cleanup on the next boot", async () => {
  await withOpenClawTestState({ label: "boot-config-warning" }, async (state) => {
    await state.writeConfig({
      plugins: { enabled: false },
      agents: { defaults: { model: "openai/gpt-6-astra" } },
    });
    openOpenClawStateDatabase({ env: state.env });
    await closeOpenClawStateDatabaseAsync();
    const migrate = legacyConfig.applyLegacyDoctorMigrations;
    const planning = vi.spyOn(automaticConfigRepair, "planAutomaticConfigRepair");
    vi.spyOn(legacyConfig, "applyLegacyDoctorMigrations").mockImplementation((...args) => {
      const result = migrate(...args);
      return { ...result, warnings: [...(result.warnings ?? []), "Fixture migration advisory."] };
    });
    const warn = vi.fn();
    const obsolete = state.statePath("state", "openclaw.sqlite.pre-2026.12.10");
    fs.writeFileSync(obsolete, "obsolete recovery image");
    const deferRecoveryCleanup = vi.fn((_cleanup: StateUpgradeRecoveryCleanup) => true);
    for (let boot = 0; boot < 2; boot++) {
      await withUpgradeLock(state.env, async (lock) => {
        await lock.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn }, deferRecoveryCleanup }),
        );
      });
      expect(fs.existsSync(obsolete)).toBe(true);
      expect(
        deferRecoveryCleanup,
        `boot ${boot + 1} should schedule cleanup`,
      ).toHaveBeenCalledOnce();
      if (boot === 0) {
        expect(warn).toHaveBeenCalledWith(expect.stringContaining("Fixture migration advisory."));
        expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeDefined();
        await closeOpenClawStateDatabaseAsync();
        warn.mockClear();
        deferRecoveryCleanup.mockClear();
      }
    }
    await deferRecoveryCleanup.mock.calls[0]![0](new AbortController().signal);
    expect(fs.existsSync(obsolete)).toBe(false);
    expect(planning).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });
});

it.skipIf(process.platform !== "linux")(
  "skips a valid single-file config mount without refusing startup",
  async () => {
    await withOpenClawTestState(
      { label: "boot-config-mount", env: { OPENAI_API_KEY: "synthetic-openai-key" } },
      async (state) => {
        await state.writeConfig({ plugins: { enabled: false } });
        openOpenClawStateDatabase({ env: state.env });
        await closeOpenClawStateDatabaseAsync();
        const authored = JSON.stringify({
          meta: { lastTouchedVersion: "2026.11.6" },
          plugins: { enabled: false },
        });
        fs.writeFileSync(state.configPath, authored);
        const read = fs.readFileSync;
        vi.spyOn(fs, "readFileSync").mockImplementation((file, options) =>
          file === "/proc/self/mountinfo"
            ? `1 0 0:1 / ${state.configPath} rw - ext4 /dev/synthetic rw\n`
            : read(file, options),
        );
        const warn = vi.fn();
        await withUpgradeLock(state.env, async (lock) => {
          await expect(
            lock.run(() =>
              upgradeStateDirectory({
                env: state.env,
                log: { info() {}, warn },
              }),
            ),
          ).resolves.toEqual({ status: "current" });
        });
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/single-file mount.*openai\/gpt-6-astra.*openclaw doctor --fix/),
        );
        expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      },
    );
  },
);

it.each(["read-only config", "undecidable migration"] as const)(
  "records no trial convergence when startup deferred work: %s",
  async (deferred) => {
    await withOpenClawTestState(
      {
        label: "boot-deferred-trial",
        env: {
          OPENAI_API_KEY: "synthetic-openai-key",
          ...(deferred === "read-only config" ? { OPENCLAW_CONFIG_READONLY: "1" } : {}),
        },
      },
      async (state) => {
        await state.writeConfig({ plugins: { enabled: false } });
        openOpenClawStateDatabase({ env: state.env });
        await closeOpenClawStateDatabaseAsync();
        if (deferred === "read-only config") {
          fs.writeFileSync(
            state.configPath,
            JSON.stringify({
              meta: { lastTouchedVersion: "2026.11.6" },
              plugins: { enabled: false },
            }),
          );
        } else {
          const plan = startupMigrations.planDoctorStartupMigrations;
          vi.spyOn(startupMigrations, "planDoctorStartupMigrations").mockImplementation(
            async (params) => [
              ...(await plan(params)),
              {
                id: "synthetic-choice",
                pending: "undecidable",
                databasePaths: [],
                apply: async () => {
                  throw new Error("undecidable owners are not applied");
                },
              },
            ],
          );
        }
        const prefix = resolvePrefix(state.env);
        const target = path.join(prefix, "releases", "candidate", "openclaw");
        fs.mkdirSync(target, { recursive: true });
        const pending = await createTrialPending(
          { runId: "deferred-work", target, previous: state.stateDir, version: "synthetic" },
          prefix,
        );
        await writeTrial({ ...pending, phase: "trial" }, prefix);
        const warn = vi.fn();
        await withUpgradeLock(state.env, async (lock) => {
          await lock.run(() => upgradeStateDirectory({ env: state.env, log: { info() {}, warn } }));
        });
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(
            deferred === "read-only config"
              ? /read-only.*openclaw doctor --fix/
              : /needs your choice/,
          ),
        );
        await writeTrial({ ...pending, phase: "committed" }, prefix);
        await recordCommittedTrialConvergence();
        expect(
          readMachineState("state.upgrade.convergedBuild", { env: state.env }),
        ).toBeUndefined();
      },
    );
  },
);

it("does not schedule credential store recovery for a reminder that follows its session", async () => {
  await withOpenClawTestState({ label: "boot-session-reminder" }, async (state) => {
    const cfg = { plugins: { enabled: false } };
    await state.writeConfig(cfg);
    const job = createJob(
      { deps: { nowMs: Date.now, defaultAgentId: "ops" } },
      {
        name: "Reminder",
        agentId: "ops",
        enabled: false,
        schedule: { kind: "cron", expr: "17 3 * * *", tz: "UTC" },
        sessionTarget: "main",
        wakeMode: "next-heartbeat",
        payload: { kind: "systemEvent", text: "Remember" },
      },
    );
    await saveCronJobsStore(state.statePath("cron", "jobs.json"), { version: 1, jobs: [job] });
    const owners = await startupMigrations.planDoctorStartupMigrations({ cfg, env: state.env });
    expect(owners.flatMap((owner) => owner.databasePaths)).toEqual([]);
  });
});

it.each([false, true])(
  "preserves a legacy automation during boot without recording an account (quarantined: %s)",
  async (quarantined) => {
    await withOpenClawTestState(
      { label: "boot-cron-preservation", env: { OPENAI_API_KEY: undefined } },
      async (state) => {
        const cfg: OpenClawConfig = {
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: { model: "openai/gpt-5.5" },
          },
          plugins: { allow: ["openai"], slots: { memory: "none" } },
        };
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        await persistAuthProfileBatch({
          profiles: [
            {
              profileId: "openai:default",
              credential: { type: "api_key", provider: "openai", key: "synthetic-boot-key" },
            },
          ],
        });
        const storePath = state.statePath("cron", "jobs.json");
        await saveCronJobsStore(storePath, {
          version: 1,
          jobs: [
            {
              id: "legacy-job",
              agentId: "main",
              name: "Legacy automation",
              enabled: true,
              ownerProfileId: "fixture-owner",
              createdAtMs: 1,
              updatedAtMs: 1,
              schedule: { kind: "every", everyMs: 60_000, anchorMs: 1 },
              sessionTarget: "isolated",
              wakeMode: "now",
              payload: { kind: "agentTurn", message: "Synthetic work" },
              delivery: { mode: "none" },
              state: { lastRunAtMs: 123, lastRunStatus: "ok" },
            },
          ],
        });
        const before = (await loadCronJobsStore(storePath)).jobs[0];
        if (quarantined && before) {
          await saveCronJobsStore(storePath, { version: 1, jobs: [] });
          await saveCronQuarantinedJobs({
            storePath,
            nowMs: 1,
            entries: [{ sourceIndex: 0, reason: "invalid-schedule", job: { ...before } }],
          });
        }
        const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Offline proof"));
        await upgradeStateOnGatewayStart(state.env, () => true);
        expect((await loadCronJobsStore(storePath)).jobs[0]).toEqual(
          quarantined ? expect.objectContaining({ id: "legacy-job" }) : before,
        );
        const build = readMachineState("state.upgrade.convergedBuild", { env: state.env });
        expect(build).toBeTypeOf("string");
        const jobs = (await loadCronJobsStore(storePath)).jobs;
        await upgradeStateOnGatewayStart(state.env, () => true);
        expect(fetch).not.toHaveBeenCalled();
        expect((await loadCronJobsStore(storePath)).jobs).toEqual(jobs);
      },
    );
  },
);

describe("startup retained deletion", () => {
  it.each([
    { cleanupCompleted: true, upgradeShared: false },
    { cleanupCompleted: true, upgradeShared: true },
    { cleanupCompleted: false, upgradeShared: false },
  ])(
    "preserves deletion ownership ($cleanupCompleted, shared upgrade=$upgradeShared)",
    async ({ cleanupCompleted, upgradeShared }) => {
      const stateDir = dirs.make("openclaw-upgrade-retained-", os.tmpdir());
      const env = upgradeEnvironment(stateDir);
      openClientCredentialCustody(env, { createIfMissing: true })?.close();
      fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
      const statePath = path.join(stateDir, "state", "openclaw.sqlite");
      const retainedDir = path.join(stateDir, "agents", "retired", "agent");
      const retainedPath = path.join(retainedDir, "openclaw-agent.sqlite");
      const activePath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
      for (const file of [statePath, retainedPath, activePath]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      {
        using state = new DatabaseSync(statePath);
        const version = OPENCLAW_STATE_SCHEMA_VERSION - Number(upgradeShared);
        state.exec(
          upgradeShared ? getOpenClawStatePredecessorSchema(version) : OPENCLAW_STATE_SCHEMA_SQL,
        );
        state.exec(`PRAGMA user_version = ${version};
          INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
            VALUES ('primary', 'global', ${version}, 1, 1);
          INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '${version}', 1);`);
        state
          .prepare(`INSERT INTO agent_deletion_journal
        (agent_id, operation_id, phase, agent_dir, workspace_dir, sessions_dir,
         database_paths_json, created_at, cleanup_completed, delete_files)
        VALUES ('retired', 'delete-retired', 'retiring', ?, ?, ?, ?, 1, ?, 0)`)
          .run(
            retainedDir,
            path.join(stateDir, "workspace-retired"),
            path.join(stateDir, "agents", "retired", "sessions"),
            JSON.stringify([retainedPath]),
            Number(cleanupCompleted),
          );
        runSqliteImmediateTransactionSync(state, () =>
          bindFreshClientCredentialStore(state, { env, path: statePath }),
        );
      }
      {
        const seedDir = dirs.make("openclaw-current-agent-", os.tmpdir());
        await seedCurrentAgentDatabase(seedDir, activePath, (active) => {
          active.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
            INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
              VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', 1, 1);`);
          active.exec(`INSERT INTO session_nodes
            (session_key, current_session_id, entry_json, updated_at)
            VALUES ('agent:main:main', 'active-session', '{"sessionId":"active-session"}', 1)`);
        });
      }
      {
        using retained = new DatabaseSync(retainedPath, { allowExtension: true });
        retained.exec(
          fs.readFileSync(
            new URL("../../test/fixtures/sqlite/openclaw-agent-schema-v26.sql", import.meta.url),
            "utf8",
          ),
        );
        retained.exec(`PRAGMA user_version = 26;
        INSERT INTO schema_meta VALUES ('primary', 'agent', 26, 'retired', '2026.9.9', 1, 1);
        INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:retired:main', 'archived-session', '{"sessionId":"archived-session"}', 1);`);
        loadSqliteVec(retained);
        retained.exec(`CREATE VIRTUAL TABLE memory_index_chunks_vec USING vec0(embedding float[3]);
        INSERT INTO memory_index_chunks_vec(rowid, embedding) VALUES (1, '[1, 0, 0]');`);
      }
      const bytes = fs.readFileSync(retainedPath);
      const activeIdentity = fs.statSync(activePath);
      const activeSnapshot = snapshotLogical(activePath);
      const log = { info: vi.fn(), warn: vi.fn() };
      const lock = await acquireGatewayLock({
        env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      locks.push(lock);
      const upgrade = lock!.run(() => upgradeStateDirectory({ env, log }));
      if (cleanupCompleted) {
        await expect(upgrade).resolves.toEqual({
          status: upgradeShared ? "upgraded" : "current",
        });
        if (upgradeShared) {
          using state = new DatabaseSync(statePath, { readOnly: true });
          const ownership = state
            .prepare(
              "SELECT value_json FROM config_machine_state WHERE state_key = 'auth.sharedStore'",
            )
            .get();
          expect(JSON.parse(String(ownership?.value_json))).toEqual({ location: "state-db" });
        }
      } else {
        await expect(upgrade).resolves.toEqual({
          status: "refused",
          reason: "OpenClaw agent database is unavailable while agent retired is deleted.",
        });
      }
      await closeOpenClawAgentDatabasesAsync();
      expect(fs.readFileSync(retainedPath)).toEqual(bytes);
      expect(fs.readdirSync(retainedDir)).toEqual(["openclaw-agent.sqlite"]);
      expect(fs.statSync(activePath)).toMatchObject({
        dev: activeIdentity.dev,
        ino: activeIdentity.ino,
      });
      expect(snapshotLogical(activePath)).toEqual(activeSnapshot);
    },
  );
});

describe("canonical in-place migration", () => {
  it.each([false, true])(
    "preserves live inodes and images only a rising reader floor (trial: %s)",
    async (trial) => {
      const stateDir = dirs.make("openclaw-in-place-", os.tmpdir());
      const env = upgradeEnvironment(stateDir);
      openClientCredentialCustody(env, { createIfMissing: true })?.close();
      for (const [key, value] of Object.entries(env)) {
        vi.stubEnv(key, value);
      }
      const authoredConfig = trial ? '{"agents":{"list":[{"id":"main"}]}}\n' : "{}";
      fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, authoredConfig);
      const statePath = path.join(stateDir, "state", "openclaw.sqlite");
      const agentPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
      for (const file of [statePath, agentPath]) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
      }
      {
        using state = new DatabaseSync(statePath);
        state.exec(getOpenClawStatePredecessorSchema(41));
        state.exec(`PRAGMA journal_mode = WAL;
          PRAGMA user_version = 41;
          INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
            VALUES ('primary', 'global', 41, 1, 1);
          INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '41', 1);
          INSERT INTO config_machine_state VALUES ('plugins.bundledDiscovery', '"all"', 1);`);
        runSqliteImmediateTransactionSync(state, () =>
          bindFreshClientCredentialStore(state, { env, path: statePath }),
        );
        if (!trial) {
          const delivery = {
            id: "retained-delivery",
            enqueuedAt: 1,
            retryCount: 0,
            attemptCount: 0,
            channel: "matrix",
            to: "!room:example",
            preparedBatch: createUnmodifiedPreparedOutboundBatch([{ text: "Retained delivery" }]),
          };
          state
            .prepare(
              "INSERT INTO delivery_queue_entries (queue_name, id, status, channel, target, entry_json, enqueued_at, updated_at) VALUES (?, ?, 'pending', ?, ?, ?, 1, 1)",
            )
            .run(
              OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
              delivery.id,
              delivery.channel,
              delivery.to,
              JSON.stringify(delivery),
            );
        }
        using agent = new DatabaseSync(agentPath);
        agent.exec(getOpenClawAgentMigrationSchema(43));
        agent.exec(`PRAGMA user_version = 43;
          INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
            VALUES ('primary', 'agent', 43, 'main', 1, 1);`);
      }
      const dashboardKey = "agent:main:dashboard:retained";
      if (!trial) {
        using agent = new DatabaseSync(agentPath);
        agent
          .prepare(
            "INSERT INTO session_nodes (session_key, current_session_id, entry_json, updated_at) VALUES (?, ?, ?, 1)",
          )
          .run(
            dashboardKey,
            "orchid",
            JSON.stringify({
              sessionId: "orchid",
              updatedAt: 1,
              createdVia: "operator",
              parentSessionKey: "agent:main:main",
            }),
          );
        const sessionsDir = path.join(stateDir, "agents", "main", "sessions");
        fs.mkdirSync(sessionsDir, { recursive: true });
        fs.writeFileSync(
          path.join(sessionsDir, "sessions.json"),
          JSON.stringify({
            "agent:main:archive": { sessionId: "archive", label: "Retained archive", updatedAt: 1 },
          }),
        );
      }
      const stateIdentity = fs.statSync(statePath);
      const agentIdentity = fs.statSync(agentPath);
      const prefix = resolvePrefix(env);
      const target = path.join(prefix, "releases", "candidate", "openclaw");
      const manifestPath = path.join(path.dirname(target), ".restore");
      if (trial) {
        fs.mkdirSync(target, { recursive: true });
        const pending = await createTrialPending(
          { runId: "in-place-floor", target, previous: stateDir, version: "synthetic" },
          prefix,
        );
        await writeTrial({ ...pending, phase: "trial" }, prefix);
      }
      const rename = fs.renameSync;
      const publication = vi.spyOn(fs, "renameSync").mockImplementation((source, destination) => {
        if (String(destination) === manifestPath) {
          using live = new DatabaseSync(statePath, { readOnly: true });
          expect(live.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
          using agent = new DatabaseSync(agentPath, { readOnly: true });
          expect(agent.prepare("PRAGMA user_version").get()).toEqual({ user_version: 43 });
          expect(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")).toBe(authoredConfig);
          if (trial) {
            const configOriginal = `${env.OPENCLAW_CONFIG_PATH}.pre-${resolveRuntimeServiceBuildId() ?? VERSION}`;
            expect(fs.existsSync(configOriginal), "config original must precede manifest").toBe(
              true,
            );
            expect(
              fs.readFileSync(configOriginal, "utf8"),
              "config original must precede manifest",
            ).toBe(authoredConfig);
          }
        }
        rename(source, destination);
      });
      const info = vi.fn();
      const upgrade = async (
        deferRecoveryCleanup?: (run: (signal: AbortSignal) => Promise<void>) => boolean,
      ) => {
        const lock = await acquireGatewayLock({
          env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          return await lock?.run(() =>
            upgradeStateDirectory({ env, log: { info, warn() {} }, deferRecoveryCleanup }),
          );
        } finally {
          await lock?.release();
        }
      };
      const stage = vi.spyOn(snapshotStaging, "createSqliteSnapshotStagingDirectory");
      const result = await withLiveStateReads(() => upgrade());
      expect(result, JSON.stringify(result)).toEqual({ status: "upgraded" });
      expect(stage).not.toHaveBeenCalled();
      stage.mockRestore();
      publication.mockRestore();
      if (trial) {
        const repairedConfig = JSON.parse(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8"));
        expect(repairedConfig).toHaveProperty("agents.entries.main", {});
        expect(repairedConfig).not.toHaveProperty("agents.list");
      }
      for (const [file, identity] of [
        [statePath, stateIdentity],
        [agentPath, agentIdentity],
      ] as const) {
        expect(fs.statSync(file)).toMatchObject({ dev: identity.dev, ino: identity.ino });
      }
      expect(fs.readdirSync(stateDir).some((name) => name.startsWith(".upgrade-"))).toBe(false);
      expect(
        fs.readdirSync(path.dirname(agentPath)).filter((name) => name.includes(".pre-")),
      ).toEqual(
        trial ? [`openclaw-agent.sqlite.pre-${resolveRuntimeServiceBuildId() ?? VERSION}`] : [],
      );
      {
        using state = new DatabaseSync(statePath);
        expect(state.prepare("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
        expect(state.prepare("PRAGMA user_version").get()).toEqual({
          user_version: OPENCLAW_STATE_SCHEMA_VERSION,
        });
        const metadata = state
          .prepare("SELECT * FROM schema_meta WHERE meta_key = 'primary'")
          .get();
        expect(metadata?.min_reader ?? metadata?.schema_version).toBe(
          OPENCLAW_STATE_SCHEMA_VERSION,
        );
        state.exec(
          `UPDATE config_machine_state SET value_json = '"allowlist"' WHERE state_key = 'plugins.bundledDiscovery'`,
        );
        using agent = new DatabaseSync(agentPath);
        if (!trial) {
          expect(
            state
              .prepare(
                "SELECT queue_name, status, json_extract(entry_json, '$.preparedBatch.entries[0].payload.text') AS text FROM delivery_queue_entries WHERE id = ?",
              )
              .all("retained-delivery"),
          ).toEqual([
            {
              queue_name: OUTBOUND_DELIVERY_QUEUE_NAME,
              status: "pending",
              text: "Retained delivery",
            },
          ]);
          const entry = agent.prepare("SELECT entry_json FROM session_nodes WHERE session_key = ?");
          expect(JSON.parse(String(entry.get(dashboardKey)?.entry_json))).toHaveProperty(
            "chatType",
            "direct",
          );
          expect(JSON.parse(String(entry.get("agent:main:archive")?.entry_json))).toHaveProperty(
            "label",
            "Retained archive",
          );
        }
        expect(agent.prepare("PRAGMA user_version").get()).toEqual({
          user_version: OPENCLAW_AGENT_SCHEMA_VERSION,
        });
        expect(
          agent.prepare("SELECT min_reader FROM schema_meta WHERE meta_key = 'primary'").get(),
        ).toEqual({ min_reader: OPENCLAW_AGENT_SCHEMA_VERSION });
      }
      await expect(
        executeExistingOpenClawStateRead(
          { env },
          { type: "plugins.metadata.read", input: { stateKeys: ["plugins.bundledDiscovery"] } },
        ),
      ).resolves.toMatchObject({
        type: "plugins.metadata.read",
        rows: [{ state_key: "plugins.bundledDiscovery", value_json: '"allowlist"' }],
      });
      const generation = resolveRuntimeServiceBuildId() ?? VERSION;
      const preimage = `${statePath}.pre-${generation}`;
      const agentPreimage = `${agentPath}.pre-${generation}`;
      const configPreimage = `${env.OPENCLAW_CONFIG_PATH}.pre-${generation}`;
      expect(fs.existsSync(manifestPath)).toBe(trial);
      expect(fs.existsSync(preimage)).toBe(trial);
      expect(fs.existsSync(agentPreimage)).toBe(trial);
      expect(fs.existsSync(configPreimage)).toBe(trial);
      if (trial) {
        const encoded = fs.readFileSync(manifestPath, "utf8");
        const manifest = JSON.parse(encoded) as {
          v: number;
          runId: string;
          files: Array<{ live: string; preimage: string | null }>;
        };
        expect(manifest).toMatchObject({ v: 1, runId: "in-place-floor" });
        expect(manifest.files.filter((file) => file.preimage !== null)).toEqual([
          { live: statePath, preimage },
          { live: agentPath, preimage: agentPreimage },
          { live: env.OPENCLAW_CONFIG_PATH, preimage: configPreimage },
        ]);
        expect(fs.readFileSync(configPreimage, "utf8")).toBe(authoredConfig);
        using agentImage = new DatabaseSync(agentPreimage, { readOnly: true });
        expect(agentImage.prepare("PRAGMA user_version").get()).toEqual({ user_version: 43 });
        expect(fs.statSync(preimage).ino).not.toBe(stateIdentity.ino);
        {
          using image = new DatabaseSync(preimage, { readOnly: true });
          expect(image.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
          expect(
            image
              .prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?")
              .get("plugins.bundledDiscovery"),
          ).toEqual({ value_json: '"all"' });
        }
        const imageIdentity = fs.statSync(preimage);
        const configImageIdentity = fs.statSync(configPreimage);
        const settledAgent = fs.statSync(agentPath, { bigint: true });
        const obsolete = `${agentPath}.pre-2026.12.10`;
        fs.writeFileSync(obsolete, "obsolete recovery image");
        const cleanup: Array<(signal: AbortSignal) => Promise<void>> = [];
        info.mockClear();
        await expect(
          upgrade((run) => {
            cleanup.push(run);
            return true;
          }),
        ).resolves.toEqual({ status: "current" });
        expect(info).not.toHaveBeenCalledWith(expect.stringContaining("in place from schema"));
        expect(fs.statSync(agentPath, { bigint: true })).toMatchObject({
          ino: settledAgent.ino,
          mtimeNs: settledAgent.mtimeNs,
          size: settledAgent.size,
        });
        expect(
          fs
            .readdirSync(path.dirname(agentPath))
            .filter((name) => name.includes(".pre-"))
            .toSorted(),
        ).toEqual([path.basename(agentPreimage), path.basename(obsolete)].toSorted());
        expect(cleanup).toHaveLength(1);
        await cleanup[0]!(new AbortController().signal);
        expect(fs.existsSync(obsolete)).toBe(false);
        expect(fs.existsSync(agentPreimage)).toBe(true);
        expect(fs.readFileSync(manifestPath, "utf8")).toBe(encoded);
        expect(fs.statSync(preimage)).toMatchObject({
          dev: imageIdentity.dev,
          ino: imageIdentity.ino,
        });
        expect(fs.statSync(configPreimage)).toMatchObject({
          dev: configImageIdentity.dev,
          ino: configImageIdentity.ino,
        });
        expect(fs.readFileSync(configPreimage, "utf8")).toBe(authoredConfig);
        await closeOpenClawStateDatabaseAsync();
        runInNewContext(
          `${LEGACY_ROLLBACK_SOURCE}\nconst files=collectPreserved(stateDir,suffix,0,4,[]); retirePlans(stateDir,generation); restoreState(files,suffix);`,
          { fs, path, stateDir, generation, suffix: `.pre-${generation}` },
        );
        expect(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")).toBe(authoredConfig);
        using restored = new DatabaseSync(statePath, { readOnly: true });
        expect(restored.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
        expect(
          restored
            .prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?")
            .get("plugins.bundledDiscovery"),
        ).toEqual({ value_json: '"all"' });
      }
    },
  );
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
  "names the agent database and a recovery step when its migration cannot write",
  async () => {
    const stateDir = dirs.make("openclaw-agent-readonly-", os.tmpdir());
    const env = upgradeEnvironment(stateDir);
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
    const statePath = path.join(stateDir, "state", "openclaw.sqlite");
    const agentPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    for (const file of [statePath, agentPath]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
    }
    {
      using state = new DatabaseSync(statePath);
      state.exec(getOpenClawStatePredecessorSchema(41));
      state.exec(`PRAGMA user_version = 41;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 41, 1, 1);`);
      using agent = new DatabaseSync(agentPath);
      agent.exec(getOpenClawAgentMigrationSchema(43));
      agent.exec(`PRAGMA user_version = 43;
        INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
          VALUES ('primary', 'agent', 43, 'main', 1, 1);`);
    }
    fs.chmodSync(agentPath, 0o444);
    const lock = await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
    locks.push(lock);
    const result = await lock!.run(() =>
      upgradeStateDirectory({ env, log: { info() {}, warn() {} } }),
    );
    fs.chmodSync(agentPath, 0o600);
    expect(result).toMatchObject({ status: "refused" });
    const reason = result.status === "refused" ? result.reason : "";
    expect(reason).toContain(`Database: ${agentPath}`);
    expect(reason).toContain("openclaw doctor --fix");
  },
);

describe("upgradeStateDirectory version zero", () => {
  it("leaves a fresh empty catalog to the normal bootstrap", async () => {
    const stateDir = dirs.make("openclaw-upgrade-v0-", os.tmpdir());
    fs.mkdirSync(path.join(stateDir, "state"));
    fs.writeFileSync(path.join(stateDir, "state", "openclaw.sqlite"), "");
    fs.mkdirSync(path.join(stateDir, "agents", "main", "agent"), { recursive: true });
    fs.writeFileSync(path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite"), "");
    const env = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "x.json"),
    };
    const lock = await acquireGatewayLock({ env, role: "sqlite-maintenance", allowInTests: true });
    locks.push(lock);
    const result = await lock!.run(() =>
      upgradeStateDirectory({ env, log: { info() {}, warn() {} } }),
    );
    expect(result).toEqual({ status: "current" });
  });
});

it("admits the convergence receipt off the host thread without repeating the main-thread check", async () => {
  await withOpenClawTestState({ label: "startup-receipt" }, async (state) => {
    await state.writeConfig({
      gateway: { mode: "local" },
      plugins: { enabled: false },
      agents: { defaults: { model: { primary: "openai/gpt-6-astra" } } },
    });
    const { path: pathname } = openOpenClawStateDatabase({ env: state.env });
    await closeOpenClawStateDatabaseAsync();
    revokeSqliteDatabaseAdmissionsForPath(pathname);
    const warning = vi.fn();
    const observation = observeSqliteReadSql(StatementSync.prototype);
    try {
      await withUpgradeLock(state.env, async (lock) => {
        await lock.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn: warning } }),
        );
      });
      openOpenClawStateDatabase({ env: state.env });
      expect(observation.queries.filter((sql) => /integrity_check/iu.test(sql))).toEqual([]);
      expect(warning).not.toHaveBeenCalled();
    } finally {
      observation.restore();
      await closeOpenClawStateDatabaseAsync();
    }
    using database = new DatabaseSync(pathname, { readOnly: true });
    expect(
      database
        .prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?")
        .get("state.upgrade.convergedBuild")?.value_json,
    ).toEqual(expect.any(String));
  });
});
