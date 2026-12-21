import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { readAdmittedConfigSnapshot } from "../commands/config-preflight-snapshot.js";
import * as automaticConfigRepair from "../commands/doctor/shared/automatic-config-repair.js";
import { createConfigIO } from "../config/io.factory.js";
import { hashConfigRaw } from "../config/io.read-helpers.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import * as processRole from "../infra/database-engine/admission-scope.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { renderUpdateRunSummary } from "../infra/update-run-notice.js";
import * as updateRunReader from "../infra/update-run-reader.js";
import { getUpdateRunAsync } from "../infra/update-run-reader.js";
import { settleTrialHistory } from "../infra/update-run-trial.js";
import * as updateRunWrites from "../infra/update-run-write.async.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createTrialPending, resolvePrefix, writeTrial } from "../update/store.js";
import { resolveRuntimeServiceBuildId, VERSION } from "../version.js";
import { withAgentDatabaseStartupAdmission } from "./agent-database-startup.js";
import { withLiveStateReads } from "./artifact-preserving-state-reads.js";
import { closeOpenClawAgentDatabasesAsync } from "./openclaw-agent-db-lifecycle.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
import {
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
} from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import { withUpgradeLock } from "./state-upgrade-lock.test-support.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";
import { recordCommittedTrialConvergence, upgradeStateDirectory } from "./state-upgrade.js";

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    closeOpenClawStateDatabaseForTest();
    vi.restoreAllMocks();
    cleanup();
  }),
);

const startupPrimaryConfig: OpenClawConfig = {
  gateway: { mode: "local" },
  plugins: { enabled: false },
  models: {
    providers: {
      "local-fixture": {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        models: [
          {
            id: "local",
            name: "Local fixture",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 8192,
            maxTokens: 1024,
          },
        ],
      },
    },
  },
};

it("keeps unrelated legacy repair admissible without implicit-era evidence", async () => {
  await withOpenClawTestState({ label: "boot-primary-independent-repair" }, async (state) => {
    await state.writeConfig({
      ...startupPrimaryConfig,
      agents: { defaults: { utilityModel: "local-fixture/local" } },
      session: { idleMinutes: 45 },
    });
    await withUpgradeLock(state.env, async (lock) => {
      const result = await lock.run(() =>
        upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
      );
      expect(result.status).not.toBe("refused");
    });
    const saved = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
    expect(saved).toHaveProperty("session.reset.idleMinutes", 45);
    expect(saved.session).not.toHaveProperty("idleMinutes");
  });
});

it("records committed startup config repairs in the originating update run", async () => {
  await withOpenClawTestState({ label: "startup-update-config-receipt" }, async (state) => {
    const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
    await state.writeConfig({
      ...startupPrimaryConfig,
      agents: { defaults: { utilityModel: "local-fixture/local" } },
      session: { idleMinutes: 45 },
    });
    const options = { env };
    const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, options);
    const prefix = resolvePrefix(env);
    const target = path.join(prefix, "releases", "startup-config-receipt", "openclaw");
    fs.mkdirSync(target, { recursive: true });
    const pending = await createTrialPending(
      { runId: run.runId, target, previous: state.stateDir, version: VERSION },
      prefix,
    );
    await writeTrial({ ...pending, phase: "trial" }, prefix);
    const writeIntentReceipt = vi.fn();
    const recordStep = updateRunWrites.recordUpdateRunStepAsync;
    vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync").mockImplementation(
      async (runId, step, writeOptions) => {
        if (
          step.step.startsWith("doctor-config:gateway-startup:") &&
          step.status === "skipped"
        ) {
          writeIntentReceipt(step);
        }
        return recordStep(runId, step, writeOptions);
      },
    );

    await withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));
    expect(writeIntentReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        status: "skipped",
        configChange: { kind: "key", key: "session" },
        configValueHash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      }),
    );
    const receipts = (await getUpdateRunAsync(run.runId, options))?.steps.filter((step) =>
      step.step.startsWith("doctor-config:gateway-startup:"),
    );
    expect(
      receipts?.some(
        (step) => step.configChange?.kind === "key" && step.configChange.key === "session",
      ),
    ).toBe(true);
    expect(new Set(receipts?.map((step) => step.step)).size).toBe(receipts?.length);
    expect(receipts?.every((step) => step.status === "in_progress")).toBe(true);
    expect(receipts?.every((step) => /^[0-9a-f]{64}$/u.test(step.configValueHash ?? ""))).toBe(
      true,
    );
    const storedTrial = JSON.parse(
      fs.readFileSync(path.join(prefix, "releases", ".trial"), "utf8"),
    );
    expect(Object.keys(storedTrial).toSorted()).toEqual(
      Object.keys({ ...pending, phase: "trial" }).toSorted(),
    );

    await writeTrial(
      { ...pending, phase: "committed", outcome: { status: "succeeded", at: Date.now() } },
      prefix,
    );
    await recordCommittedTrialConvergence();
    await settleTrialHistory(
      { ...pending, phase: "committed", outcome: { status: "succeeded", at: Date.now() } },
      { runningVersion: VERSION, booted: true, serviceRunning: true, coreReady: true },
      env,
    );

    const completed = (await getUpdateRunAsync(run.runId, options))?.steps.filter((step) =>
      step.step.startsWith("doctor-config:gateway-startup:"),
    );
    const sessionReceipt = completed?.filter(
      (step) => step.configChange?.kind === "key" && step.configChange.key === "session",
    );
    expect(sessionReceipt).toHaveLength(1);
    expect(completed?.every((step) => step.status === "completed")).toBe(true);
    expect(sessionReceipt?.[0]).toMatchObject({
      status: "completed",
      configChange: { kind: "key", key: "session" },
      detail: "Doctor changed config key: session.",
    });
  });
});

