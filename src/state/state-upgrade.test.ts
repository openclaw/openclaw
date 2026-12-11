import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync, StatementSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import { load as loadSqliteVec } from "sqlite-vec";
import { afterEach, describe, expect, it, vi } from "vitest";
import { observeSqliteReadSql } from "../../test/helpers/sqlite-statement-execution-counter.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import { readAdmittedConfigSnapshot } from "../commands/config-preflight-snapshot.js";
import { noteSessionTranscriptHealth } from "../commands/doctor-session-transcripts.js";
import * as startupMigrations from "../commands/doctor-startup-migrations.js";
import * as automaticConfigRepair from "../commands/doctor/shared/automatic-config-repair.js";
import * as legacyConfig from "../commands/doctor/shared/legacy-config-compat.js";
import { createTestModelDefinition } from "../commands/test-runtime-config-helpers.js";
import { createConfigIO } from "../config/io.factory.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import { replaceSessionEntry } from "../config/sessions/session-accessor.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../config/sessions/session-accessor.sqlite-scope.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import { readCronJobScratchState } from "../cron/scratch-store.js";
import { createJob } from "../cron/service/jobs.js";
import {
  loadCronJobsStore,
  resolveCronJobsStorePathFromConfig,
  saveCronJobsStore,
  saveCronQuarantinedJobs,
} from "../cron/store.js";
import { resolveCronStoreKeyInDatabase } from "../cron/store/paths.js";
import { upsertCronJobRow } from "../cron/store/row-codec.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import { acquireGatewayLock, type GatewayLockHandle } from "../infra/gateway-lock.js";
import {
  OUTBOUND_DELIVERY_MIGRATION_QUEUE_NAME,
  OUTBOUND_DELIVERY_QUEUE_NAME,
} from "../infra/outbound/delivery-queue-namespaces.js";
import { createUnmodifiedPreparedOutboundBatch } from "../infra/outbound/prepared-batch.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import { quoteSqliteIdentifier } from "../infra/sqlite-schema-sql.js";
import * as snapshotStaging from "../infra/sqlite-snapshot-staging.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { autoMigrateLegacyState } from "../infra/state-migrations.doctor.js";
import { throwIfDoctorStateMigrationRefused } from "../infra/state-migrations.messages.js";
import {
  type OpenClawTestState,
  withOpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { LEGACY_ROLLBACK_SOURCE } from "../update/legacy-rollback-source.js";
import { MANIFEST_RESTORE_SOURCE } from "../update/rollback-source.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { readConfigMachineState as readMachineState } from "./config-machine-state.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase, resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import type { StateUpgradeRecoveryCleanup } from "./state-upgrade-restore.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";
import { upgradeStateDirectory } from "./state-upgrade.js";

const dirs: string[] = [];
const locks: Array<GatewayLockHandle | null> = [];
afterEach(async () => {
  for (const lock of locks.splice(0)) {
    await lock?.release();
  }
  await closeOpenClawAgentDatabasesAsync();
  await closeOpenClawStateDatabaseAsync();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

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

it("retries config repair after trial rollback and records convergence after commit", async () => {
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
      const started = performance.now();
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      console.info(
        `First ordinary start after committed trial: ${(performance.now() - started).toFixed(1)}ms`,
      );
      expect(planning).toHaveBeenCalledTimes(4);
      expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeDefined();
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(planning).toHaveBeenCalledTimes(4);
    },
  );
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
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          await expect(
            lock!.run(() =>
              upgradeStateDirectory({
                env: state.env,
                log: { info() {}, warn },
              }),
            ),
          ).resolves.toMatchObject({ status: "upgraded" });
        } finally {
          await lock?.release();
        }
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
    const obsolete = state.statePath("state", "openclaw.sqlite.pre-obsolete");
    fs.writeFileSync(obsolete, "obsolete recovery image");
    const deferRecoveryCleanup = vi.fn((_cleanup: StateUpgradeRecoveryCleanup) => true);
    for (let boot = 0; boot < 2; boot++) {
      const lock = await acquireGatewayLock({
        env: state.env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      try {
        await lock!.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn }, deferRecoveryCleanup }),
        );
      } finally {
        await lock?.release();
      }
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
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          await expect(
            lock!.run(() =>
              upgradeStateDirectory({
                env: state.env,
                log: { info() {}, warn },
              }),
            ),
          ).resolves.toEqual({ status: "current" });
        } finally {
          await lock?.release();
        }
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(/single-file mount.*openai\/gpt-6-astra.*openclaw doctor --fix/),
        );
        expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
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
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-upgrade-retained-"));
      dirs.push(stateDir);
      const env = {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      };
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
          upgradeShared ? getOpenClawStatePredecessorSchema(41) : OPENCLAW_STATE_SCHEMA_SQL,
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
        const seedDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-current-agent-"));
        dirs.push(seedDir);
        const seedPath = path.join(seedDir, "agents", "main", "agent", "openclaw-agent.sqlite");
        // Publish genuine deletion custody before Doctor discovers the agent.
        openOpenClawStateDatabase({ env: { OPENCLAW_STATE_DIR: seedDir } });
        fs.mkdirSync(path.dirname(seedPath), { recursive: true });
        {
          using active = new DatabaseSync(seedPath);
          active.exec(OPENCLAW_AGENT_SCHEMA_SQL);
          active.exec(`PRAGMA user_version = ${OPENCLAW_AGENT_SCHEMA_VERSION};
            INSERT INTO schema_meta (meta_key, role, schema_version, agent_id, created_at, updated_at)
              VALUES ('primary', 'agent', ${OPENCLAW_AGENT_SCHEMA_VERSION}, 'main', 1, 1);`);
          active.exec(`INSERT INTO session_nodes
            (session_key, current_session_id, entry_json, updated_at)
            VALUES ('agent:main:main', 'active-session', '{"sessionId":"active-session"}', 1)`);
        }
        // Prepare both Doctor content owners before treating the agent as current.
        const prepared = await autoMigrateLegacyState({
          cfg: {},
          env: { OPENCLAW_STATE_DIR: seedDir },
          doctorOnlyStateMigrations: true,
        });
        throwIfDoctorStateMigrationRefused(prepared.stepReceipts);
        await noteSessionTranscriptHealth({
          cfg: {},
          env: { OPENCLAW_STATE_DIR: seedDir },
          shouldRepair: true,
          ...(prepared.postSessionPluginMigration
            ? { postSessionPluginMigration: prepared.postSessionPluginMigration }
            : {}),
          postSessionPluginMigrationPlanBound: true,
          onStepReceipt: (receipt) => throwIfDoctorStateMigrationRefused([receipt]),
        });
        await closeOpenClawAgentDatabasesAsync();
        await closeOpenClawStateDatabaseAsync();
        fs.renameSync(seedPath, activePath);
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
      const snapshotActive = () => {
        using database = new DatabaseSync(activePath, { readOnly: true });
        const schema = database
          .prepare(
            `SELECT type, name, tbl_name, sql FROM sqlite_schema
             WHERE name NOT IN ('sqlite_stat1', 'sqlite_stat2', 'sqlite_stat3', 'sqlite_stat4')
             ORDER BY type, name`,
          )
          .all();
        return {
          userVersion: database.prepare("PRAGMA user_version").get(),
          applicationId: database.prepare("PRAGMA application_id").get(),
          schema,
          tables: schema
            .filter((entry) => entry.type === "table")
            .map((entry) => {
              const name = String(entry.name);
              const withoutRowid =
                database
                  .prepare("SELECT wr FROM pragma_table_list WHERE schema = 'main' AND name = ?")
                  .get(name)?.wr === 1;
              const sql = `SELECT ${withoutRowid ? "" : "rowid, "}* FROM ${quoteSqliteIdentifier(name)}`;
              const order = database
                .prepare(sql)
                .columns()
                .map((_, index) => index + 1)
                .join(", ");
              const rows = database.prepare(`${sql} ORDER BY ${order}`);
              rows.setReadBigInts(true);
              return { name, rows: rows.all() };
            }),
        };
      };
      const activeSnapshot = snapshotActive();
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
      // Doctor refreshes optimizer statistics; every user row and schema stays intact.
      expect(snapshotActive()).toEqual(activeSnapshot);
    },
  );
});

