import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { listAgentIds } from "../agents/agent-scope-config.js";
import { acquireReadOnlyPreparedModelRuntime } from "../agents/prepared-model-runtime.js";
import { retireHeartbeatWithDoctor } from "../commands/doctor-heartbeat-retirement.js";
import { applyLegacyCompatibilityStep } from "../commands/doctor/shared/config-flow-steps.js";
import { normalizeCompatibilityConfigValues } from "../commands/doctor/shared/legacy-config-core-migrate.js";
import { migrateLegacyConfig } from "../commands/doctor/shared/legacy-config-migrate.js";
import { loadCronJobsStore, resolveCronJobsStorePathFromConfig } from "../cron/store.js";
import { loadGatewayStartupConfigSnapshot } from "../gateway/server-startup-config-helpers.js";
import { resolveBundledDirFromPackageRoot } from "../plugins/bundled-dir.js";
import { readPluginDoctorContracts } from "../plugins/doctor-contract-registry.js";
import { resolveProviderChannelLoginChoice } from "../plugins/provider-login-options.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import {
  listConfigCorpusFixtureNames,
  readConfigCorpusFixture,
} from "./config-corpus.test-support.js";
import { createConfigIO } from "./io.js";
import type { OpenClawConfig } from "./types.js";
import { validateConfigObjectWithPlugins } from "./validation.js";

const bundledPluginsDir = resolveBundledDirFromPackageRoot(
  fileURLToPath(new URL("../../", import.meta.url)),
);
if (!bundledPluginsDir) {
  throw new Error("Missing bundled plugin fixtures for startup corpus");
}

const fixtureNames = listConfigCorpusFixtureNames();
const expectations: Record<
  string,
  { providers: string[]; model?: string; sourceConfig?: OpenClawConfig }
> = {
  "agent-override.json": { providers: ["openai", "fixture-provider"] },
  "api-key-no-models.json": { providers: ["openai"] },
  "coach-lassi.json": {
    providers: ["openai"],
    sourceConfig: {
      agents: {
        defaults: {
          models: {
            "openai/gpt-5.4": {
              agentRuntime: { id: "openclaw" },
              params: { responsesServerCompaction: true, responsesCompactEndpoint: true },
            },
          },
        },
      },
    },
  },
  "crossclaw.json": {
    providers: ["openai"],
    sourceConfig: {
      agents: { defaults: { modelPolicy: { allow: ["openai/gpt-5.4"] } } },
      models: { providers: { openai: { baseUrl: "", models: [] } } },
    },
  },
  "custom-models.json": { providers: ["openai"], model: "fixture-model" },
  "empty-providers.json": { providers: ["openai"] },
  "generic-github-token.json": { providers: [] },
  "enabled-only.json": { providers: ["openai"] },
  "falc0n.json": {
    providers: ["openai"],
    sourceConfig: {
      agents: {
        defaults: { modelPolicy: { allow: [] } },
        entries: { main: { model: "openai/gpt-5.4", models: {} } },
      },
    },
  },
  "operator-container.json": {
    providers: ["openai", "xai"],
    model: "grok-4.3",
    sourceConfig: {
      agents: { defaults: { modelPolicy: { allow: ["openai/*"] } } },
      auth: {
        profiles: {
          "openai:fixture3@example.invalid": { provider: "openai", mode: "oauth" },
          "openai:fixture4@example.invalid": { provider: "openai", mode: "oauth" },
        },
      },
    },
  },
  "legacy-roster.json": { providers: ["openai"], model: "gpt-4.1" },
  "models-allow.json": { providers: ["fixture-provider"], model: "fixture-model" },
  "oauth-only.json": { providers: ["openai"] },
  "provider-partially-unavailable.json": { providers: ["openai"], model: "gpt-5.4" },
  "operator-host.json": { providers: ["xai"], model: "grok-4.3" },
  "peanutto.json": {
    providers: ["openai", "xai", "ollama"],
    model: "minimax-m2.7",
  },
};

const tempDirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    await closeOpenClawAgentDatabasesAsync();
    await closeOpenClawStateDatabaseAsync();
    vi.unstubAllEnvs();
    cleanup();
  }),
);

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value));
}

function fixture(prefix: string, isolatedHome = false) {
  const home = tempDirs.make(prefix);
  const stateDir = isolatedHome ? path.join(home, ".openclaw") : home;
  const configPath = path.join(stateDir, "openclaw.json");
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  fs.mkdirSync(stateDir, { recursive: true });
  const createIO = () => createConfigIO({ configPath, env, homedir: () => home, observe: false });
  return { home, stateDir, configPath, env, createIO };
}

function stubEnv(env: NodeJS.ProcessEnv, values: Record<string, string>) {
  Object.assign(env, values);
  for (const [key, value] of Object.entries(values)) {
    vi.stubEnv(key, value);
  }
}

describe("operator config startup corpus", () => {
  it("retains authored heartbeat input and requires Doctor before startup", async () => {
    const { home, configPath, env, createIO } = fixture("openclaw-heartbeat-retirement-");
    const legacy = {
      agents: {
        entries: { main: { workspace: path.join(home, "workspace") } },
        defaults: { heartbeat: { every: "1h", target: "none" } },
      },
    };
    writeJson(configPath, legacy);
    stubEnv(env, { OPENCLAW_STATE_DIR: home });
    const io = createIO();
    const snapshot = await io.readConfigFileSnapshot();
    expect(snapshot.valid).toBe(false);
    expect(snapshot.legacyIssues).toContainEqual(
      expect.objectContaining({
        path: "agents.defaults.heartbeat",
        message: expect.stringContaining("openclaw doctor --fix"),
      }),
    );
    expect(snapshot.sourceConfig.agents?.defaults?.heartbeat).toEqual(
      legacy.agents.defaults.heartbeat,
    );
    expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toEqual(legacy);
    const migrated = await retireHeartbeatWithDoctor(snapshot.sourceConfig, env);
    writeJson(configPath, migrated);
    expect((await io.readConfigFileSnapshot()).valid).toBe(true);
    const { jobs } = await loadCronJobsStore(resolveCronJobsStorePathFromConfig(migrated, env));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      schedule: { kind: "every", everyMs: 3_600_000 },
      payload: { kind: "agentTurn" },
      delivery: { mode: "none" },
    });
  });

  it("preserves ambient channel ownership when retiring Copilot discovery", async () => {
    const { home, configPath, env, createIO } = fixture("openclaw-copilot-owner-");
    writeJson(configPath, {
      agents: { list: [{ id: "worker", default: true }, { id: "other" }] },
      plugins: {
        entries: {
          discord: { enabled: true },
          "github-copilot": { config: { discovery: { enabled: false } } },
        },
      },
    });
    stubEnv(env, {
      OPENCLAW_STATE_DIR: home,
      DISCORD_BOT_TOKEN: "synthetic-token",
      OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      OPENCLAW_BUNDLED_PLUGINS_DIR: bundledPluginsDir,
    });
    const snapshot = await createIO().readConfigFileSnapshot();
    expect(snapshot.valid).toBe(false);
    const migrated = migrateLegacyConfig(snapshot.sourceConfig, {
      sourceConfigBeforeMigrations: snapshot.sourceConfigBeforeMigrations,
      pluginCompatibility: await readPluginDoctorContracts({
        config: snapshot.sourceConfig,
        env,
        surface: "configRepair",
      }),
    });
    const validated = validateConfigObjectWithPlugins(migrated.config, { env });
    expect(validated.ok).toBe(true);
    expect(validated.ok && validated.config.bindings).toContainEqual({
      agentId: "worker",
      match: { channel: "discord", accountId: "*" },
    });
  });

  it.each([false, null])(
    "retains included Copilot discovery.enabled=%j until Doctor migrates it",
    async (enabled) => {
      const { home, configPath, env, createIO } = fixture("openclaw-copilot-migration-");
      const legacy = {
        plugins: {
          entries: { "github-copilot": { enabled: true, config: { discovery: { enabled } } } },
        },
      };
      writeJson(path.join(home, "copilot.json"), legacy);
      writeJson(configPath, { $include: "copilot.json" });
      const snapshot = await createIO().readConfigFileSnapshot();
      expect(snapshot.valid).toBe(false);
      expect(snapshot.sourceConfig.plugins?.entries?.["github-copilot"]?.config).toEqual({
        discovery: { enabled },
      });
      const repaired = migrateLegacyConfig(snapshot.sourceConfig, {
        sourceConfigBeforeMigrations: snapshot.sourceConfigBeforeMigrations,
        pluginCompatibility: await readPluginDoctorContracts({
          config: snapshot.sourceConfig,
          env,
          surface: "configRepair",
        }),
      });
      expect(repaired.config?.plugins?.entries?.["github-copilot"]).toEqual({
        enabled: true,
        config: {},
      });
      expect(
        migrateLegacyConfig(repaired.config, {
          sourceConfigBeforeMigrations: repaired.config,
          pluginCompatibility: await readPluginDoctorContracts({
            config: repaired.config ?? undefined,
            env,
            surface: "configRepair",
          }),
        }).changes,
      ).toEqual([]);
      expect(JSON.parse(fs.readFileSync(path.join(home, "copilot.json"), "utf8"))).toEqual(legacy);
    },
  );

  it.each(fixtureNames)(
    "%s loads, prepares model rows, and offers provider login",
    async (name) => {
      const { home, stateDir, configPath, env, createIO } = fixture(
        "openclaw-config-corpus-",
        true,
      );
      stubEnv(env, {
        HOME: home,
        USERPROFILE: home,
        OPENCLAW_TEST_HOME: home,
        OPENCLAW_STATE_DIR: stateDir,
        OPENCLAW_CONFIG_PATH: configPath,
        OPENCLAW_BUNDLED_PLUGINS_DIR: bundledPluginsDir,
        OPENCLAW_DISABLE_BUNDLED_PLUGINS: "0",
      });
      const pluginDir = path.join(home, "external-plugin");
      fs.mkdirSync(pluginDir);
      writeJson(path.join(pluginDir, "openclaw.plugin.json"), {
        id: "fixture-extension",
        configSchema: {
          type: "object",
          additionalProperties: false,
          properties: { apiKey: { type: "string" } },
        },
      });
      fs.writeFileSync(
        path.join(pluginDir, "index.ts"),
        'export default { id: "fixture-extension", register() {} };\n',
      );

      // Relocate sanitized operator paths without removing their config contracts.
      const raw: unknown = JSON.parse(readConfigCorpusFixture(name), (_key, value: unknown) =>
        typeof value === "string" && value.startsWith("/home/fixture/")
          ? path.join(home, value.slice("/home/fixture/".length))
          : value,
      );
      writeJson(configPath, raw);
      const io = createIO();
      const snapshot = await io.readConfigFileSnapshot();
      const migrated = applyLegacyCompatibilityStep({
        snapshot,
        contracts: await readPluginDoctorContracts({
          config: snapshot.sourceConfig,
          env,
          surface: "configRepair",
        }),
        state: {
          cfg: snapshot.sourceConfig,
          candidate: snapshot.sourceConfig,
          pendingChanges: false,
          fixHints: [],
        },
        shouldRepair: true,
        doctorFixCommand: "openclaw doctor --fix",
      });
      const normalized = await normalizeCompatibilityConfigValues(migrated.state.candidate, {
        sourceRaw: snapshot.parsed,
      });
      const retired = await retireHeartbeatWithDoctor(normalized.config, env);
      writeJson(configPath, retired);
      const startup = await loadGatewayStartupConfigSnapshot({
        initialSnapshotRead: await io.readConfigFileSnapshotWithPluginMetadata(),
        minimalTestGateway: false,
        ambientEnvTriggers: "suppress",
        log: console,
      });
      const config = startup.snapshot.config;
      if (normalized.config.agents?.defaults?.heartbeat) {
        const cron = await loadCronJobsStore(resolveCronJobsStorePathFromConfig(config, env));
        expect(cron.jobs).toContainEqual(
          expect.objectContaining({
            agentId: "main",
            payload: expect.objectContaining({ kind: "agentTurn" }),
          }),
        );
        if (name === "peanutto.json") {
          expect(cron.jobs).toContainEqual(
            expect.objectContaining({
              agentId: "main",
              schedule: expect.objectContaining({ kind: "every", everyMs: 3_600_000 }),
              sessionTarget: "isolated",
              activeHours: { start: "08:00", end: "23:00", timezone: "UTC" },
              delivery: { mode: "none", directPolicy: "allow" },
            }),
          );
        }
      }
      Object.assign(env, config.env?.vars);
      if (
        [
          "enabled-only.json",
          "api-key-no-models.json",
          "oauth-only.json",
          "peanutto.json",
        ].includes(name)
      ) {
        expect(startup.snapshot.sourceConfig.models?.providers?.openai).not.toHaveProperty(
          "models",
        );
      }
      const expected = expectations[name]!;
      if (name === "peanutto.json") {
        expect(startup.snapshot.sourceConfig.models?.providers?.openai?.apiKey).toBe(
          "FAKE_CONFIG_CORPUS_CREDENTIAL",
        );
      }
      if (expected.sourceConfig) {
        expect(startup.snapshot.sourceConfig).toMatchObject(expected.sourceConfig);
      }
      const agentIds = listAgentIds(config);
      expect(agentIds.length).toBeGreaterThan(0);
      if (name === "legacy-roster.json") {
        expect([...migrated.changeLines, ...normalized.changes].length).toBeGreaterThan(0);
        expect(config.agents?.entries?.main).toBeDefined();
        expect(config.agents?.entries?.main?.model).toBe("openai/gpt-4.1");
      }

      for (const agentId of agentIds) {
        const workspaceDir = path.join(home, "workspaces", agentId);
        const lease = await acquireReadOnlyPreparedModelRuntime(
          {
            config,
            agentId,
            agentDir: path.join(stateDir, "agents", agentId, "agent"),
            workspaceDir,
            env,
            readOnly: true,
            skipCredentials: name !== "generic-github-token.json",
          },
          { catalogMode: name === "generic-github-token.json" ? "live" : "static" },
        );
        try {
          const catalog =
            name === "generic-github-token.json"
              ? await lease.snapshot.loadFullModelCatalog!({ refresh: true })
              : lease.snapshot.modelCatalog;
          if (name === "generic-github-token.json") {
            expect(catalog.providerOutcomes ?? []).not.toContainEqual(
              expect.objectContaining({ provider: "github-copilot" }),
            );
            expect(catalog.refreshFailed).toBeUndefined();
          }
          for (const provider of expected.providers) {
            expect(catalog.entries, `${name}: ${agentId} must expose ${provider}`).toContainEqual(
              expect.objectContaining({ provider }),
            );
          }
          if (expected.model) {
            expect(catalog.entries).toContainEqual(expect.objectContaining({ id: expected.model }));
          }
          const login = resolveProviderChannelLoginChoice(undefined, { config, env, workspaceDir });
          expect(login.status).toBe("providers");
          if (login.status === "providers") {
            expect(login.providers.length).toBeGreaterThan(0);
          }
        } finally {
          await lease[Symbol.asyncDispose]();
        }
      }
    },
  );
});