it("does not record a config receipt when startup compensates its repair", async () => {
  await withOpenClawTestState({ label: "startup-update-config-rollback" }, async (state) => {
    const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
    const config = {
      ...startupPrimaryConfig,
      agents: { defaults: { utilityModel: "local-fixture/local" } },
      session: { idleMinutes: 45 },
    };
    await state.writeConfig(config);
    const original = fs.readFileSync(state.configPath, "utf8");
    const commit = automaticConfigRepair.commitAutomaticConfigRepair;
    vi.spyOn(automaticConfigRepair, "commitAutomaticConfigRepair").mockImplementation(
      async (...args) => {
        await commit(...args);
        fs.writeFileSync(state.configPath, original);
      },
    );
    const options = { env };
    const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, options);
    const prefix = resolvePrefix(env);
    const target = path.join(prefix, "releases", "startup-config-rollback", "openclaw");
    fs.mkdirSync(target, { recursive: true });
    const pending = await createTrialPending(
      { runId: run.runId, target, previous: state.stateDir, version: VERSION },
      prefix,
    );
    await writeTrial({ ...pending, phase: "trial" }, prefix);

    await withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));

    expect(fs.readFileSync(state.configPath, "utf8")).toBe(original);
    const receipts = (await getUpdateRunAsync(run.runId, options))?.steps.filter((step) =>
      step.step.startsWith("doctor-config:gateway-startup:"),
    );
    expect(
      receipts?.some(
        (step) =>
          step.status === "skipped" &&
          step.configChange?.kind === "key" &&
          step.configChange.key === "session",
      ),
    ).toBe(true);
    expect(receipts?.every((step) => step.status === "skipped")).toBe(true);
  });
});

it("keeps startup config repairs available when update history writes fail", async () => {
  await withOpenClawTestState(
    { label: "startup-update-config-receipt-write-failure" },
    async (state) => {
      const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
      await state.writeConfig({
        ...startupPrimaryConfig,
        agents: { defaults: { utilityModel: "local-fixture/local" } },
        session: { idleMinutes: 45 },
      });
      const options = { env };
      const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, options);
      const prefix = resolvePrefix(env);
      const target = path.join(
        prefix,
        "releases",
        "startup-config-receipt-write-failure",
        "openclaw",
      );
      fs.mkdirSync(target, { recursive: true });
      const trial = await createTrialPending(
        { runId: run.runId, target, previous: state.stateDir, version: VERSION },
        prefix,
      );
      await writeTrial({ ...trial, phase: "trial" }, prefix);
      vi.spyOn(updateRunWrites, "recordUpdateRunStepAsync").mockRejectedValue(
        new Error("synthetic update-run write refusal"),
      );

      await withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));

      const saved = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
      expect(saved).toHaveProperty("session.reset.idleMinutes", 45);
      expect(saved.session).not.toHaveProperty("idleMinutes");
      const storedTrial = JSON.parse(
        fs.readFileSync(path.join(prefix, "releases", ".trial"), "utf8"),
      );
      expect(storedTrial).not.toHaveProperty("startupConfigReceipts");
    },
  );
});

