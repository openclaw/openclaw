import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { readConfigFileSnapshot } from "../../../config/config.js";
import { createConfigIO } from "../../../config/io.factory.js";
import {
  collectEnvSecretRefIds,
  createConfigResolutionFacts,
  getResolvedConfigEnvSecretRef,
  setConfigResolutionFacts,
} from "../../../config/resolution-facts.js";
import { writeOpenClawConfig } from "../../../config/test-helpers.js";
import type { ConfigFileSnapshot } from "../../../config/types.js";
import {
  readDeferredPluginMigrations,
  recordDeferredPluginMigrations,
} from "../../../infra/deferred-plugin-migrations.js";
import { isPathInside } from "../../../infra/path-guards.js";
import { readPluginDoctorContracts } from "../../../plugins/doctor-contract-registry.js";
import { createPluginCache, withPluginCache } from "../../../plugins/plugin-cache.js";
import { withPluginGenerationSourceCustody } from "../../../plugins/plugin-generation-source-lookup.js";
import * as pluginModuleLoader from "../../../plugins/plugin-module-loader-cache.js";
import { seedInstalledPluginIndex } from "../../../plugins/test-helpers/installed-plugin-index.js";
import { withEnvAsync } from "../../../test-utils/env.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { withDoctorConfigPreflightHome } from "../../doctor-config-preflight.test-support.js";
import { createTestConfigSnapshot } from "../../test-runtime-config-helpers.js";
import { planLegacyConfigWithPluginContracts } from "../legacy-config-repair.js";
import {
  commitAutomaticConfigRepair,
  planAutomaticConfigRepair,
  repairNodeStartupConfig,
  resolveLegacyConfigSnapshotForBackup,
} from "./automatic-config-repair.js";

function invalidSnapshot(
  config: Record<string, unknown>,
  issuePaths: string[] = [],
): ConfigFileSnapshot {
  return {
    ...createTestConfigSnapshot(config),
    raw: JSON.stringify(config),
    parsed: config,
    valid: false,
    issues: issuePaths.map((issuePath) => ({ path: issuePath, message: "retired" })),
    legacyIssues: [{ path: "", message: "retired" }],
  };
}

function idleConfig(extra: Record<string, unknown> = {}) {
  return { session: { idleMinutes: 45 }, ...extra };
}

async function writeFixture(home: string, config: Record<string, unknown>, pretty = false) {
  const configPath =
    process.env.OPENCLAW_CONFIG_PATH ?? path.join(home, ".openclaw", "openclaw.json");
  const raw = pretty ? `${JSON.stringify(config, null, 2)}\n` : JSON.stringify(config);
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  await fs.writeFile(configPath, raw);
  return { configPath, raw };
}

function readFixture(
  configPath: string,
  options: Omit<NonNullable<Parameters<typeof createConfigIO>[0]>, "configPath" | "observe"> = {},
) {
  return createConfigIO({
    configPath,
    env: process.env,
    ...options,
    observe: false,
  }).readConfigFileSnapshot();
}

async function requireRepair(snapshot: ConfigFileSnapshot) {
  expect(snapshot.valid).toBe(false);
  const plan = await planAutomaticConfigRepair(snapshot);
  expect(plan?.snapshot.valid).toBe(true);
  if (!plan) {
    throw new Error("expected a repairable config");
  }
  return plan;
}

const legacyPluginInput = { root: "/srv/pending-plugin-state" };
const pendingPlugin = { allow: ["pending-owner"], entries: { "pending-owner": { enabled: true } } };
const pending = {
  pluginId: "pending-owner",
  reason: "The configured plugin is not installed.",
  command: "openclaw update repair",
  configPaths: [["legacyPluginInput"]],
  validationExcludedPaths: [["legacyPluginInput"]],
};

