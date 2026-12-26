import fs from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import { expectBytesEqual } from "../../test/helpers/file-snapshots.js";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareSharedAuthStoreOwnership } from "../agents/auth-profiles/path-resolve.async.js";
import { readAdmittedConfigSnapshot } from "../commands/config-preflight-snapshot.js";
import * as startupMigrations from "../commands/doctor-startup-migrations.js";
import { createConfigIO } from "../config/io.factory.js";
import * as configMutate from "../config/mutate.js";
import { cloneConfigWithResolutionFacts } from "../config/resolution-facts.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { bindFreshClientCredentialStore } from "../infra/client-credential-migration.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import * as processRole from "../infra/database-engine/admission-scope.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { sqliteWorkerPreloadEnv } from "../infra/sqlite-worker-preload.test-support.js";
import { requiresGatewayOnlyWebFetch } from "../plugin-sdk/provider-web-fetch-contract.js";
import * as webFetchProviders from "../plugins/web-fetch-providers.runtime.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { createWebFetchTestProvider } from "../test-utils/web-provider-runtime.test-helpers.js";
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
import { writeCurrentStateSchemaMetadata } from "./openclaw-state-db-maintenance.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";
import { OPENCLAW_STATE_SCHEMA_SQL } from "./openclaw-state-schema.js";
import { withUpgradeLock } from "./state-upgrade-lock.test-support.js";
import { upgradeStateOnGatewayStart } from "./state-upgrade-startup.js";
import { upgradeStateDirectory } from "./state-upgrade.js";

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

it("does not pin a ranked provider on first start or after a registration disappears", async () => {
  await withOpenClawTestState({ label: "boot-ranked-fetch" }, async (state) => {
    await state.writeConfig({
      gateway: { mode: "local" },
      tools: { web: { fetch: { maxChars: 4321 } } },
    });
    const database = openOpenClawStateDatabase({ env: state.env });
    database.db
      .prepare("UPDATE schema_meta SET app_version = ? WHERE meta_key = 'primary'")
      .run("2026.12.16");
    await closeOpenClawStateDatabaseAsync();
    fs.writeFileSync(
      state.configPath,
      JSON.stringify({ gateway: { mode: "local" }, tools: { web: { fetch: { maxChars: 4321 } } } }),
    );
    const make = (id: string, order: number) =>
      createWebFetchTestProvider({
        id,
        pluginId: id,
        autoDetectOrder: order,
        credentialPath: "",
        getConfiguredCredentialValue: () => "fixture",
      });
    const first = make("first", 50),
      second = make("second", 60);
    const entries = vi
      .spyOn(webFetchProviders, "resolvePluginWebFetchProvidersAsync")
      .mockResolvedValue([second, first]);
    const log = { info: vi.fn(), warn: vi.fn() };
    const start = () =>
      withUpgradeLock(state.env, async (lock) => {
        const result = await lock.run(() => upgradeStateDirectory({ env: state.env, log }));
        expect(result.status).not.toBe("refused");
      });
    await start();
    const raw = fs.readFileSync(state.configPath, "utf8");
    expect(JSON.parse(raw).tools.web.fetch).toEqual({ maxChars: 4321 });
    expect(JSON.parse(raw).meta?.migrations?.webFetchProvider).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining("config set tools.web.fetch.provider"),
    );
    entries.mockResolvedValue([second]);
    log.info.mockClear();
    await start();
    expect(fs.readFileSync(state.configPath, "utf8")).toBe(raw);
    expect(
      log.info.mock.calls.filter(([line]) => String(line).includes("Set tools.web.fetch.provider")),
    ).toHaveLength(0);
  });
});