describe("canonical in-place migration", () => {
  it.each([false, true])(
    "preserves live inodes and images only a rising reader floor (trial: %s)",
    async (trial) => {
      const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-in-place-"));
      dirs.push(stateDir);
      const env = {
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      };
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
          // The durable restore intent must precede the first canonical mutation.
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
      // After the recovery image is published, session repair reads the live database.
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
      ).toEqual([]);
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
        ).toEqual({ min_reader: 43 });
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
      const configPreimage = `${env.OPENCLAW_CONFIG_PATH}.pre-${generation}`;
      expect(fs.existsSync(manifestPath)).toBe(trial);
      expect(fs.existsSync(preimage)).toBe(trial);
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
          { live: env.OPENCLAW_CONFIG_PATH, preimage: configPreimage },
        ]);
        expect(fs.readFileSync(configPreimage, "utf8")).toBe(authoredConfig);
        expect(manifest.files.some((file) => file.live.startsWith(agentPath))).toBe(false);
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
        const obsolete = `${agentPath}.pre-obsolete`;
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
          fs.readdirSync(path.dirname(agentPath)).filter((name) => name.includes(".pre-")),
        ).toEqual([path.basename(obsolete)]);
        expect(cleanup).toHaveLength(1);
        await cleanup[0]!(new AbortController().signal);
        expect(fs.existsSync(obsolete)).toBe(false);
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
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-agent-readonly-"));
    dirs.push(stateDir);
    const env = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    };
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
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-upgrade-v0-"));
    dirs.push(stateDir);
    fs.mkdirSync(path.join(stateDir, "state"));
    fs.writeFileSync(path.join(stateDir, "state", "openclaw.sqlite"), "");
    // Fresh agent catalogs also belong to bootstrap.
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
      const lock = await acquireGatewayLock({
        env: state.env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      try {
        await lock!.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn: warning } }),
        );
      } finally {
        await lock?.release();
      }
      // The later Gateway opener must consume the worker's proof, not scan again.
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