it("keeps startup config repairs available when update history cannot be read", async () => {
  await withOpenClawTestState(
    { label: "startup-update-config-history-read-failure" },
    async (state) => {
      const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
      await state.writeConfig({
        ...startupPrimaryConfig,
        agents: { defaults: { utilityModel: "local-fixture/local" } },
        session: { idleMinutes: 45 },
      });
      const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, { env });
      const prefix = resolvePrefix(env);
      const target = path.join(
        prefix,
        "releases",
        "startup-config-history-read-failure",
        "openclaw",
      );
      fs.mkdirSync(target, { recursive: true });
      const trial = await createTrialPending(
        { runId: run.runId, target, previous: state.stateDir, version: VERSION },
        prefix,
      );
      await writeTrial({ ...trial, phase: "trial" }, prefix);
      vi.spyOn(updateRunReader, "getUpdateRunAsync").mockRejectedValue(
        new Error("synthetic update history read failure"),
      );

      await withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));

      const saved = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
      expect(saved).toHaveProperty("session.reset.idleMinutes", 45);
      expect(saved.session).not.toHaveProperty("idleMinutes");
    },
  );
});

it.each(["pending", "skipped"] as const)(
  "settles an interrupted %s startup receipt from the committed config value",
  async (status) => {
    await withOpenClawTestState(
      { label: "startup-update-config-receipt-recovery" },
      async (state) => {
        const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
        const repairedConfig = {
          ...startupPrimaryConfig,
          session: { reset: { idleMinutes: 45 } },
        };
        await state.writeConfig(repairedConfig);
        const options = { env };
        const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, options);
        const prefix = resolvePrefix(env);
        const target = path.join(prefix, "releases", "startup-config-receipt-recovery", "openclaw");
        fs.mkdirSync(target, { recursive: true });
        const trial = await createTrialPending(
          { runId: run.runId, target, previous: state.stateDir, version: VERSION },
          prefix,
        );
        await writeTrial({ ...trial, phase: "trial" }, prefix);
        const change = { kind: "key" as const, key: "session" };
        await updateRunWrites.recordUpdateRunStepAsync(
          run.runId,
          {
            step:
              "doctor-config:gateway-startup:" + hashConfigRaw(JSON.stringify(change)).slice(0, 16),
            status,
            detail: "Doctor changed config key: session.",
            configChange: change,
            configValueHash: hashConfigRaw(run.runId + ":" + JSON.stringify(repairedConfig.session)),
          },
          options,
        );

        await withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));

        const recovered = (await getUpdateRunAsync(run.runId, options))?.steps.find((step) =>
          step.step.startsWith("doctor-config:gateway-startup:"),
        );
        expect(recovered).toMatchObject({ status: "in_progress", configChange: change });
      },
    );
  },
);

it.each([
  { status: "skipped", expected: "skipped" },
  { status: "in_progress", expected: "failed" },
] as const)("settles a $status startup config receipt after rollback", async ({ status, expected }) => {
  await withOpenClawTestState(
    { label: "startup-update-config-rollback-history" },
    async (state) => {
      const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
      const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, { env });
      const configChange = { kind: "key" as const, key: "session" };
      const step = {
        step:
          "doctor-config:gateway-startup:" +
          hashConfigRaw(JSON.stringify(configChange)).slice(0, 16),
        status,
        detail: "Doctor changed config key: session.",
        configChange,
        configValueHash: hashConfigRaw(
          run.runId + ":" + JSON.stringify({ reset: { idleMinutes: 45 } }),
        ),
      };
      await updateRunWrites.recordUpdateRunStepAsync(run.runId, step, { env });
      const prefix = resolvePrefix(env);
      const target = path.join(prefix, "releases", "startup-config-rollback-history", "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const trial = await createTrialPending(
        { runId: run.runId, target, previous: state.stateDir, version: VERSION },
        prefix,
      );
      await settleTrialHistory(
        {
          ...trial,
          phase: "rolled-back",
          outcome: { status: "rolled-back", reason: "candidate startup failed", at: Date.now() },
        },
        { runningVersion: VERSION, booted: true, serviceRunning: true, coreReady: true },
        env,
      );

      const rolledBack = await getUpdateRunAsync(run.runId, { env });
      const receipt = rolledBack?.steps.find((candidate) => candidate.step === step.step);
      expect(rolledBack?.status).toBe("failed");
      expect(receipt?.status).toBe(expected);
      expect(renderUpdateRunSummary(rolledBack!)).not.toContain("Settings changed:");
    },
  );
});