describe("automatic config repair", () => {
  it.each([
    ["fixture-model", "fixture-model"],
    ["grok-4-1-fast-non-reasoning", "grok-4.3"],
  ])(
    "preserves legacy X Search preferences for %s across repair and reload",
    async (model, target) => {
      await withOpenClawTestState({ label: "doctor-x-search" }, async (state) => {
        const settings = {
          enabled: false,
          model,
          inlineCitations: true,
          maxTurns: 2,
          timeoutSeconds: 17,
          cacheTtlMinutes: 0,
        };
        await state.writeConfig({ tools: { web: { x_search: settings } } });
        const snapshot = await readFixture(state.configPath);
        const plan = await requireRepair(snapshot);
        await commitAutomaticConfigRepair(plan, snapshot);

        const saved = JSON.parse(await fs.readFile(state.configPath, "utf8"));
        expect(saved).toHaveProperty("plugins.entries.xai.config.xSearch", {
          ...settings,
          model: target,
        });
        expect(saved).not.toHaveProperty("tools.web.x_search");
        const reloaded = await readFixture(state.configPath);
        expect(reloaded.valid).toBe(true);
        expect(await planAutomaticConfigRepair(reloaded)).toBeNull();
      });
    },
  );

  it("keeps unrelated startup repairs admissible on a named profile without implicit-era evidence", async () => {
    await withOpenClawTestState({ label: "named-utility-repair" }, async (state) => {
      await withEnvAsync(
        { OPENCLAW_PROFILE: "work", OPENCLAW_CONTAINER_HINT: undefined },
        async () => {
          const snapshot = invalidSnapshot({
            meta: { lastTouchedVersion: "2026.12.21" },
            agents: { defaults: { utilityModel: "local-fixture/local" } },
            plugins: { deny: ["skill-workshop"] },
          });
          snapshot.path = state.configPath;
          const plan = await planAutomaticConfigRepair(snapshot, undefined, process.env, {});
          expect(plan?.snapshot.valid).toBe(true);
          expect(plan?.config.plugins?.deny ?? []).not.toContain("skill-workshop");
          expect(plan?.config.agents?.defaults?.model).toBeUndefined();
        },
      );
    });
  });

  it("doctor --fix preserves an unstamped config's implicit primary without prior state", async () => {
    await withOpenClawTestState({ label: "doctor-unstamped-primary" }, async (state) => {
      await state.writeConfig(
        idleConfig({
          plugins: { enabled: false },
          models: {
            providers: {
              "local-fixture": {
                baseUrl: "http://127.0.0.1:9/v1",
                api: "openai-completions",
                models: [
                  { id: "local", name: "Local fixture", contextWindow: 8192, maxTokens: 1024 },
                ],
              },
            },
          },
        }),
      );
      expect(
        await fs.stat(state.statePath("state", "openclaw.sqlite")).catch(() => null),
      ).toBeNull();
      const snapshot = await readFixture(state.configPath);
      const plan = await requireRepair(snapshot);
      await commitAutomaticConfigRepair(plan, snapshot);
      expect(JSON.parse(await fs.readFile(state.configPath, "utf8"))).toHaveProperty(
        "agents.defaults.model.primary",
        "local-fixture/local",
      );
    });
  });

  it("preserves a resolved legacy channel owner in the same repair as the explicit roster", async () => {
    const coreSourceRoot = fileURLToPath(new URL("../../../", import.meta.url));
    const loadModule = pluginModuleLoader.getCachedPluginModuleLoader;
    const nativeRepair = vi
      .spyOn(pluginModuleLoader, "getCachedPluginModuleLoader")
      .mockImplementation((options) => {
        if (isPathInside(coreSourceRoot, options.modulePath)) {
          throw new Error("Host core must retain its native module graph during binding repair");
        }
        return loadModule(options);
      });
    onTestFinished(() => nativeRepair.mockRestore());
    await withOpenClawTestState({ prefix: "openclaw-channel-owner-repair-" }, async (state) => {
      await state.writeConfig({
        agents: { list: [{ id: "${LEGACY_CHANNEL_AGENT}" }, { id: "main" }] },
        channels: { telegram: { botToken: "123456:synthetic-owner" } },
        bindings: [
          { agentId: "main", match: { channel: "telegram", peer: { kind: "direct", id: "123" } } },
        ],
      });
      const snapshot = await readFixture(state.configPath, {
        env: { ...state.env, LEGACY_CHANNEL_AGENT: "ops" },
      });
      const plan = await requireRepair(snapshot);
      expect(plan.config.agents?.ownership).toBe("explicit");
      expect(plan.config.bindings).toContainEqual({
        agentId: "ops",
        match: { channel: "telegram", accountId: "default" },
      });
    });
  });

  it.each([
    { providerId: "partner.east", refPath: 'models.providers["partner.east"].apiKey' },
    { providerId: "42", refPath: 'models.providers["42"].apiKey' },
  ])(
    "preserves real-reader env provenance for quoted provider $providerId during repair",
    async ({ providerId, refPath }) => {
      await withDoctorConfigPreflightHome(async (home) => {
        const { configPath, raw } = await writeFixture(
          home,
          idleConfig({
            gateway: { mode: "local" },
            models: {
              providers: {
                [providerId]: {
                  baseUrl: "https://provider.invalid/v1",
                  api: "openai-completions",
                  apiKey: "${QUOTED_REPAIR_KEY}",
                  models: [{ id: "fixture-model", name: "Fixture model" }],
                },
              },
            },
          }),
        );
        const snapshot = await readFixture(configPath, {
          env: { ...process.env, QUOTED_REPAIR_KEY: "synthetic-environment-file-value" },
        });
        expect(snapshot.valid).toBe(false);
        expect(snapshot.sourceConfig.session).toHaveProperty("idleMinutes", 45);
        expect(snapshot.sourceConfig.models?.providers?.[providerId]?.apiKey).toBe(
          "synthetic-environment-file-value",
        );
        expect(getResolvedConfigEnvSecretRef(snapshot.sourceConfig, refPath)?.id).toBe(
          "QUOTED_REPAIR_KEY",
        );

        const repaired = await resolveLegacyConfigSnapshotForBackup(snapshot);
        expect(repaired?.valid).toBe(true);
        expect(repaired?.sourceConfig.session?.reset?.idleMinutes).toBe(45);
        expect(collectEnvSecretRefIds(repaired?.sourceConfig)).toEqual(
          new Set(["QUOTED_REPAIR_KEY"]),
        );
        expect(getResolvedConfigEnvSecretRef(repaired?.sourceConfig, refPath)?.id).toBe(
          "QUOTED_REPAIR_KEY",
        );
        expect(await fs.readFile(configPath, "utf8")).toBe(raw);
      });
    },
  );

  it("keeps a refreshed owner's cold Doctor source deferred through reference restoration", async () => {
    await withDoctorConfigPreflightHome((home) =>
      withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, async () => {
        const root = path.join(home, ".openclaw", "extensions", "pending-owner");
        await fs.mkdir(root, { recursive: true });
        await Promise.all([
          fs.writeFile(
            path.join(root, "package.json"),
            JSON.stringify({
              name: "@fixture/pending-owner",
              version: "2.0.0",
              type: "module",
              openclaw: { extensions: ["./index.mjs"] },
            }),
          ),
          fs.writeFile(path.join(root, "index.mjs"), "export default { register() {} };"),
          fs.writeFile(
            path.join(root, "openclaw.plugin.json"),
            JSON.stringify({
              id: "pending-owner",
              configSchema: { type: "object" },
              doctorContract: { configRepair: true },
            }),
          ),
          fs.writeFile(
            path.join(root, "doctor-contract-api.mjs"),
            "export function normalizeCompatibilityConfig({ cfg }) { return { config: cfg, changes: [] }; }",
          ),
        ]);
        await seedInstalledPluginIndex({
          "pending-owner": {
            source: "npm",
            spec: "@fixture/pending-owner@2.0.0",
            resolvedName: "@fixture/pending-owner",
            resolvedVersion: "2.0.0",
            installPath: root,
          },
        });
        await recordDeferredPluginMigrations({ pending: [pending] });
        const { configPath } = await writeFixture(home, {
          gateway: { mode: "local" },
          meta: { migrations: { utilityModelSeparation: true } },
          tools: { exec: { timeoutSec: 45 } },
          plugins: pendingPlugin,
          legacyPluginInput,
        });
        const snapshot = await readFixture(configPath, { deferredPluginMigrations: [pending] });
        await using cache = createPluginCache();
        const plan = await withPluginCache(cache, () =>
          withPluginGenerationSourceCustody(() => requireRepair(snapshot)),
        );
        expect(plan.writeConfig.tools?.exec).toEqual({ timeoutSeconds: 45 });
        expect(plan.writeConfig).toHaveProperty("legacyPluginInput", legacyPluginInput);
        expect(readDeferredPluginMigrations()).toContainEqual(expect.objectContaining(pending));
      }),
    );
  });

  it.each(["deferred", "unavailable", "commit"])(
    "preserves plugin inputs during core repair (%s)",
    async (availability) => {
      await withDoctorConfigPreflightHome(async (home) => {
        const deferred = availability !== "unavailable";
        const missingPath = path.join(home, "nonexistent-startup-plugin");
        const plugins = deferred ? pendingPlugin : { load: { paths: [missingPath] } };
        const source = deferred
          ? {
              gateway: { mode: "local" },
              tools: { exec: { timeoutSec: 45 } },
              plugins,
              legacyPluginInput,
            }
          : { session: { idleMinutes: 45 }, plugins };
        const { configPath, raw } = await writeFixture(home, source, true);
        if (availability === "commit") {
          await recordDeferredPluginMigrations({ env: process.env, pending: [pending] });
        }
        const snapshot = await readFixture(
          configPath,
          deferred ? { deferredPluginMigrations: [pending] } : {},
        );
        const plan = await requireRepair(snapshot);
        expect(await fs.readFile(configPath, "utf8")).toBe(raw);
        if (deferred) {
          expect(snapshot.issues.some((issue) => issue.path.startsWith("tools.exec"))).toBe(true);
          expect(plan.config.tools?.exec).toEqual({ timeoutSeconds: 45 });
          expect(plan.config).toHaveProperty("legacyPluginInput", legacyPluginInput);
          expect(plan.snapshot.sourceConfig).toHaveProperty("legacyPluginInput", legacyPluginInput);
          expect(plan.snapshot.runtimeConfig).not.toHaveProperty("legacyPluginInput");
          expect(snapshot.sourceConfig).toHaveProperty("tools.exec.timeoutSec", 45);
        } else {
          expect(plan.config.session).toEqual({ reset: { mode: "idle", idleMinutes: 45 } });
          expect(plan.config.plugins).toEqual(plugins);
          expect(plan.snapshot.warnings).toContainEqual(
            expect.objectContaining({
              code: "configured-plugin-path-unavailable",
              path: "plugins.load.paths",
              source: missingPath,
            }),
          );
          expect(snapshot.sourceConfig.session).toEqual({ idleMinutes: 45 });
        }
        if (availability === "commit") {
          await commitAutomaticConfigRepair(plan, snapshot);
          const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
          expect(saved.tools.exec).toEqual({ timeoutSeconds: 45 });
          expect(saved.legacyPluginInput).toEqual(legacyPluginInput);
        }
      });
    },
  );

  it.each([
    ["browser", "${BROWSER_BIN}", "/opt/example/browser-current", false],
    ["memory", "${STARTUP_MEMORY_KEY}", "fixture-memory-key", false],
    ["memory", "$${STARTUP_MEMORY_KEY}", "${STARTUP_MEMORY_KEY}", true],
  ] as const)(
    "preserves %s reference %s through Doctor repair",
    async (kind, authored, resolved, steering) => {
      const browser = kind === "browser";
      const config = browser
        ? idleConfig({ browser: { executablePath: authored } })
        : { agents: { defaults: { memorySearch: { remote: { apiKey: authored } } } } };
      const env = browser
        ? { BROWSER_BIN: "/opt/example/browser-planning" }
        : { STARTUP_MEMORY_KEY: "fixture-memory-key" };
      const outputPath = browser ? "browser.executablePath" : "memory.search.remote.apiKey";
      await withDoctorConfigPreflightHome((home) =>
        withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1", ...env }, async () => {
          const configPath = await writeOpenClawConfig(home, {
            ...config,
            ...(!browser ? { messages: { queue: { allowCollaborativeSteering: steering } } } : {}),
            gateway: { mode: "local" },
            plugins: { enabled: false },
          });
          const originalBytes = await fs.readFile(configPath, "utf8");
          const snapshot = await readConfigFileSnapshot();
          expect((await resolveLegacyConfigSnapshotForBackup(snapshot))?.valid).toBe(true);
          const plan = await requireRepair(snapshot);
          await withEnvAsync(browser ? { BROWSER_BIN: resolved } : {}, async () => {
            await commitAutomaticConfigRepair(plan, snapshot);
            const saved = JSON.parse(await fs.readFile(configPath, "utf8"));
            expect(saved).toHaveProperty(outputPath, authored);
            expect(saved.messages?.queue?.allowCollaborativeSteering).toBe(
              browser ? undefined : steering,
            );
            const reloaded = await readConfigFileSnapshot();
            expect(reloaded.valid).toBe(true);
            expect(reloaded.sourceConfig).toHaveProperty(outputPath, resolved);
            expect(await planAutomaticConfigRepair(reloaded)).toBeNull();
          });
          await expect(fs.readFile(`${configPath}.bak`, "utf8")).resolves.toBe(originalBytes);
        }),
      );
    },
  );

  it("plans a config whose only migration is plugin-owned after state admission", async () => {
    const snapshot = invalidSnapshot(
      { plugins: { entries: { "active-memory": { config: { qmd: { enabled: true } } } } } },
      ["plugins.entries.active-memory.config.qmd"],
    );

    const resolved = (await planAutomaticConfigRepair(snapshot))?.snapshot;

    expect(resolved?.valid).toBe(true);
    expect(resolved?.sourceConfig.plugins?.entries?.["active-memory"]?.config).toEqual({});
  });

  it("projects legacy backup roots without touching the shared state database", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-startup-repair-preview-"));
    try {
      await fs.mkdir(path.join(root, "state", "openclaw.sqlite"), { recursive: true });
      await withEnvAsync({ OPENCLAW_STATE_DIR: root }, async () => {
        const snapshot = invalidSnapshot(
          {
            session: { idleMinutes: 45 },
            meta: { lastTouchedAt: "2026-02-15T00:00:00.000Z" },
            agents: { list: [{ id: "work", name: "Operator" }] },
          },
          ["session.idleMinutes"],
        );
        setConfigResolutionFacts(
          snapshot.sourceConfig,
          createConfigResolutionFacts(
            [],
            new Map(),
            "default",
            new Map([["session.idleMinutes", "MOVED_KEY"]]),
          ),
        );
        const resolved = await resolveLegacyConfigSnapshotForBackup(snapshot);
        expect(resolved?.valid).toBe(true);
        expect(resolved?.sourceConfig.session).toEqual({
          reset: { mode: "idle", idleMinutes: 45 },
        });
        expect(resolved?.sourceConfig).not.toHaveProperty("meta.lastTouchedAt");
        expect(resolved?.sourceConfig.agents?.entries?.work).toEqual({ name: "Operator" });
        expect(resolved?.sourceConfig.messages?.queue?.allowCollaborativeSteering).toBeUndefined();
        expect(
          getResolvedConfigEnvSecretRef(resolved?.sourceConfig, "session.idleMinutes"),
        ).toBeNull();
        expect(collectEnvSecretRefIds(snapshot.sourceConfig)).toEqual(new Set(["MOVED_KEY"]));
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each([false, true])(
    "projects heartbeat only for backup (legacy session=%s)",
    async (legacySession) => {
      await withDoctorConfigPreflightHome(async (home) => {
        const { configPath, raw } = await writeFixture(home, {
          ...(legacySession ? { session: { idleMinutes: 45 } } : {}),
          agents: {
            defaults: {
              model: { primary: "${BACKUP_HEARTBEAT_MODEL}" },
              heartbeat: { every: "30m" },
            },
            entries: { main: { heartbeat: { every: "1h" } } },
          },
        });
        const snapshot = await readFixture(configPath, {
          env: { ...process.env, BACKUP_HEARTBEAT_MODEL: "openai/gpt-4.1" },
        });
        const original = structuredClone(snapshot.sourceConfig);
        const resolved = await resolveLegacyConfigSnapshotForBackup(snapshot);
        expect(resolved?.valid).toBe(true);
        expect(resolved?.sourceConfig.session?.reset?.idleMinutes).toBe(
          legacySession ? 45 : undefined,
        );
        expect(resolved?.sourceConfig.agents?.defaults).not.toHaveProperty("heartbeat");
        expect(resolved?.sourceConfig.agents?.entries?.main).not.toHaveProperty("heartbeat");
        expect(
          getResolvedConfigEnvSecretRef(resolved?.sourceConfig, "agents.defaults.model.primary")
            ?.id,
        ).toBe("BACKUP_HEARTBEAT_MODEL");
        expect(await planAutomaticConfigRepair(snapshot)).toBeNull();
        expect(snapshot.sourceConfig).toEqual(original);
        expect(snapshot.raw).toBe(raw);
        expect(await fs.readFile(configPath, "utf8")).toBe(raw);
      });
    },
  );

  it.each([
    {
      name: "repairs the main file beside an included section",
      config: idleConfig({ env: { $include: "./included.json" } }),
      included: { vars: { SYNTHETIC_KEY: "synthetic-secret" } },
      repaired: true,
    },
    {
      name: "repairs the main file beside a root include",
      config: idleConfig({ $include: "./included.json" }),
      included: { env: { vars: { SYNTHETIC_KEY: "synthetic-secret" } } },
      repaired: true,
    },
    {
      name: "refuses when an included value would replace the repaired one",
      config: idleConfig({ $include: "./included.json" }),
      included: { session: { idleMinutes: 90 } },
      repaired: false,
    },
    {
      name: "repairs a main file that shrinks to less than half",
      config: idleConfig({
        gateway: { mode: "local" },
        agents: {
          defaults: { compaction: { postCompactionSections: Array(80).fill("Synthetic") } },
        },
        env: { $include: "./included.json" },
      }),
      included: { vars: { SYNTHETIC_KEY: "synthetic-secret" } },
      repaired: true,
    },
    {
      name: "refuses when the agent list is included",
      config: idleConfig({ agents: { entries: { $include: "./included.json" } } }),
      included: { main: { name: "Synthetic" } },
      repaired: false,
    },
    {
      name: "repairs the main file beside a file for one agent",
      config: idleConfig({ agents: { entries: { main: { $include: "./included.json" } } } }),
      included: { name: "synthetic-secret" },
      repaired: true,
    },
    {
      name: "leaves a replaced value to the included file that holds it",
      config: { gateway: { mode: "local" }, logging: { $include: "./included.json" } },
      included: { consoleStyle: "compact" },
      repaired: false,
      includeRepair: true,
    },
    {
      name: "does not override an included value in a section shared with the main file",
      config: {
        $include: "./included.json",
        gateway: { mode: "local" },
        logging: { level: "debug" },
      },
      included: { logging: { consoleStyle: "compact" } },
      repaired: false,
    },
    {
      name: "leaves a directly included value to its file",
      config: {
        gateway: { mode: "local" },
        logging: { consoleStyle: { $include: "./included.json" } },
      },
      included: "compact",
      repaired: false,
      includeRepair: true,
    },
    {
      name: "refuses a new setting the writer cannot add beside an include",
      config: {
        gateway: { mode: "local" },
        session: { $include: "./included.json", idleMinutes: 45 },
      },
      included: { scope: "per-sender" },
      repaired: false,
    },
  ])("$name", async ({ config, included, repaired, includeRepair = false }) => {
    await withDoctorConfigPreflightHome(async (home) => {
      const { configPath, raw } = await writeFixture(home, config);
      const includedPath = path.join(path.dirname(configPath), "included.json");
      const includedRaw = JSON.stringify(included);
      await fs.writeFile(includedPath, includedRaw);
      const snapshot = await readFixture(configPath);
      expect(snapshot.valid).toBe(false);
      expect(await repairNodeStartupConfig(snapshot)).toBeNull();
      expect(await fs.readFile(configPath, "utf8")).toBe(raw);

      const plan = await planAutomaticConfigRepair(snapshot);
      const contracts = await readPluginDoctorContracts({
        config: snapshot.sourceConfig,
        surface: "configRepair",
      });
      const updatePlan = planLegacyConfigWithPluginContracts(contracts, snapshot);
      expect([plan !== null, updatePlan !== undefined]).toEqual([
        repaired,
        repaired || includeRepair,
      ]);
      if (plan) {
        await commitAutomaticConfigRepair(plan, snapshot);
      }

      const written = await fs.readFile(configPath, "utf8");
      expect(written === raw).toBe(!repaired);
      expect(written).toContain('"$include"');
      expect(written).not.toContain("synthetic-secret");
      expect(await fs.readFile(includedPath, "utf8")).toBe(includedRaw);
      const reloaded = await readFixture(configPath);
      expect(reloaded.valid).toBe(repaired);
      expect(reloaded.sourceConfig.session?.reset?.idleMinutes).toBe(repaired ? 45 : undefined);
    });
  });

  it("shrinks the main file for a planned repair but refuses after an edit", async () => {
    await withDoctorConfigPreflightHome(async (home) => {
      const { configPath, raw } = await writeFixture(home, {
        gateway: { mode: "local" },
        logging: { level: "debug" },
        agents: {
          defaults: { compaction: { postCompactionSections: Array(80).fill("Synthetic") } },
        },
      });
      const snapshot = await readFixture(configPath);
      const plan = await requireRepair(snapshot);
      const edited = raw.replace('"debug"', '"trace"');
      await fs.writeFile(configPath, edited);
      await expect(commitAutomaticConfigRepair(plan, snapshot)).rejects.toThrow();
      expect(await fs.readFile(configPath, "utf8")).toBe(edited);

      await fs.writeFile(configPath, raw);
      await commitAutomaticConfigRepair(plan, snapshot);
      const repaired = await readFixture(configPath);
      expect(repaired.valid).toBe(true);
      expect(repaired.sourceConfig.logging?.level).toBe("debug");
      expect(await fs.readFile(`${configPath}.bak`, "utf8")).toBe(raw);
    });
  });

  it.each<[string, Record<string, unknown>]>([
    ["a non-legacy type error", { gateway: { port: "not-a-number" } }],
    [
      "ambiguous legacy default owners",
      idleConfig({ agents: { entries: { main: { default: true }, ops: { default: true } } } }),
    ],
    ["a migration with a remaining type error", idleConfig({ gateway: { port: "not-a-number" } })],
    ["malformed retired heartbeat", { agents: { defaults: { heartbeat: { every: 42 } } } }],
    [
      "an unknown heartbeat sibling",
      { agents: { defaults: { heartbeat: { every: "30m" }, unknownSetting: true } } },
    ],
    ["a missing included file", idleConfig({ $include: "included.json" })],
    [
      "a malformed plugin entry",
      idleConfig({ plugins: { entries: { broken: { enabled: "not-a-boolean" } } } }),
    ],
    [
      "malformed retired plugin records",
      { plugins: { installs: { broken: { source: "invalid" } } } },
    ],
    [
      "another invalid key at a retired key's schema parent",
      { meta: { lastTouchedAt: "2026-08-01T00:00:00.000Z", unrelatedRetiredKey: true } },
    ],
  ])("refuses %s", async (_name, config) => {
    const snapshot = invalidSnapshot(config);
    expect(await planAutomaticConfigRepair(snapshot)).toBeNull();
    expect(await resolveLegacyConfigSnapshotForBackup(snapshot)).toBeUndefined();
  });
});