it.each([
  "state",
  "external",
  "unregistered custom-store agent",
  ...(process.platform === "win32" ? [] : ["symlink"]),
])(
  "keeps the active %s heartbeat prompt through trial migration and rollback",
  async (sourceKind) => {
    await withOpenClawTestState({ label: "heartbeat-restore" }, async (state) => {
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      const workspace =
        sourceKind === "external" ? state.path("external-workspace") : state.statePath("workspace");
      fs.mkdirSync(workspace, { recursive: true });
      const sourcePath = path.join(workspace, "HEARTBEAT.md");
      const prompt = "# Heartbeat\n\n- Review the synthetic rollback fixture.\n";
      if (sourceKind === "symlink") {
        fs.writeFileSync(path.join(workspace, "prompt.md"), prompt);
        fs.symlinkSync("prompt.md", sourcePath);
      } else {
        fs.writeFileSync(sourcePath, prompt);
      }
      const sessionStore =
        sourceKind === "unregistered custom-store agent"
          ? "archive/agents/{agentId}/sessions/sessions.json"
          : undefined;
      const authored = JSON.stringify({
        agents: {
          defaults: { heartbeat: { every: "0m" } },
          entries: { main: { workspace, heartbeat: { every: "30m" } } },
        },
        skills: { workshop: { autonomous: { mode: "auto" } } },
        ...(sessionStore ? { session: { store: sessionStore } } : {}),
      });
      fs.writeFileSync(state.configPath, authored);
      const readLegacyState =
        sourceKind === "state" || sessionStore
          ? await seedLegacyHeartbeatState(state, sessionStore)
          : null;
      const originalState = readLegacyState?.();
      if (originalState) {
        expect(originalState).toMatchObject({
          job: { payload_kind: "heartbeat", content: null },
          outcome: { summary: "The synthetic backup finished." },
        });
      }
      const prefix = resolvePrefix(state.env);
      const target = path.join(prefix, "releases", "candidate", "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const pending = await createTrialPending(
        { runId: "heartbeat-restore", target, previous: state.stateDir, version: VERSION },
        prefix,
      );
      const trial = { ...pending, phase: "trial" as const };
      await writeTrial(trial, prefix);
      const lock = await acquireGatewayLock({
        env: state.env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      try {
        const result = await lock?.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
        );
        expect(result, JSON.stringify(result)).toEqual({ status: "upgraded" });
        if (sourceKind === "state") {
          const manifestPath = path.join(path.dirname(target), ".restore");
          const manifest = fs.readFileSync(manifestPath, "utf8");
          const retry = await lock?.run(() =>
            upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
          );
          expect(retry).toEqual({ status: "current" });
          expect(fs.readFileSync(manifestPath, "utf8")).toBe(manifest);
        }
      } finally {
        await lock?.release();
      }
      const { jobs } = await loadCronJobsStore();
      expect(jobs).toHaveLength(1);
      const [job] = jobs;
      assert(job);
      expect(job).toMatchObject({
        agentId: "main",
        enabled: true,
        schedule: { kind: "every", everyMs: 1_800_000 },
        payload: { kind: "agentTurn" },
      });
      const cronStore = resolveCronJobsStorePathFromConfig({}, state.env);
      expect(readCronJobScratchState(cronStore, job.id, { env: state.env }).scratch).toMatchObject({
        content: prompt,
      });
      await closeOpenClawStateDatabaseAsync();
      await closeOpenClawAgentDatabasesAsync();
      if (readLegacyState) {
        expect(job.id).toBe("legacy-heartbeat-main");
        expect(readLegacyState().outcome).toBeUndefined();
      }
      const originalSource = fs.existsSync(sourcePath)
        ? fs.readFileSync(sourcePath, "utf8")
        : undefined;
      let activePrompt = prompt;
      if (sourceKind === "state") {
        activePrompt = "# Heartbeat\n\n- Updated in the workspace while the trial was running.\n";
        const editorTemp = path.join(workspace, ".heartbeat-editor-tmp");
        fs.writeFileSync(editorTemp, activePrompt);
        fs.renameSync(editorTemp, sourcePath);
      }
      runInNewContext(
        `${MANIFEST_RESTORE_SOURCE}\nrestoreManifestFiles(readRestoreManifest(trial, false));`,
        { fs, path, trial, linked: (location: string) => path.resolve(prefix, location) },
      );
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe(activePrompt);
      expect.soft(originalSource).toBe(prompt);
      if (readLegacyState) {
        expect(readLegacyState()).toEqual(originalState);
      }
      if (sourceKind === "symlink") {
        expect(fs.readlinkSync(sourcePath)).toBe("prompt.md");
      }
    });
  },
);

it.each([undefined, "9999.1.1"])(
  "refuses a core-valid heartbeat trial if the prompt is edited just before config publication (writer %s)",
  async (lastTouchedVersion) => {
    await withOpenClawTestState({ label: "heartbeat-cutover-edit" }, async (state) => {
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      const workspace = state.statePath("workspace");
      fs.mkdirSync(workspace, { recursive: true });
      const sourcePath = path.join(workspace, "HEARTBEAT.md");
      fs.writeFileSync(sourcePath, "# Heartbeat\n\n- Review the synthetic status.\n");
      const edited = "# Heartbeat\n\n- Review the edited synthetic status.\n";
      const authored = JSON.stringify({
        ...(lastTouchedVersion ? { meta: { lastTouchedVersion } } : {}),
        agents: { entries: { main: { workspace } } },
        channels: { telegram: { heartbeat: { showOk: true } } },
      });
      fs.writeFileSync(state.configPath, authored);
      const original = await createConfigIO({
        env: state.env,
        configPath: state.configPath,
        observe: false,
        pluginValidation: "core-only",
      }).readConfigFileSnapshot();
      expect(original.valid).toBe(true);
      expect(original.sourceConfig.meta?.lastTouchedVersion).toBe(lastTouchedVersion);
      const readLegacyState = await seedLegacyHeartbeatState(state);
      const originalState = readLegacyState();
      expect(originalState).toMatchObject({
        job: { payload_kind: "heartbeat", content: null },
        outcome: { summary: "The synthetic backup finished." },
      });
      const upgrade = () =>
        upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } });
      const prefix = resolvePrefix(state.env);
      const target = path.join(prefix, "releases", "candidate", "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const pending = await createTrialPending(
        { runId: "heartbeat-cutover-edit", target, previous: state.stateDir, version: VERSION },
        prefix,
      );
      const trial = { ...pending, phase: "trial" as const };
      await writeTrial(trial, prefix);
      const commit = automaticConfigRepair.commitAutomaticConfigRepair;
      const edit = vi
        .spyOn(automaticConfigRepair, "commitAutomaticConfigRepair")
        .mockImplementationOnce((plan, snapshot, beforeWrite, assertBeforePublish) =>
          commit(plan, snapshot, beforeWrite, () => {
            fs.writeFileSync(sourcePath, edited);
            assertBeforePublish?.();
          }),
        );
      const lock = await acquireGatewayLock({
        env: state.env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      try {
        const result = await lock?.run(upgrade);
        expect(result).toMatchObject({
          status: "refused",
          reason: expect.stringContaining("HEARTBEAT.md changed"),
        });
        expect(edit).toHaveBeenCalledOnce();
        expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      } finally {
        edit.mockRestore();
        await lock?.release();
        await closeOpenClawStateDatabaseAsync();
        await closeOpenClawAgentDatabasesAsync();
      }
      runInNewContext(
        `${MANIFEST_RESTORE_SOURCE}\nrestoreManifestFiles(readRestoreManifest(trial, false));`,
        { fs, path, trial, linked: (location: string) => path.resolve(prefix, location) },
      );
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      expect(fs.readFileSync(sourcePath, "utf8")).toBe(edited);
      expect(readLegacyState()).toEqual(originalState);
      if (!lastTouchedVersion) {
        return;
      }

      await writeTrial({ ...pending, phase: "rolled-back" }, prefix);
      const retryTarget = path.join(prefix, "releases", "candidate-retry", "openclaw");
      fs.mkdirSync(retryTarget, { recursive: true });
      const retry = await createTrialPending(
        {
          runId: "heartbeat-cutover-retry",
          target: retryTarget,
          previous: state.stateDir,
          version: VERSION,
        },
        prefix,
      );
      await writeTrial({ ...retry, phase: "trial" }, prefix);
      const retryLock = await acquireGatewayLock({
        env: state.env,
        role: "sqlite-maintenance",
        allowInTests: true,
      });
      try {
        expect(await retryLock?.run(upgrade)).toEqual({ status: "upgraded" });
        const migrated = fs.readFileSync(state.configPath, "utf8");
        const saved = JSON.parse(migrated);
        expect(saved).toHaveProperty("meta.lastTouchedVersion", VERSION);
        expect(saved).not.toHaveProperty("channels.telegram.heartbeat");
        const { job, outcome } = readLegacyState();
        expect(job).toMatchObject({ payload_kind: "agentTurn", content: edited });
        assert(typeof job?.job_json === "string");
        expect(JSON.parse(job.job_json)).toMatchObject({
          id: "legacy-heartbeat-main",
          enabled: true,
          schedule: { kind: "every", everyMs: 1_800_000 },
          payload: { kind: "agentTurn" },
        });
        expect(outcome).toBeUndefined();
        expect(fs.readFileSync(sourcePath, "utf8")).toBe(edited);
        expect(await retryLock?.run(upgrade)).toEqual({ status: "current" });
        expect(fs.readFileSync(state.configPath, "utf8")).toBe(migrated);
      } finally {
        await retryLock?.release();
      }
    });
  },
);