it("skips a startup receipt when the current config differs from the committed value", async () => {
  await withOpenClawTestState(
    { label: "startup-update-config-receipt-mismatch" },
    async (state) => {
      const env = { ...state.env, OPENCLAW_LAUNCHER_IPC: "1" };
      const currentConfig = {
        ...startupPrimaryConfig,
        session: { reset: { idleMinutes: 90 } },
      };
      await state.writeConfig(currentConfig);
      const options = { env };
      const run = await updateRunWrites.createUpdateRunAsync({ trigger: "cli" }, options);
      const prefix = resolvePrefix(env);
      const target = path.join(prefix, "releases", "startup-config-receipt-mismatch", "openclaw");
      fs.mkdirSync(target, { recursive: true });
      const trial = await createTrialPending(
        { runId: run.runId, target, previous: state.stateDir, version: VERSION },
        prefix,
      );
      await writeTrial({ ...trial, phase: "trial" }, prefix);
      const change = { kind: "key" as const, key: "session" };
      await updateRunWrites.recordUpdateRunStepAsync(
        run.runId,
        {
          step:
            "doctor-config:gateway-startup:" + hashConfigRaw(JSON.stringify(change)).slice(0, 16),
          status: "pending",
          detail: "Doctor changed config key: session.",
          configChange: change,
          configValueHash: hashConfigRaw(
            run.runId + ":" + JSON.stringify({ reset: { idleMinutes: 45 } }),
          ),
        },
        options,
      );

      await withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));

      const recovered = (await getUpdateRunAsync(run.runId, options))?.steps.find((step) =>
        step.step.startsWith("doctor-config:gateway-startup:"),
      );
      expect(recovered).toMatchObject({ status: "skipped", configChange: change });
    },
  );
});

it.each([
  { version: undefined, appVersion: undefined, pins: false },
  { version: undefined, appVersion: "2026.11.6", pins: true },
  { version: undefined, appVersion: "2026.11.13", pins: false },
  { version: undefined, appVersion: VERSION, pins: false },
  { version: undefined, appVersion: null, pins: false },
  { version: "2026.11.5", appVersion: undefined, pins: true },
  { version: "2026.11.6", appVersion: undefined, pins: true },
  { version: "2026.11.7", appVersion: "2026.11.6", pins: false },
])(
  "preserves a startup primary only with implicit-era evidence: %j",
  async ({ version, appVersion, pins }) => {
    await withOpenClawTestState({ label: "boot-primary-evidence" }, async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      if (appVersion !== undefined) {
        const database = openOpenClawStateDatabase({ env: state.env });
        database.db
          .prepare("UPDATE schema_meta SET app_version = ? WHERE meta_key = 'primary'")
          .run(appVersion);
        await closeOpenClawStateDatabaseAsync();
      }
      const input = JSON.stringify({
        ...startupPrimaryConfig,
        ...(version ? { meta: { lastTouchedVersion: version } } : {}),
      });
      fs.writeFileSync(state.configPath, input);
      const io = createConfigIO({
        env: state.env,
        configPath: state.configPath,
        observe: false,
        pluginValidation: "core-only",
      });
      await io.writeConfigFile({
        ...JSON.parse(input),
        gateway: { mode: "local", port: 19097 },
      });
      const authored = fs.readFileSync(state.configPath, "utf8");
      expect(JSON.parse(authored).agents?.defaults?.model).toBeUndefined();
      expect(JSON.parse(authored).meta?.lastTouchedVersion).toBe(
        version === "2026.11.7" ? VERSION : version,
      );
      const info = vi.fn();
      await withUpgradeLock(state.env, async (lock) => {
        const result = await lock.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info, warn() {} } }),
        );
        expect(result.status).not.toBe("refused");
      });
      const saved = fs.readFileSync(state.configPath, "utf8");
      if (pins) {
        expect(JSON.parse(saved)).toHaveProperty(
          "agents.defaults.model.primary",
          "local-fixture/local",
        );
        if (!version) {
          expect(info).toHaveBeenCalledWith(
            expect.stringMatching(/local-fixture\/local.*unstamped.*2026.11.6.*change/i),
          );
        }
      } else {
        expect(saved).toBe(authored);
        expect(fs.readFileSync(`${state.configPath}.bak`, "utf8")).toBe(input);
      }
    });
  },
);