it("names the authoritative fetch edit on ordinary startup with an included legacy config", async () => {
  await withOpenClawTestState({ label: "boot-include-fetch" }, async (state) => {
    const root = JSON.stringify({
      meta: { lastTouchedVersion: "2026.12.16" },
      gateway: { mode: "local" },
      tools: { web: { fetch: { $include: "fetch-settings.json" } } },
    });
    const leaf = path.join(path.dirname(state.configPath), "fetch-settings.json");
    const leafBytes = JSON.stringify({ maxChars: 4321 });
    fs.writeFileSync(leaf, leafBytes);
    fs.writeFileSync(state.configPath, root);
    vi.spyOn(webFetchProviders, "resolvePluginWebFetchProvidersAsync").mockResolvedValue([
      createWebFetchTestProvider({
        id: "reader",
        pluginId: "reader",
        autoDetectOrder: 50,
        credentialPath: "",
        getConfiguredCredentialValue: () => "fixture",
      }),
    ]);
    const warn = vi.fn();
    await withUpgradeLock(state.env, async (lock) => {
      const result = await lock.run(() =>
        upgradeStateDirectory({ env: state.env, log: { info() {}, warn } }),
      );
      expect(result.status).not.toBe("refused");
    });
    expect(warn).toHaveBeenCalledWith(
      expect.stringMatching(/authoritative config.*tools.web.fetch.provider.*reader/),
    );
    expect(fs.readFileSync(state.configPath, "utf8")).toBe(root);
    expect(fs.readFileSync(leaf, "utf8")).toBe(leafBytes);
  });
});