async function seedLegacyHeartbeatState(state: OpenClawTestState, unregisteredStore?: string) {
  const { env } = state;
  const job = makeCronJob({
    id: "legacy-heartbeat-main",
    name: "heartbeat-main",
    declarationKey: "heartbeat:main",
    agentId: "main",
    schedule: { kind: "every", everyMs: 1_800_000 },
    sessionTarget: "main",
    payload: { kind: "systemEvent", text: "Legacy monitor" },
  });
  const cronStore = resolveCronJobsStorePathFromConfig({}, env);
  const { db: shared } = openOpenClawStateDatabase({ env });
  const storeKey = resolveCronStoreKeyInDatabase(shared, cronStore, env);
  upsertCronJobRow(shared, storeKey, job, 0);
  // The retired discriminator can only be seeded as it appeared on disk.
  shared
    .prepare("UPDATE cron_jobs SET payload_kind = 'heartbeat', job_json = ? WHERE job_id = ?")
    .run(JSON.stringify({ ...job, payload: { kind: "heartbeat" } }), job.id);
  await closeOpenClawStateDatabaseAsync();

  const agentId = unregisteredStore ? "retired" : "main";
  const scope = {
    agentId,
    storePath: resolveSessionStorePathCore(unregisteredStore, { agentId, env }),
    sessionKey: `agent:${agentId}:main`,
    env,
  };
  const now = Date.now();
  await replaceSessionEntry(scope, {
    sessionId: "legacy-heartbeat-session",
    lifecycleRevision: "generation-1",
    updatedAt: now,
  });
  const options = toDatabaseOptions(resolveSqliteScope(scope));
  const agentPath = resolveOpenClawAgentSqlitePath(options);
  const { db: agent } = openOpenClawAgentDatabase(options);
  agent
    .prepare(
      `INSERT INTO heartbeat_outcomes
       (session_key, run_session_key, outcome, summary, occurred_at, updated_at)
       VALUES (?, ?, 'progress', 'The synthetic backup finished.', ?, ?)`,
    )
    .run(scope.sessionKey, scope.sessionKey, now, now);
  await closeOpenClawAgentDatabasesAsync();

  if (unregisteredStore) {
    const { db: registry } = openOpenClawStateDatabase({ env });
    registry.prepare("DELETE FROM agent_databases WHERE agent_id = ?").run(agentId);
    expect(
      registry.prepare("SELECT path FROM agent_databases WHERE agent_id = ?").get(agentId),
    ).toBeUndefined();
    await closeOpenClawStateDatabaseAsync();
  }

  return () => {
    using stateDb = new DatabaseSync(state.statePath("state", "openclaw.sqlite"), {
      readOnly: true,
    });
    using agentDb = new DatabaseSync(agentPath, { readOnly: true });
    return {
      job: stateDb
        .prepare(
          `SELECT j.job_id, j.payload_kind, j.job_json, s.content
           FROM cron_jobs AS j
           LEFT JOIN cron_job_scratch AS s
             ON s.store_key = j.store_key AND s.job_id = j.job_id
           WHERE j.store_key = ? AND j.job_id = ?`,
        )
        .get(storeKey, job.id),
      outcome: agentDb
        .prepare("SELECT * FROM heartbeat_outcomes WHERE session_key = ?")
        .get(scope.sessionKey),
    };
  };
}
