import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getEnvironmentData } from "node:worker_threads";
import { Command } from "commander";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { prepareCliDatabaseEngine } from "../cli/database-engine-selection.js";
import { ensureCliPluginRegistryLoaded } from "../cli/plugin-registry-loader.js";
import { resolveConfigWidePluginMetadataSnapshotAsync } from "../config/io.plugin-metadata.js";
import * as runtimeSnapshot from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { installDatabaseProcessRole } from "../infra/database-engine/admission-scope.js";
import * as dbEngineConfig from "../infra/database-engine/config.js";
import * as dbContext from "../infra/database-engine/context.js";
import { resetDatabaseEngineSelectionForTest } from "../infra/database-engine/context.test-support.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { recordDeferredPluginMigrations } from "../infra/deferred-plugin-migrations.js";
import { openNodeSqliteDatabase } from "../infra/node-sqlite.js";
import { dropPostgresTestSchemas } from "../infra/postgres-sync/schema-cleanup.test-support.js";
import * as stateReadonly from "../state/openclaw-state-db-readonly.js";
import { closeOpenClawStateDatabaseAsync } from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import * as stateWorkerStore from "../state/openclaw-state-worker-store.js";
import type { DomainScope } from "../state/openclaw-state-worker-store.types.js";
import { withEnvAsync } from "../test-utils/env.js";
import * as bundledDiscovery from "./bundled-discovery-state.js";
import * as cliLoader from "./cli-registry-loader.js";
import { registerPluginCliCommandsFromValidatedConfig } from "./cli.js";
import { refreshPersistedInstalledPluginIndex } from "./installed-plugin-index-store-write.js";
import { readPersistedInstalledPluginIndex } from "./installed-plugin-index-store.js";
import { resetPluginLoaderTestStateForTest } from "./loader.test-fixtures.js";
import { createPluginCache, retirePluginCache, withPluginCache } from "./plugin-cache.js";
import { nativeSize } from "./plugin-generation-artifact.admission.test-support.js";
import { settlePluginNativeAdmissions } from "./plugin-native-admission-state.js";

const configured: unknown = getEnvironmentData("openclaw.test.state.conformance.connection");
const connection = typeof configured === "string" ? configured : undefined;
const sqliteOnly = { effectiveEngines: resolveDatabaseFamilyEngines({}) };
const pgEnvConn = (id: string) => ({ source: "env" as const, provider: "default" as const, id });
type CliSession = ReturnType<typeof cliLoader.createPluginCliLoadSession>;
installDatabaseProcessRole("cli-oneshot");

async function resetInMemoryState() {
  await closeOpenClawStateDatabaseAsync();
  resetPluginLoaderTestStateForTest();
  runtimeSnapshot.clearRuntimeConfigSnapshot();
  bundledDiscovery.clearBundledDiscoveryModeMemo();
}

const dirs = useAutoCleanupTempDirTracker((cleanup) =>
  afterEach(async () => {
    vi.restoreAllMocks();
    resetDatabaseEngineSelectionForTest();
    await resetInMemoryState();
    cleanup();
  }),
);