it.each([false, true])(
  "keeps the primary unset on a second boot (missing app version: %s)",
  async (missingVersion) => {
    await withOpenClawTestState({ label: "boot-primary-restart" }, async (state) => {
      await state.writeConfig(startupPrimaryConfig);
      const authored = fs.readFileSync(state.configPath, "utf8");
      const readSnapshot = async () => ({
        snapshot: await createConfigIO({
          env: state.env,
          configPath: state.configPath,
          observe: false,
          pluginValidation: "core-only",
        }).readConfigFileSnapshot(),
      });
      await readAdmittedConfigSnapshot({ env: state.env, readSnapshot });
      const database = openOpenClawStateDatabase({ env: state.env });
      if (missingVersion) {
        database.db
          .prepare("UPDATE schema_meta SET app_version = NULL WHERE meta_key = 'primary'")
          .run();
      }
      expect(fs.existsSync(state.statePath("state", "openclaw.sqlite"))).toBe(true);
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      await withUpgradeLock(state.env, async (lock) => {
        const result = await lock.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
        );
        expect(result.status).not.toBe("refused");
      });
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
    });
  },
);

it("warns which implicit primary needs a writable config and continues startup", async () => {
  await withOpenClawTestState(
    {
      label: "boot-primary-readonly",
      env: { OPENAI_API_KEY: "synthetic-openai-key", OPENCLAW_CONFIG_READONLY: "1" },
    },
    async (state) => {
      await state.writeConfig({ plugins: { enabled: false } });
      const database = openOpenClawStateDatabase({ env: state.env });
      database.db
        .prepare("UPDATE schema_meta SET app_version = ? WHERE meta_key = 'primary'")
        .run("2026.11.6");
      await closeOpenClawStateDatabaseAsync();
      const authored = JSON.stringify({ plugins: { enabled: false } });
      fs.writeFileSync(state.configPath, authored);
      const warn = vi.fn();
      await withUpgradeLock(state.env, async (lock) => {
        const result = await lock.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn } }),
        );
        expect(result.status).not.toBe("refused");
      });
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(authored);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/read-only.*openai\/gpt-6-astra.*openclaw doctor --fix/),
      );
    },
  );
});

