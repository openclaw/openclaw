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
import * as retiredMemory from "../commands/doctor-retired-memory.js";
import { noteSessionTranscriptHealth } from "../commands/doctor-session-transcripts.js";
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
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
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
import { encodeRun } from "../infra/update-run-codec.js";
import { createUpdateRun, finishUpdateRun, getUpdateRun } from "../infra/update-run-ledger.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import { createUpdateRunRecordFixture } from "../infra/update-run-record.test-support.js";
import * as updateRunWrites from "../infra/update-run-write.async.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { LEGACY_ROLLBACK_SOURCE } from "../update/legacy-rollback-source.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { readConfigMachineState as readMachineState } from "./config-machine-state.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import { OPENCLAW_AGENT_SCHEMA_SQL } from "./openclaw-agent-schema.js";
import {
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseAsync } from "./openclaw-state-db-cache.js";
import { executeExistingOpenClawStateRead } from "./openclaw-state-db-readonly.js";
import type { DB } from "./openclaw-state-db.generated.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import type { StateUpgradeRecoveryCleanup } from "./state-upgrade-restore.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";
import { recordCommittedTrialConvergence, upgradeStateDirectory } from "./state-upgrade.js";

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
      const historyWrites = vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync");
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
      const run = createUpdateRun({ trigger: "cli" });
      await closeOpenClawStateDatabaseAsync();
      const pending = await createTrialPending(
        { runId: run.runId, target, previous: state.stateDir, version: "synthetic" },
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
      const migration =
        "Set agents.defaults.model.primary to openai/gpt-6-astra: the model earlier releases ran when no model was configured.";
      const recorded = getUpdateRun(run.runId, {}, true)!;
      expect(historyWrites).toHaveBeenCalledTimes(1);
      expect(recorded.configMigrations).toContainEqual({ kind: "migration", message: migration });
      const migrated = fs.readFileSync(state.configPath, "utf8");
      const readsAfterMigration = readSnapshot.mock.calls.length;
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(readSnapshot).toHaveBeenCalledTimes(readsAfterMigration + 1);
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(migrated);
      expect(getUpdateRun(run.runId, {}, true)?.steps).toEqual(recorded.steps);
      expect(historyWrites).toHaveBeenCalledTimes(1);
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
      finishUpdateRun(run.runId, { status: "rolled-back", reason: "candidate failed" });
      expect(renderUpdateRunSummary(getUpdateRun(run.runId, {}, true)!)).not.toContain(migration);
      const retryRun = createUpdateRun({ trigger: "cli" });
      await closeOpenClawStateDatabaseAsync();
      const retryTarget = path.join(prefix, "releases", "candidate-retry", "openclaw");
      fs.mkdirSync(retryTarget, { recursive: true });
      const retry = await createTrialPending(
        {
          runId: retryRun.runId,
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
      finishUpdateRun(retryRun.runId, { status: "succeeded" });
      expect(renderUpdateRunSummary(getUpdateRun(retryRun.runId, {}, true)!)).toContain(migration);
      expect(readMachineState("state.upgrade.convergedBuild", { env: state.env })).toBeDefined();
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      expect(planning).toHaveBeenCalledTimes(3);
    },
  );
});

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
    await saveCronJobsStore(store, {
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
        const lock = await acquireGatewayLock({
          env: state.env,
          role: "sqlite-maintenance",
          allowInTests: true,
        });
        try {
          await lock!.run(() =>
            upgradeStateDirectory({ env: state.env, log: { info() {}, warn } }),
          );
        } finally {
          await lock?.release();
        }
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
      const runId = "00000000-0000-4000-8000-000000000092";
      if (trial) {
        using database = new DatabaseSync(statePath);
        const run = createUpdateRunRecordFixture(runId, {
          status: "running",
          phase: "validating",
          finishedAtMs: null,
        });
        executeSqliteQuerySync(
          database,
          getNodeSqliteKysely<Pick<DB, "update_runs">>(database)
            .insertInto("update_runs")
            .values(encodeRun(run, {})),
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
          { runId, target, previous: stateDir, version: "synthetic" },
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
        expect(getUpdateRun(runId, { env }, true)?.configMigrations).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "migration",
              message: expect.stringContaining("agents.entries"),
            }),
          ]),
        );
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
        expect(manifest).toMatchObject({ v: 1, runId });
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
            .prepare(
              "SELECT name FROM pragma_table_info('update_runs') WHERE name = 'config_migrations_json'",
            )
            .get(),
        ).toBeUndefined();
        expect(
          restored.prepare("SELECT status FROM update_runs WHERE run_id = ?").get(runId),
        ).toEqual({ status: "running" });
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