function writePluginFiles(stateDir: string, id: string, cmd: string, cli = cmd === "memory") {
  const dir = path.join(stateDir, "extensions", id);
  fs.mkdirSync(dir, { recursive: true });
  const evalPath = path.join(dir, "evaluated.marker");
  const invokedPath = path.join(dir, "invoked.log");
  const desc = { name: cmd, description: "CLI", hasSubcommands: true };
  fs.writeFileSync(
    path.join(dir, "package.json"),
    `{"name":${JSON.stringify(id)},"version":"1.0.0","type":"module","openclaw":{"extensions":["./index.js"]}}`,
  );
  const extra = {
    ...(cmd === "memory" ? { kind: "memory" } : {}),
    ...(cli ? { cliCommands: [desc] } : {}),
  };
  fs.writeFileSync(
    path.join(dir, "openclaw.plugin.json"),
    JSON.stringify({ id, ...extra, configSchema: { type: "object" } }),
  );
  fs.writeFileSync(
    path.join(dir, "index.js"),
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(evalPath)}, "1");\n` +
      `export default { id: ${JSON.stringify(id)}, ${cmd === "memory" ? 'kind: "memory",' : ""} register(api) {\n` +
      `  api.registerCli(({ program }) => { const c = program.command(${JSON.stringify(cmd)});` +
      ` c.command("status").action(() => fs.appendFileSync(${JSON.stringify(invokedPath)}, "status\\n"));` +
      ` c.command("index").action(() => fs.appendFileSync(${JSON.stringify(invokedPath)}, "index\\n")); },` +
      ` { descriptors: [${JSON.stringify(desc)}] }); } };\n`,
  );
  fs.writeFileSync(path.join(dir, "native.bin"), Buffer.alloc(nativeSize, "A"));
  return { pluginId: id, evalPath, invokedPath };
}

function createReceiptPluginFixture(id = "receipt-memory", cmd = "memory") {
  const root = fs.realpathSync(dirs.make("openclaw-cli-receipt-engine-"));
  const stateDir = path.join(root, ".openclaw");
  const configPath = path.join(stateDir, "openclaw.json");
  const plugin = writePluginFiles(stateDir, id, cmd);
  const env: NodeJS.ProcessEnv = { HOME: root, OPENCLAW_HOME: root, OPENCLAW_STATE_DIR: stateDir };
  Object.assign(env, {
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    VITEST: "true",
  });
  const makeConfig = (db?: OpenClawConfig["database"], extra: string[] = []): OpenClawConfig => {
    const ids = [id, ...extra];
    const entries = Object.fromEntries(ids.map((p) => [p, { enabled: true }]));
    const slots = cmd === "memory" ? { slots: { memory: id } } : {};
    return {
      ...(db ? { database: db } : {}),
      plugins: { enabled: true, allow: ids, ...slots, entries },
    };
  };
  const makePgConfig = (envKey: string, schemaPrefix = "openclaw", extra: string[] = []) => {
    const postgres = { connection: pgEnvConn(envKey), schemaPrefix };
    return makeConfig({ families: { state: { engine: "postgres" } }, postgres }, extra);
  };
  return { ...plugin, stateDir, configPath, env, makeConfig, makePgConfig };
}

async function registerLazyCli(primary: string, session: CliSession, skipPluginValidation = true) {
  const program = new Command();
  const opts = { mode: "lazy" as const, primary, skipPluginValidation, session };
  const registeredCfg = await registerPluginCliCommandsFromValidatedConfig(
    program,
    process.env,
    undefined,
    opts,
  );
  return { program, registeredCfg };
}

function writePostgresStateAnchor(stateDir: string) {
  const sqlitePath = path.join(stateDir, "state", "openclaw.sqlite");
  ["", "-wal", "-shm"].forEach((s) => fs.rmSync(`${sqlitePath}${s}`, { force: true }));
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  using anchor = openNodeSqliteDatabase(sqlitePath);
  anchor.exec(
    "CREATE TABLE openclaw_engine_anchor (store_id TEXT NOT NULL, engine TEXT NOT NULL CHECK (engine = 'postgres'), schema TEXT NOT NULL); INSERT INTO openclaw_engine_anchor VALUES ('ported-store', 'postgres', 'openclaw_state_ported');",
  );
  return sqlitePath;
}

function expectAnchorOnly(sqlitePath: string) {
  using anchor = openNodeSqliteDatabase(sqlitePath, { readOnly: true });
  expect(anchor.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()).toEqual([
    { name: "openclaw_engine_anchor" },
  ]);
}

async function expectPersistedReceipts(
  sel: Parameters<typeof dbContext.withDatabaseEngineSelection>[0],
  env: NodeJS.ProcessEnv,
  pluginId: string,
) {
  const idx = await dbContext.withDatabaseEngineSelection(sel, () =>
    withPluginCache(createPluginCache(), () => readPersistedInstalledPluginIndex({ env })),
  );
  expect(
    Object.keys(idx?.plugins.find((p) => p.pluginId === pluginId)?.sourceAdmissions ?? {}),
  ).not.toHaveLength(0);
}

async function runWithWarnings(run: (session: CliSession) => Promise<void>) {
  const warnings: string[] = [];
  const onWarning = (w: Error | string) => {
    const text = typeof w === "string" ? w : w.message;
    if (text.includes("Plugin source receipt was not recorded")) {
      warnings.push(text);
    }
  };
  const cache = createPluginCache();
  const session = cliLoader.createPluginCliLoadSession(cache);
  process.on("warning", onWarning);
  try {
    await withPluginCache(cache, () => run(session));
  } finally {
    session.close();
    await settlePluginNativeAdmissions(cache);
    await retirePluginCache(cache, undefined, { waitForSettlement: true });
    process.off("warning", onWarning);
  }
  return warnings;
}

const descriptorNames = async (cfg: OpenClawConfig, primaryCommand: string, session: CliSession) =>
  (await cliLoader.loadPluginCliDescriptors({ cfg, primaryCommand, session })).map((d) => d.name);
const rootOwners = (cfg: OpenClawConfig, primaryCommand: string, session: CliSession) =>
  cliLoader.resolvePluginCliRootOwnerIds({ cfg, primaryCommand, session });

function stubStateWorkers(readConns?: string[], publishConns?: string[]) {
  vi.spyOn(stateReadonly, "executeExistingOpenClawStateRead").mockImplementation(
    async (_o, cmd) => {
      readConns?.push(dbContext.getDatabaseEngineSelection()?.postgres?.connection ?? "");
      if (cmd.type === "plugins.deferredMigrations.read") {
        return { ok: true, sourceAdmitted: true, type: cmd.type, pending: [] };
      }
      return cmd.type === "plugins.metadata.read"
        ? { ok: true, sourceAdmitted: true, type: cmd.type, rows: [] }
        : undefined;
    },
  );
  vi.spyOn(stateWorkerStore, "runOpenClawStateWorkerOperation").mockImplementation(
    async (ctx, op) => {
      publishConns?.push(ctx.databaseEngineSelection?.postgres?.connection ?? "");
      return await op({
        execute: (async () => ({ published: true })) as unknown as DomainScope["execute"],
      });
    },
  );
}

async function runMemorySubcommandFlow(
  config: OpenClawConfig,
  pluginId: string,
  sub: "status" | "index",
) {
  expect(await prepareCliDatabaseEngine(["node", "openclaw", "memory", sub])).toBe(false);
  expect(dbContext.getDatabaseEngineSelection()).toBeUndefined();
  const warnings = await runWithWarnings(async (session) => {
    const snap = await resolveConfigWidePluginMetadataSnapshotAsync({ config, env: process.env });
    expect(snap.index.plugins.map((p) => p.pluginId)).toContain(pluginId);
    expect(await descriptorNames(config, "memory", session)).toEqual(["memory"]);
    expect(await rootOwners(config, "memory", session)).toEqual([pluginId]);
    const { program, registeredCfg } = await registerLazyCli("memory", session, sub === "status");
    runtimeSnapshot.setRuntimeConfigSnapshot(registeredCfg, config);
    await ensureCliPluginRegistryLoaded({ scope: "memory", config: registeredCfg });
    await program.parseAsync(["memory", sub], { from: "user" });
  });
  expect(warnings).toEqual([]);
  expect(dbContext.getDatabaseEngineSelection()).toBeUndefined();
}

describe("CLI plugin source receipt state-engine selection", () => {
  it.each(["status", "index"] as const)(
    "forwards configured PostgreSQL state selection to source-receipt workers for memory %s",
    async (subcommand) => {
      const fixture = createReceiptPluginFixture();
      const dsn = "postgresql://127.0.0.1:5432/openclaw_ported_test";
      const config = fixture.makePgConfig("OPENCLAW_TEST_PG_DSN");
      const anchorPath = writePostgresStateAnchor(fixture.stateDir);
      fs.writeFileSync(fixture.configPath, JSON.stringify(config));
      const readConns: string[] = [];
      const publishConns: string[] = [];
      stubStateWorkers(readConns, publishConns);

      await withEnvAsync({ ...fixture.env, OPENCLAW_TEST_PG_DSN: dsn }, () =>
        runMemorySubcommandFlow(config, fixture.pluginId, subcommand),
      );
      expect(fs.readFileSync(fixture.invokedPath, "utf8").trim()).toBe(subcommand);
      expect(new Set(readConns)).toEqual(new Set([dsn]));
      expect(new Set(publishConns)).toEqual(new Set([dsn]));
      expectAnchorOnly(anchorPath);
    },
  );
  it.each([false, true])(
    "persists SQLite state receipts directly (unresolvedOtherFamilyPostgres=%s)",
    async (withUnresolvedWorkboard) => {
      const fixture = createReceiptPluginFixture();
      const families = {
        state: { engine: "sqlite" as const },
        workboard: { engine: "postgres" as const },
      };
      const workboardDb = {
        families,
        postgres: { connection: pgEnvConn("OPENCLAW_UNSET_WORKBOARD_DSN") },
      };
      const config = fixture.makeConfig(withUnresolvedWorkboard ? workboardDb : undefined);
      await dbContext.withDatabaseEngineSelection(sqliteOnly, () =>
        refreshPersistedInstalledPluginIndex({ config, env: fixture.env, reason: "manual" }),
      );
      await resetInMemoryState();
      fs.writeFileSync(fixture.configPath, JSON.stringify(config));
      const resolveSelection = vi.spyOn(dbEngineConfig, "resolveDatabaseEngineSelection");

      await withEnvAsync({ ...fixture.env, OPENCLAW_UNSET_WORKBOARD_DSN: undefined }, async () => {
        const warnings = await runWithWarnings(async (session) => {
          const { program, registeredCfg } = await registerLazyCli(
            "memory",
            session,
            withUnresolvedWorkboard,
          );
          await ensureCliPluginRegistryLoaded({ scope: "memory", config: registeredCfg });
          await program.parseAsync(["memory", "status"], { from: "user" });
        });
        expect(warnings).toEqual([]);
        expect(resolveSelection).not.toHaveBeenCalled();
      });
      expect(fs.readFileSync(fixture.invokedPath, "utf8").trim()).toBe("status");
      await expectPersistedReceipts(sqliteOnly, fixture.env, fixture.pluginId);
    },
  );
  it.skipIf(!connection)(
    "gates plugin evaluation on DSN and PostgreSQL migration readiness, then persists memory status and index receipts",
    async () => {
      const fixture = createReceiptPluginFixture();
      const legacy = writePluginFiles(fixture.stateDir, "legacy-cli", "legacy", false);
      const schemaPrefix = `cli_rcpt_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      const config = fixture.makePgConfig("OPENCLAW_TEST_PG_DSN", schemaPrefix, [legacy.pluginId]);
      const pgEnv = { ...fixture.env, OPENCLAW_TEST_PG_DSN: connection! };
      fs.writeFileSync(fixture.configPath, JSON.stringify(config));
      const pgSelection = await dbEngineConfig.resolveDatabaseEngineSelection(config, pgEnv);
      const ids = [fixture.pluginId, legacy.pluginId];
      const mig = {
        reason: "Retained data needs migration",
        command: "openclaw doctor --fix",
        requiresStateMigration: true as const,
      };
      const pending = ids.map((pluginId) => ({ pluginId, ...mig }));
      const client = new pg.Client({ connectionString: connection });
      await client.connect();
      try {
        await dbContext.withDatabaseEngineSelection(pgSelection, async () => {
          await refreshPersistedInstalledPluginIndex({ config, env: pgEnv, reason: "manual" });
          await recordDeferredPluginMigrations({ env: pgEnv, pending });
        });
        await resetInMemoryState();
        await withEnvAsync({ ...fixture.env, OPENCLAW_TEST_PG_DSN: undefined }, async () => {
          const warnings = await runWithWarnings(async (session) => {
            const snap = await resolveConfigWidePluginMetadataSnapshotAsync({ config });
            expect(snap.index.plugins.map((p) => p.pluginId)).toEqual(expect.arrayContaining(ids));
            expect(await rootOwners(config, "memory", session)).toEqual([fixture.pluginId]);
            expect(await descriptorNames(config, "memory", session)).toEqual([]);
            expect(await descriptorNames(config, "legacy", session)).toEqual([]);
            await registerLazyCli("logs", session, true);
          });
          expect(warnings).toEqual([]);
          const lazy = registerLazyCli("memory", cliLoader.createPluginCliLoadSession(), true);
          await expect(lazy).rejects.toThrow("OPENCLAW_TEST_PG_DSN");
          const load = ensureCliPluginRegistryLoaded({ scope: "memory", config });
          await expect(load).rejects.toThrow("OPENCLAW_TEST_PG_DSN");
        });
        expect([fixture.evalPath, legacy.evalPath].map(fs.existsSync)).toEqual([false, false]);
        await withEnvAsync(pgEnv, () =>
          runWithWarnings(async (session) => {
            expect(await descriptorNames(config, "memory", session)).toEqual([]);
            expect(await descriptorNames(config, "legacy", session)).toEqual([]);
            const { program } = await registerLazyCli("memory", session, true);
            expect(program.commands.map((c) => c.name())).not.toContain("memory");
            const pendingLoad = ensureCliPluginRegistryLoaded({ scope: "memory", config });
            await expect(pendingLoad).rejects.toThrow("openclaw doctor --fix");
          }),
        );
        expect([fixture.evalPath, legacy.evalPath].map(fs.existsSync)).toEqual([false, false]);
        await dbContext.withDatabaseEngineSelection(pgSelection, () =>
          recordDeferredPluginMigrations({ env: pgEnv, pending: [], resolvedPluginIds: ids }),
        );
        for (const sub of ["status", "index"] as const) {
          await dbContext.withDatabaseEngineSelection(pgSelection, () =>
            refreshPersistedInstalledPluginIndex({ config, env: pgEnv, reason: "manual" }),
          );
          await resetInMemoryState();
          await withEnvAsync(pgEnv, () => runMemorySubcommandFlow(config, fixture.pluginId, sub));
          await expectPersistedReceipts(pgSelection, pgEnv, fixture.pluginId);
        }
        expect(fs.existsSync(fixture.evalPath)).toBe(true);
        expect(fs.readFileSync(fixture.invokedPath, "utf8").trim()).toBe("status\nindex");
        expectAnchorOnly(resolveOpenClawStateSqlitePath(pgEnv));
      } finally {
        await closeOpenClawStateDatabaseAsync();
        await dropPostgresTestSchemas(client, schemaPrefix);
        await client.end();
      }
    },
  );
  it("preserves caller-owned engine selection and keeps credential-free discovery metadata-only", async () => {
    const fixture = createReceiptPluginFixture("custom-cli", "custom");
    const anchorPath = writePostgresStateAnchor(fixture.stateDir);
    const config = fixture.makePgConfig("OPENCLAW_MISSING_PG_DSN");
    fs.writeFileSync(fixture.configPath, JSON.stringify(config));

    await withEnvAsync({ ...fixture.env, OPENCLAW_MISSING_PG_DSN: undefined }, async () => {
      const warnings = await runWithWarnings(async (session) => {
        expect(await descriptorNames(config, "custom", session)).toEqual([]);
        await registerLazyCli("logs", session, true);
      });
      expect(warnings).toEqual([]);
      expect(fs.existsSync(fixture.evalPath)).toBe(false);

      const resolveSelection = vi.spyOn(dbEngineConfig, "resolveDatabaseEngineSelection");
      const postgres = {
        connection: "postgresql://127.0.0.1:5432/caller_owned",
        schemaPrefix: "c",
      };
      const caller = { effectiveEngines: resolveDatabaseFamilyEngines(config), postgres };
      stubStateWorkers();
      const ownedWarnings = await dbContext.withDatabaseEngineSelection(caller, () =>
        runWithWarnings(async (session) => {
          expect(await descriptorNames(config, "custom", session)).toEqual(["custom"]);
        }),
      );
      expect(ownedWarnings).toEqual([]);
      expect(fs.existsSync(fixture.evalPath)).toBe(true);
      expect(resolveSelection).not.toHaveBeenCalled();
    });
    expectAnchorOnly(anchorPath);
  });
});