it.each([
  { name: "without a key", apiKey: undefined, layout: "inline", trial: false },
  { name: "with a key", apiKey: "synthetic-provider-key", layout: "inline", trial: false },
  { name: "beside an external config", apiKey: undefined, layout: "external", trial: false },
  { name: "inside the workspace", apiKey: undefined, layout: "workspace", trial: false },
  { name: "with a missing include", apiKey: undefined, layout: "missing", trial: false },
  { name: "during a managed trial", apiKey: undefined, layout: "inline", trial: true },
])(
  "reopens published state after provider config admission $name",
  async ({ apiKey, layout, trial }) => {
    vi.spyOn(processRole, "getDatabaseProcessRole").mockReturnValue("gateway");
    const root = dirs.make("state-upgrade-reader-");
    const stateDir = path.join(root, "state");
    const configDir = layout === "external" ? path.join(root, "config") : stateDir;
    const workspace = path.join(stateDir, "workspace");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(workspace, { recursive: true });
    const env = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(configDir, "openclaw.json"),
      OPENCLAW_LAUNCHER_IPC: trial ? "1" : undefined,
    };
    const models = {
      providers: { openai: { baseUrl: "https://api.openai.com/v1", apiKey, models: [] } },
    };
    const include = layout === "external" ? "models.json" : "workspace/models.json";
    const includePath = path.join(configDir, include);
    if (layout !== "inline" && layout !== "missing") {
      fs.writeFileSync(includePath, JSON.stringify(models));
    }
    const authored = JSON.stringify({
      gateway: { mode: "local" },
      agents: { defaults: { workspace } },
      models: layout === "inline" ? models : { $include: include },
      ...(trial ? { meta: { lastTouchedVersion: "9999.1.1" } } : {}),
    });
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, authored);
    fs.mkdirSync(path.join(stateDir, "state"));
    {
      using db = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(getOpenClawStatePredecessorSchema(41));
      db.exec(`PRAGMA user_version = 41;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 41, 1, 1);
        INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '41', 1);`);
      db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run(
        "auth.sharedStore",
        JSON.stringify({ location: "state-db" }),
        1,
      );
    }
    const target = path.join("releases", "startup-release", "openclaw");
    const manifestFile = path.join(resolvePrefix(env), "releases", "startup-release", ".restore");
    if (trial) {
      fs.mkdirSync(path.join(resolvePrefix(env), target), { recursive: true });
      const pending = await createTrialPending(
        {
          runId: "startup-trial",
          target,
          previous: stateDir,
          version: VERSION,
          buildId: resolveRuntimeServiceBuildId() ?? undefined,
        },
        resolvePrefix(env),
      );
      await writeTrial({ ...pending, phase: "trial" }, resolvePrefix(env));
    }

    await withLiveStateReads(async () => {
      if (layout === "missing") {
        await expect(
          upgradeStateOnGatewayStart(env, ({ mode }) => mode === "local"),
        ).rejects.toMatchObject({
          code: 78,
        });
        using original = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
        expect(original.prepare("PRAGMA user_version").get()).toEqual({
          user_version: 41,
        });
        expect(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8")).toBe(authored);
        return;
      }
      await upgradeStateOnGatewayStart(env, ({ mode }) => mode === "local");
      expect(fs.readdirSync(stateDir).some((name) => name.startsWith(".upgrade-"))).toBe(false);
      expect(JSON.parse(fs.readFileSync(env.OPENCLAW_CONFIG_PATH, "utf8"))).toMatchObject({
        ...JSON.parse(authored),
        ...(trial ? { meta: { lastTouchedVersion: VERSION } } : {}),
      });
      if (layout !== "inline") {
        expect(fs.readFileSync(includePath, "utf8")).toBe(JSON.stringify(models));
      }
      if (trial) {
        const encoded = fs.readFileSync(manifestFile, "utf8");
        const manifest = JSON.parse(encoded);
        expect(manifest.runId).toBe("startup-trial");
        const configPreimage = manifest.files.find(
          (entry: { live: string }) => entry.live === env.OPENCLAW_CONFIG_PATH,
        ).preimage;
        expect(fs.readFileSync(configPreimage, "utf8")).toBe(authored);
        const previous = manifest.files.find(
          (entry: { live: string }) =>
            entry.live === path.join(stateDir, "state", "openclaw.sqlite"),
        ).preimage;
        using original = new DatabaseSync(previous, { readOnly: true });
        expect(original.prepare("PRAGMA user_version").get()?.user_version).toBe(41);
        await upgradeStateOnGatewayStart(env, () => true);
        expect(fs.readFileSync(manifestFile, "utf8")).toBe(encoded);
      } else {
        expect(fs.existsSync(manifestFile)).toBe(false);
      }
      using runtime = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"));
      runtime.exec("PRAGMA journal_mode = WAL");
      await expect(prepareSharedAuthStoreOwnership(env)).resolves.toEqual({ location: "state-db" });
    });
  },
);