it.each([
  "fresh",
  "fresh-disabled",
  "legacy-disabled",
  "fresh-plugins-disabled",
  "legacy-plugins-disabled",
  "fresh-include",
  "fresh-include-readonly",
  ...(process.platform !== "win32" && process.getuid?.() !== 0
    ? (["fresh-include-mode-readonly"] as const)
    : []),
  "fresh-meta-include",
  "keyless",
  "keyless-write-failure",
  "read-only",
  "include",
  "failed-write",
  "retry-ambient",
  "retry-file",
] as const)("guards the first hosted-fetch decision and refresh after %s startup", async (kind) => {
  await withOpenClawTestState(
    {
      label: "hosted-fetch-admission",
      env: {
        OPENCLAW_CONFIG_READONLY:
          kind === "read-only" || kind === "fresh-include-readonly" ? "1" : undefined,
      },
    },
    async (state) => {
      const pluginsDisabled = kind.endsWith("-plugins-disabled");
      const fresh = kind.startsWith("fresh"),
        included = kind === "include" || kind.startsWith("fresh-include");
      if (!fresh) {
        const db = openOpenClawStateDatabase({ env: state.env }).db;
        db.prepare("UPDATE schema_meta SET app_version = ? WHERE meta_key = 'primary'").run(
          "2026.12.16",
        );
        await closeOpenClawStateDatabaseAsync();
      }
      const file = state.path("fetch-key.json");
      const ref = { source: "file" as const, provider: "fixture", id: "/key" };
      const raw = JSON.stringify({
        ...(kind === "fresh-meta-include" ? { meta: { $include: "meta.json" } } : {}),
        ...(pluginsDisabled ? { plugins: { enabled: false } } : {}),
        ...(kind.startsWith("retry-") ? { meta: { lastTouchedVersion: "2026.12.16" } } : {}),
        ...(kind === "retry-file"
          ? {
              plugins: { entries: { firecrawl: { config: { webFetch: { apiKey: ref } } } } },
              secrets: { providers: { fixture: { source: "file", path: file } } },
              session: { idleMinutes: 45 },
            }
          : {}),
        gateway: { mode: "local" },
        tools: {
          web: {
            fetch: included
              ? { $include: "fetch.json" }
              : !pluginsDisabled && kind.endsWith("-disabled")
                ? { enabled: false }
                : {},
          },
        },
      });
      fs.mkdirSync(path.dirname(state.configPath), { recursive: true });
      fs.writeFileSync(state.configPath, raw);
      if (kind === "fresh-include-mode-readonly") {
        fs.chmodSync(state.configPath, 0o444);
      }
      const metaLeaf = path.join(path.dirname(state.configPath), "meta.json");
      if (kind === "fresh-meta-include") {
        fs.writeFileSync(metaLeaf, "{}\n");
      }
      const leaf = path.join(path.dirname(state.configPath), "fetch.json");
      const leafBytes = JSON.stringify({ maxChars: 4321 }, null, 2) + "\n";
      if (included) {
        fs.writeFileSync(leaf, leafBytes);
      }
      const providers = (
        [
          ["high", 90],
          ["low", 40],
        ] as const
      ).map(([id, order]) =>
        createWebFetchTestProvider({
          id: kind === "retry-file" && id === "low" ? "firecrawl" : id,
          pluginId: kind === "retry-file" && id === "low" ? "firecrawl" : id,
          autoDetectOrder: order,
          credentialPath:
            kind === "retry-file" && id === "low"
              ? "plugins.entries.firecrawl.config.webFetch.apiKey"
              : "",
          getConfiguredCredentialValue: () =>
            kind === "retry-file"
              ? id === "low"
                ? ref
                : undefined
              : kind.startsWith("keyless")
                ? undefined
                : "fixture",
        }),
      );
      const guarded =
        !fresh ||
        kind === "fresh-include-mode-readonly" ||
        kind === "fresh-include-readonly" ||
        kind === "fresh-meta-include";
      vi.spyOn(webFetchProviders, "resolvePluginWebFetchProvidersAsync").mockResolvedValue(
        providers,
      );
      if (kind === "failed-write" || kind === "keyless-write-failure" || kind === "retry-ambient") {
        vi.spyOn(configMutate, "transformConfigFile").mockRejectedValueOnce(
          Object.assign(new Error("fixture write failure"), { code: "EIO" }),
        );
      }
      const io = createConfigIO({
        env: state.env,
        configPath: state.configPath,
        observe: false,
        pluginValidation: "core-only",
      });
      const read = async () => (await io.readConfigFileSnapshot({ observe: false })).config;
      const start = async () => {
        const boot = await upgradeStateOnGatewayStart(state.env, () => true);
        expect(boot?.status).toMatch(/^(current|upgraded)$/);
        return boot?.status;
      };
      const early = await read();
      const firstBoot = await start();
      const config = await read();
      const firstBytes = fs.readFileSync(state.configPath, "utf8");
      if (pluginsDisabled) {
        expect(config.plugins?.enabled).toBe(false);
        expect(webFetchProviders.resolvePluginWebFetchProvidersAsync).not.toHaveBeenCalled();
      }
      expect(requiresGatewayOnlyWebFetch(config)).toBe(guarded);
      expect(requiresGatewayOnlyWebFetch(cloneConfigWithResolutionFacts(config))).toBe(guarded);
      if (guarded) {
        expect(requiresGatewayOnlyWebFetch(early)).toBe(true);
        if (kind === "retry-file") {
          expect(firstBoot).toBe("upgraded");
          expect(JSON.parse(firstBytes)).toHaveProperty("session.reset.idleMinutes", 45);
          expect(config.meta?.migrations?.webFetchProvider).toBeUndefined();
        } else {
          expect(firstBytes).toBe(raw);
        }
      } else {
        expect(firstBoot).toBe("upgraded");
        expect(config.meta?.migrations?.webFetchProvider).toBe(true);
        expect(config.tools?.web?.fetch?.provider).toBeUndefined();
      }
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      {
        using db = new DatabaseSync(state.statePath("state", "openclaw.sqlite"));
        writeCurrentStateSchemaMetadata(db, Date.now());
      }
      if (kind === "retry-file") {
        fs.writeFileSync(file, JSON.stringify({ key: "restored" }), { mode: 0o600 });
      }
      let expectedRestartBytes = firstBytes;
      if (kind.endsWith("-disabled")) {
        const edited = JSON.parse(firstBytes);
        if (pluginsDisabled) {
          edited.plugins.enabled = true;
        } else {
          edited.tools.web.fetch.enabled = true;
        }
        expectedRestartBytes = JSON.stringify(edited);
        fs.writeFileSync(state.configPath, expectedRestartBytes);
      }
      await start();
      const restarted = await read();
      if (kind === "fresh-meta-include") {
        expect(fs.readFileSync(metaLeaf, "utf8")).toBe("{}\n");
      }
      if (included) {
        expect(fs.readFileSync(leaf, "utf8")).toBe(leafBytes);
        expect(JSON.parse(firstBytes).tools.web.fetch).toEqual({ $include: "fetch.json" });
      }
      if (kind === "retry-file") {
        expect(restarted.tools?.web?.fetch?.provider).toBeUndefined();
        expect(restarted.meta?.migrations?.webFetchProvider).toBeUndefined();
      }
      expect(requiresGatewayOnlyWebFetch(restarted)).toBe(guarded);
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(expectedRestartBytes);
      if (guarded) {
        if (kind === "fresh-include-mode-readonly") {
          fs.chmodSync(state.configPath, 0o600);
        }
        fs.writeFileSync(
          state.configPath,
          JSON.stringify({
            meta: { migrations: { webFetchProvider: true } },
            gateway: { mode: "local" },
            tools: { web: { fetch: {} } },
          }),
        );
        expect(requiresGatewayOnlyWebFetch(await read())).toBe(false);
      }
    },
  );
});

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
      const authored = JSON.parse(fs.readFileSync(state.configPath, "utf8"));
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
      const firstBytes = fs.readFileSync(state.configPath, "utf8");
      const { agents, meta, ...preserved } = JSON.parse(firstBytes);
      expect(preserved).toEqual(authored);
      expect(agents).toEqual({ entries: { main: {} } });
      expect(meta.migrations.webFetchProvider).toBe(true);
      await closeOpenClawAgentDatabasesAsync();
      await closeOpenClawStateDatabaseAsync();
      await withUpgradeLock(state.env, async (lock) => {
        const result = await lock.run(() =>
          upgradeStateDirectory({ env: state.env, log: { info() {}, warn() {} } }),
        );
        expect(result.status).not.toBe("refused");
      });
      expect(fs.readFileSync(state.configPath, "utf8")).toBe(firstBytes);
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