it.each([true, false])(
  "publishes an empty converged trial plan only for an admitted start (%s)",
  async (admits) => {
    const stateDir = dirs.make("state-upgrade-empty-restore-");
    const env = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
      OPENCLAW_LAUNCHER_IPC: "1",
    };
    openClientCredentialCustody(env, { createIfMissing: true })?.close();
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, '{"gateway":{"mode":"local"}}');
    fs.mkdirSync(path.join(stateDir, "state"));
    const file = path.join(stateDir, "state", "openclaw.sqlite");
    {
      using db = new DatabaseSync(file);
      db.exec(OPENCLAW_STATE_SCHEMA_SQL);
      db.exec(`PRAGMA user_version = ${OPENCLAW_STATE_SCHEMA_VERSION};
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', ${OPENCLAW_STATE_SCHEMA_VERSION}, 1, 1);
        INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '${OPENCLAW_STATE_SCHEMA_VERSION}', 1);`);
      runSqliteImmediateTransactionSync(db, () =>
        bindFreshClientCredentialStore(db, { env, path: file }),
      );
    }
    await withEnvAsync({ ...env, OPENCLAW_LAUNCHER_IPC: undefined }, () =>
      upgradeStateOnGatewayStart(process.env, () => true),
    );
    await closeOpenClawStateDatabaseAsync();
    const original = fs.readFileSync(file);
    const target = path.join("releases", "empty-release", "openclaw");
    fs.mkdirSync(path.join(resolvePrefix(env), target), { recursive: true });
    const pending = await createTrialPending(
      {
        runId: "empty-trial",
        target,
        previous: stateDir,
        version: VERSION,
        buildId: resolveRuntimeServiceBuildId() ?? undefined,
      },
      resolvePrefix(env),
    );
    await writeTrial({ ...pending, phase: "trial" }, resolvePrefix(env));
    await upgradeStateOnGatewayStart(env, () => admits);
    const manifest = path.join(resolvePrefix(env), "releases", "empty-release", ".restore");
    if (admits) {
      expect(JSON.parse(fs.readFileSync(manifest, "utf8"))).toEqual({
        v: 1,
        runId: "empty-trial",
        files: [],
      });
    } else {
      expect(fs.existsSync(manifest)).toBe(false);
    }
    expectBytesEqual(fs.readFileSync(file), original, "converged state database");
  },
);

it.each(["canary", "trial", "unreadable trial record"] as const)(
  "refuses a malformed agent store in a release %s before migrating healthy stores",
  async (release) => {
    vi.spyOn(processRole, "getDatabaseProcessRole").mockReturnValue("gateway");
    const stateDir = path.join(dirs.make("state-upgrade-release-corrupt-"), "state");
    const env = {
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_CONFIG_PATH: path.join(stateDir, "openclaw.json"),
    };
    const beta = path.join(stateDir, "agents", "beta", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(beta), { recursive: true });
    fs.mkdirSync(path.join(stateDir, "state"));
    fs.writeFileSync(
      env.OPENCLAW_CONFIG_PATH,
      JSON.stringify({ gateway: { mode: "local" }, agents: { entries: { main: {}, beta: {} } } }),
    );
    const shared = path.join(stateDir, "state", "openclaw.sqlite");
    {
      using db = new DatabaseSync(shared);
      db.exec(getOpenClawStatePredecessorSchema(41));
      db.exec(`PRAGMA user_version = 41;
        INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at)
          VALUES ('primary', 'global', 41, 1, 1);`);
    }
    {
      using db = new DatabaseSync(beta);
      db.exec("CREATE TABLE rows (v)");
    }
    const fd = fs.openSync(beta, "r+");
    fs.writeSync(fd, Buffer.alloc(400, 0xff), 0, 400, 100);
    fs.closeSync(fd);
    if (release === "unreadable trial record") {
      fs.mkdirSync(path.join(resolvePrefix(env), "releases"), { recursive: true });
      fs.writeFileSync(path.join(resolvePrefix(env), "releases", ".trial"), "{ not json");
    }
    if (release === "trial") {
      const target = path.join("releases", "corrupt-release", "openclaw");
      fs.mkdirSync(path.join(resolvePrefix(env), target), { recursive: true });
      const pending = await createTrialPending(
        { runId: "corrupt-trial", target, previous: stateDir, version: VERSION },
        resolvePrefix(env),
      );
      await writeTrial({ ...pending, phase: "trial" }, resolvePrefix(env));
    }
    const start = () => withLiveStateReads(() => upgradeStateOnGatewayStart(env, () => true));
    await expect(
      release === "canary"
        ? withAgentDatabaseStartupAdmission(start, { updateCanary: true })
        : start(),
    ).rejects.toThrow(
      `Cannot inspect database ${beta}. Stop the Gateway, back up this database and its SQLite sidecars, then run "openclaw doctor --session-sqlite recover --session-sqlite-agent beta"`,
    );
    using original = new DatabaseSync(shared, { readOnly: true });
    expect(original.prepare("PRAGMA user_version").get()).toEqual({ user_version: 41 });
  },
);