it.skipIf(process.platform === "win32")(
  "plans startup migrations from one copy of a WAL database on a cross-VM mount",
  { timeout: 60_000 },
  async () => {
    await withOpenClawTestState({ label: "startup-plan-copy" }, async (state) => {
      await state.writeConfig(startupPrimaryConfig);
      openOpenClawStateDatabase({ env: state.env });
      await closeOpenClawStateDatabaseAsync();
      const shared = state.statePath("state", "openclaw.sqlite");
      {
        using db = new DatabaseSync(shared);
        db.exec("PRAGMA journal_mode=WAL");
      }
      const settled = new Date(Date.now() - 60_000);
      fs.utimesSync(shared, settled, settled);
      const quarantine = state.statePath("cron", "jobs-quarantine.json");
      fs.mkdirSync(path.dirname(quarantine), { recursive: true });
      fs.writeFileSync(quarantine, JSON.stringify({ version: 1, jobs: [] }));

      // Workers classify the mount and make the copies, so they need the same preload.
      const copyLog = state.path("copies.log");
      fs.writeFileSync(copyLog, "");
      const preload = state.path("cross-vm-mount.cjs");
      fs.writeFileSync(
        preload,
        `const fs = require("node:fs");
const { statfsSync, mkdtempSync } = fs;
const { mkdtemp } = fs.promises;
const record = (directory) => {
  // A shared copy sits in a folder inside its staging folder; count that pair once.
  if (directory.split("openclaw-sqlite-readonly-").length === 2) {
    fs.appendFileSync(${JSON.stringify(copyLog)}, directory + "\\n");
  }
  return directory;
};
fs.statfsSync = function (target, ...args) {
  const result = statfsSync.call(this, target, ...args);
  if (String(target).startsWith(${JSON.stringify(path.dirname(shared))})) result.type = 0x01021997;
  return result;
};
fs.mkdtempSync = (...args) => record(mkdtempSync(...args));
fs.promises.mkdtemp = async (...args) => record(await mkdtemp(...args));
require("node:module").syncBuiltinESMExports();
module.exports = () => {
  Object.assign(fs, { statfsSync, mkdtempSync });
  fs.promises.mkdtemp = mkdtemp;
};
`,
      );
      const copies = () => fs.readFileSync(copyLog, "utf8").split("\n").filter(Boolean);
      const planned: { copies: number; pending: string[] }[] = [];
      const plan = startupMigrations.planDoctorStartupMigrations;
      vi.spyOn(startupMigrations, "planDoctorStartupMigrations").mockImplementation(
        async (params) => {
          const before = copies().length;
          const owners = await plan(params);
          planned.push({
            copies: copies().length - before,
            pending: owners.filter((owner) => owner.pending === "work").map((owner) => owner.id),
          });
          return owners;
        },
      );
      const restore = createRequire(import.meta.url)(preload) as () => void;
      try {
        const result = await withEnvAsync(sqliteWorkerPreloadEnv(preload), () =>
          withLiveStateReads(() => upgradeStateOnGatewayStart(state.env, () => true)),
        );
        expect(result?.status).toBe("upgraded");
      } finally {
        restore();
        syncBuiltinESMExports();
      }
      expect(planned[0]).toEqual({ copies: 1, pending: ["cron-payloads"] });
      expect(copies().filter((directory) => fs.existsSync(directory))).toEqual([]);
      expect(fs.existsSync(quarantine)).toBe(false);
    });
  },
);
