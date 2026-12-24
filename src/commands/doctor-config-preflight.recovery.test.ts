import fs from "node:fs/promises";
import path from "node:path";
import { expect, it as baseIt, vi } from "vitest";
import { listConfigAuditRecordsForTests } from "../config/io.audit.test-support.js";
import {
  patchConfigHealthEntryToStore,
  readConfigHealthStateFromStore,
} from "../config/io.health-state.js";
import * as configHealthKernel from "../config/io.health-state.kernel.js";
import { createConfigIO } from "../config/io.js";
import { createConfigHealthFingerprint } from "../config/io.observe-state.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { createSqliteFamilyEngines } from "../infra/database-engine/selection-fixture.test-support.js";
import {
  readDeferredPluginMigrations,
  recordDeferredPluginMigrations,
} from "../infra/deferred-plugin-migrations.js";
import * as fsSafe from "../infra/fs-safe.js";
import { requireNodeSqlite } from "../infra/node-sqlite.js";
import { createPluginCache, withPluginCache } from "../plugins/plugin-cache.js";
import { withPluginGenerationSourceCustody } from "../plugins/plugin-generation-source-lookup.js";
import { writeArtifacts } from "../plugins/public-surface.test-support.js";
import { seedInstalledPluginIndex } from "../plugins/test-helpers/installed-plugin-index.js";
import { createNonExitingRuntime } from "../runtime.js";
import { isStatePostgres } from "../state/openclaw-state-db-engine.js";
import * as existingStateWrite from "../state/openclaw-state-db-existing-write.js";
import * as stateRead from "../state/openclaw-state-db-readonly.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  isOpenClawStateDatabaseOpen,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withEnvAsync } from "../test-utils/env.js";
import * as cleanupService from "./cleanup-service.js";
import { runDoctorConfigPreflight } from "./doctor-config-preflight.js";
import { withDoctorConfigPreflightHome } from "./doctor-config-preflight.test-support.js";
import type { DoctorConfigPreflightOptions } from "./doctor/shared/config-migration-result.js";
import { handleReset } from "./onboard-helpers.js";
import { resetCommand } from "./reset.js";

const note = vi.hoisted(() => vi.fn());
vi.mock("../../packages/terminal-core/src/note.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../packages/terminal-core/src/note.js")>()),
  note,
}));

const repairOptions = {
  observe: false,
  migrateState: false,
  migrateLegacyConfig: false,
  repairPrefixedConfig: true,
  invalidConfigNote: false,
} satisfies DoctorConfigPreflightOptions;

const it = baseIt.extend<{ home: string; configPath: string }>({
  home: ({ task: _task }, use) => withDoctorConfigPreflightHome(use),
  configPath: ({ home }, use) => use(path.join(home, ".openclaw", "openclaw.json")),
});
async function expectFiles(files: Record<string, string>) {
  for (const [filename, content] of Object.entries(files)) {
    expect(await fs.readFile(filename, "utf8")).toBe(content);
  }
}
async function expectClobbered(configPath: string, original?: string) {
  const stateDir = path.dirname(configPath);
  const files = (await fs.readdir(stateDir)).filter((name) => name.includes(".clobbered."));
  expect(files).toHaveLength(original === undefined ? 0 : 1);
  if (original !== undefined) {
    await expectFiles({ [path.join(stateDir, files[0]!)]: original });
  }
}

const missingConfigBackup = {
  gateway: { mode: "local", port: 19201 },
  plugins: { enabled: false },
};
const globalPostgres = { engine: "postgres" } as const;
const configResetOptions = { scope: "config", yes: true, nonInteractive: true } as const;
const { DatabaseSync } = requireNodeSqlite();

it.for([
  { scenario: "matching .last-good", suffix: ".last-good", restore: true },
  { scenario: "matching .bak", suffix: ".bak", restore: true },
  { scenario: "no health record", suffix: ".bak", noHealth: true },
  { scenario: "a .bak hash mismatch", suffix: ".bak", tampered: true },
  { scenario: "a .last-good hash mismatch", suffix: ".last-good", tampered: true },
  { scenario: "a redacted .bak", suffix: ".bak", redacted: true },
  { scenario: "a redacted .last-good", suffix: ".last-good", redacted: true },
  { scenario: "a newer writer", suffix: ".bak", newer: true },
  {
    scenario: "a newer .bak and a compatible .last-good",
    suffix: ".bak",
    newer: true,
    fallback: true,
    restore: true,
  },
  { scenario: "global PostgreSQL", suffix: ".bak", database: globalPostgres },
  {
    scenario: "agent-only PostgreSQL",
    suffix: ".bak",
    database: { families: { agent: { engine: "postgres" } } },
  },
  { scenario: "an update in progress", suffix: ".bak", updating: true },
])("handles a missing config with $scenario", async (row, { configPath, home }) => {
  const { suffix, restore, noHealth, tampered, redacted, newer, updating, fallback, database } =
    row;
  const backupPath = `${configPath}${suffix}`;
  const config = {
    ...missingConfigBackup,
    ...(redacted ? { gateway: { ...missingConfigBackup.gateway, auth: { token: "***" } } } : {}),
    ...(newer ? { meta: { lastTouchedVersion: "9999.1.1" } } : {}),
    ...(database ? { database } : {}),
  };
  const raw = `// Authored config\n${JSON.stringify(config, null, 2)}\n`;
  const backup = tampered ? raw.replace("19201", "19202") : raw;
  const restoredPath = fallback ? `${configPath}.last-good` : backupPath;
  const restoredRaw = fallback ? JSON.stringify(missingConfigBackup, null, 2) : raw;
  await fs.writeFile(backupPath, backup);
  if (fallback) {
    await fs.writeFile(restoredPath, restoredRaw);
  }
  if (!noHealth) {
    const fingerprint = createConfigHealthFingerprint({ raw, parsed: config, stat: null });
    patchConfigHealthEntryToStore(
      { env: process.env, homedir: () => home, logger: console },
      configPath,
      {
        lastKnownGood: fingerprint,
        lastPromotedGood: fallback
          ? createConfigHealthFingerprint({
              raw: restoredRaw,
              parsed: missingConfigBackup,
              stat: null,
            })
          : fingerprint,
      },
    );
  }
  note.mockClear();
  const result = await withEnvAsync(
    {
      OPENCLAW_UPDATE_IN_PROGRESS: updating ? "true" : undefined,
      OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: undefined,
    },
    () => runDoctorConfigPreflight(repairOptions),
  );
  expect(result.snapshot.exists).toBe(Boolean(restore));
  await expectFiles({ [backupPath]: backup });
  await expectClobbered(configPath);
  const notes = note.mock.calls.map(([message]) => String(message));
  const skippedNotes = notes.filter((message) => message.includes("Doctor skipped"));
  if (!restore) {
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    if (newer || database) {
      expect(skippedNotes).toHaveLength(1);
      expect(skippedNotes[0]).toContain(backupPath);
      expect(skippedNotes[0]).toContain(newer ? "older than the config" : "selects PostgreSQL");
      expect(skippedNotes[0]).toContain(`copy the verified backup to ${configPath}`);
      expect(skippedNotes[0]).toContain("doctor --fix");
    } else {
      expect(skippedNotes).toHaveLength(0);
    }
    return;
  }
  await expectFiles({ [configPath]: restoredRaw, [restoredPath]: restoredRaw });
  expect(skippedNotes).toHaveLength(0);
  const configNotes = notes.join("\n");
  expect(configNotes).toContain(
    `The config file was missing and was recovered from ${restoredPath}.`,
  );
  expect(configNotes).toContain("reset --scope config");
  expect(listConfigAuditRecordsForTests({ env: process.env, homedir: () => home })).toContainEqual(
    expect.objectContaining({
      event: "config.observe",
      exists: false,
      clobberedPath: null,
      restoredFromBackup: true,
      restoredBackupPath: restoredPath,
    }),
  );
});

async function seedResetConfig(configPath: string, raw = JSON.stringify(missingConfigBackup)) {
  await fs.writeFile(configPath, raw);
  const io = createConfigIO({ configPath });
  const snapshot = await io.readConfigFileSnapshot();
  expect(await io.promoteConfigSnapshotToLastKnownGood(snapshot)).toBe(true);
  return { io, snapshot };
}

it.for([
  { reset: "config", scope: "config" },
  { reset: "config+creds+sessions", scope: "config+creds+sessions" },
  {
    reset: "config+creds+sessions with a credentials failure",
    scope: "config+creds+sessions",
    failCredentials: true,
  },
  { reset: "onboard", scope: "onboard" },
] as const)(
  "keeps the previous config deleted after $reset reset and repeated Doctor repair",
  async (row, { configPath, home }) => {
    const raw = `${JSON.stringify(missingConfigBackup, null, 2)}\n`;
    const lastGood = `${configPath}.last-good`;
    const rotating = `${configPath}.bak`;
    await fs.writeFile(rotating, raw);
    const { io, snapshot } = await seedResetConfig(configPath, raw);
    const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };
    if (row.scope === "onboard") {
      const dbPath = resolveOpenClawStateSqlitePath();
      await closeOpenClawStateDatabaseByPathAsync(dbPath);
      using _ = vi.spyOn(fsSafe, "movePathToTrash").mockImplementationOnce(async (source) => {
        const trashed = path.join(home, "trashed-config.json");
        await fs.rename(source, trashed);
        return trashed;
      });
      await handleReset("config", path.join(home, "workspace"), runtime);
      expect(isOpenClawStateDatabaseOpen(dbPath)).toBe(false);
      expect(openOpenClawStateDatabase().db.isOpen).toBe(true);
    } else {
      using stop = vi.spyOn(cleanupService, "stopGatewayForCleanup").mockResolvedValue(true);
      const options = { ...configResetOptions, scope: row.scope };
      if (!("failCredentials" in row)) {
        await resetCommand(runtime, { ...options, dryRun: true });
        await expectFiles({ [configPath]: raw });
        expect(
          readConfigHealthStateFromStore({ env: process.env, homedir: () => home, logger: console })
            .entries?.[configPath]?.lastPromotedGood?.hash,
        ).toBe(snapshot.hash);
        await resetCommand(runtime, options);
      } else {
        const credentials = path.join(await fs.realpath(path.dirname(configPath)), "credentials");
        await fs.mkdir(credentials, { recursive: true });
        const rm = fs.rm;
        using remove = vi.spyOn(fs, "rm").mockImplementation(async (target, opts) => {
          if (target === credentials) {
            throw new Error("credentials cleanup failed");
          }
          await rm(target, opts);
        });
        await withEnvAsync({ OPENCLAW_OAUTH_DIR: credentials }, async () => {
          await expect(resetCommand(runtime, options)).rejects.toMatchObject({ code: 1 });
        });
        expect(remove).toHaveBeenCalledWith(credentials, { recursive: true, force: true });
        expect(runtime.error).toHaveBeenCalledWith(
          expect.stringContaining("credentials cleanup failed"),
        );
      }
      expect(stop).toHaveBeenCalledTimes(row.scope === "config" ? 0 : 1);
    }
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    await expectFiles({ [lastGood]: raw, [rotating]: raw });
    const first = await runDoctorConfigPreflight(repairOptions);
    expect(first.snapshot.exists).toBe(false);
    await io.writeConfigFile({ plugins: { enabled: false } }, { baseSnapshot: first.snapshot });
    const written = await fs.readFile(configPath, "utf8");
    expect((await io.readConfigFileSnapshot({ recoverSuspicious: true })).raw).toBe(written);
    const second = await runDoctorConfigPreflight(repairOptions);
    expect(second.snapshot.sourceConfig.gateway?.mode).toBeUndefined();
    await expectFiles({ [configPath]: written, [lastGood]: raw, [rotating]: raw });
    await expectClobbered(configPath);
  },
);

it("records a config-only reset without upgrading v41 shared state", async ({
  configPath,
  home,
}) => {
  await seedResetConfig(configPath);
  const dbPath = resolveOpenClawStateSqlitePath();
  await closeOpenClawStateDatabaseByPathAsync(dbPath);
  const schema = `SELECT user_version, schema_version, name, sql
    FROM pragma_user_version, schema_meta, sqlite_schema WHERE meta_key = 'primary' ORDER BY name`;
  const before = (() => {
    using db = new DatabaseSync(dbPath);
    db.exec(`
      ALTER TABLE worker_session_placements DROP COLUMN confirmed_loss_recovery_json;
      PRAGMA user_version = 41;
      UPDATE schema_meta SET schema_version = 41;
      UPDATE config_machine_state SET value_json = '41'
        WHERE state_key = 'state.schema.contentVersion';
    `);
    return db.prepare(schema).all();
  })();
  await resetCommand(createNonExitingRuntime(), configResetOptions);
  await closeOpenClawStateDatabaseByPathAsync(dbPath);
  {
    using db = new DatabaseSync(dbPath, { readOnly: true });
    expect(db.prepare(schema).all()).toEqual(before);
  }
  const deps = { env: process.env, homedir: () => home, logger: console };
  expect(readConfigHealthStateFromStore(deps).entries?.[configPath]?.lastKnownGood?.bytes).toBe(0);
  expect((await runDoctorConfigPreflight(repairOptions)).snapshot.exists).toBe(false);
});

it("warns about both backups when recording the reset fails", async ({ configPath }) => {
  await seedResetConfig(configPath);
  using write = vi.spyOn(configHealthKernel, "writeConfigHealthPatchInDatabase");
  write.mockImplementationOnce(() => {
    throw new Error("health update refused");
  });
  const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };
  await resetCommand(runtime, configResetOptions);
  expect(write).toHaveBeenCalledOnce();
  await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(runtime.error).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining(
      `Move ${configPath}.bak and ${configPath}.last-good aside before running "openclaw doctor --fix"`,
    ),
  );
});

it.for(["an empty health table", "a PostgreSQL anchor"] as const)(
  "resets silently without writing to %s",
  async (store, { configPath }) => {
    await fs.writeFile(configPath, JSON.stringify(missingConfigBackup));
    const dbPath = resolveOpenClawStateSqlitePath();
    if (store === "a PostgreSQL anchor") {
      await fs.mkdir(path.dirname(dbPath), { recursive: true });
      using db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE openclaw_engine_anchor (store_id TEXT, engine TEXT, schema TEXT)");
      db.exec("INSERT INTO openclaw_engine_anchor VALUES ('id', 'postgres', 'state')");
    } else {
      openOpenClawStateDatabase();
      await closeOpenClawStateDatabaseByPathAsync(dbPath);
    }
    const before = await fs.readFile(dbPath);
    const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };
    await resetCommand(runtime, configResetOptions);
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
    expect(runtime.error).not.toHaveBeenCalled();
    await closeOpenClawStateDatabaseByPathAsync(dbPath);
    expect(await fs.readFile(dbPath)).toEqual(before);
  },
);

it("skips state access on config reset with PostgreSQL selected", async ({ configPath }) => {
  await fs.writeFile(configPath, JSON.stringify(missingConfigBackup));
  const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };
  using read = vi.spyOn(stateRead, "withExistingOpenClawStateDatabaseReadOnly");
  using write = vi.spyOn(existingStateWrite, "runExistingOpenClawStateWriteTransaction");
  await withDatabaseEngineSelection(
    {
      effectiveEngines: createSqliteFamilyEngines({ state: "postgres" }),
      postgres: { connection: "postgresql://unused.invalid/reset", schemaPrefix: "reset" },
    },
    async () => {
      expect(isStatePostgres()).toBe(true);
      await resetCommand(runtime, configResetOptions);
    },
  );
  await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(read).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  expect(runtime.error).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32")(
  "unlinks a dangling config symlink without following it",
  async ({ configPath }) => {
    await fs.symlink(`${configPath}.missing`, configPath);
    await resetCommand(createNonExitingRuntime(), configResetOptions);
    await expect(fs.lstat(configPath)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("promotes the first config written after a reset", async ({ configPath }) => {
  const { io } = await seedResetConfig(configPath);
  const runtime = { ...createNonExitingRuntime(), log: vi.fn(), error: vi.fn() };
  await resetCommand(runtime, configResetOptions);
  await io.writeConfigFile(
    { gateway: { mode: "local", port: 19203 }, plugins: { enabled: false } },
    { baseSnapshot: await io.readConfigFileSnapshot() },
  );
  const written = await io.readConfigFileSnapshot();
  expect(await io.promoteConfigSnapshotToLastKnownGood(written)).toBe(true);
  await expectFiles({ [`${configPath}.last-good`]: written.raw ?? "" });
});

it.for(["valid-truncation", "invalid-live-config"] as const)(
  "recovers a cold deferred plugin backup after %s",
  async (input, { configPath, home }) => {
    await withEnvAsync({ OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1" }, async () => {
      const pluginRoot = path.join(home, ".openclaw", "extensions", "codex");
      writeArtifacts(pluginRoot, {
        "package.json": {
          name: "@openclaw/codex",
          version: "2026.11.12",
          type: "module",
          openclaw: { extensions: ["./index.mjs"] },
        },
        "index.mjs": "export default { register() {} };",
        "openclaw.plugin.json": {
          id: "codex",
          configSchema: { type: "object" },
          doctorContract: { configRepair: true },
        },
        "doctor-contract-api.mjs": `
          export function normalizeCompatibilityConfig({ cfg }) {
            const config = structuredClone(cfg);
            const settings = config.plugins.entries.codex.config;
            if (settings.legacyFixture !== undefined) {
              settings.currentFixture = settings.legacyFixture;
              delete settings.legacyFixture;
              return { config, changes: ["Moved legacy fixture input"] };
            }
            return { config: cfg, changes: [] };
          }`,
      });
      const protectedInput = { legacyFixture: "keep until the owner migrates" };
      const healthyConfig = {
        gateway: {
          mode: "local",
          trustedProxies: Array.from({ length: 80 }, (_, index) => `192.0.2.${index}`),
        },
        plugins: {
          load: { paths: [pluginRoot] },
          entries: { codex: { enabled: true, config: protectedInput } },
        },
      };
      const healthy = JSON.stringify(healthyConfig);
      await fs.writeFile(configPath, healthy);
      await fs.writeFile(`${configPath}.bak`, healthy);
      await fs.writeFile(`${configPath}.last-good`, healthy);
      const fingerprint = createConfigHealthFingerprint({
        raw: healthy,
        parsed: healthyConfig,
        stat: await fs.stat(configPath),
      });
      patchConfigHealthEntryToStore(
        { env: process.env, homedir: () => home, logger: { warn() {} } },
        configPath,
        { lastKnownGood: fingerprint, lastPromotedGood: fingerprint },
      );
      await seedInstalledPluginIndex({
        codex: {
          source: "npm",
          spec: "@openclaw/codex@2026.11.12",
          resolvedName: "@openclaw/codex",
          resolvedVersion: "2026.11.12",
          installPath: pluginRoot,
        },
      });
      await recordDeferredPluginMigrations({
        pending: [
          {
            pluginId: "codex",
            reason: "Retained plugin-owned input awaits migration",
            command: "openclaw doctor --fix",
            requiresStateMigration: true,
            configPaths: [["plugins", "entries", "codex", "config"]],
          },
        ],
      });
      const live = JSON.stringify({
        gateway:
          input === "valid-truncation" ? { port: 19202 } : { mode: "local", port: "invalid" },
      });
      await fs.writeFile(configPath, live);
      await using cache = createPluginCache();
      const result = await withPluginCache(cache, () =>
        withPluginGenerationSourceCustody(() => runDoctorConfigPreflight(repairOptions)),
      ).catch(async (error: unknown) => {
        await expectFiles({
          [configPath]: live,
          [`${configPath}.bak`]: healthy,
          [`${configPath}.last-good`]: healthy,
        });
        await expectClobbered(configPath);
        throw error;
      });
      expect(result.snapshot.valid).toBe(true);
      expect(result.snapshot.sourceConfig.plugins?.entries?.codex?.config).toEqual(protectedInput);
      expect(readDeferredPluginMigrations()).toContainEqual(
        expect.objectContaining({ pluginId: "codex", requiresStateMigration: true }),
      );
    });
  },
);

it.for([
  "intact-backup",
  "newer-backup",
  "last-good-only",
  "edited-truncation",
  "repeated-edited-truncation",
  "observed-repeated-truncation",
] as const)(
  "explicitly repairs an already-observed valid truncation using %s",
  async (candidate, { configPath, home }) => {
    const healthy = JSON.stringify({
      gateway: {
        mode: "local",
        port: 19201,
        trustedProxies: Array.from(
          {
            length:
              candidate === "repeated-edited-truncation"
                ? 34
                : candidate === "observed-repeated-truncation"
                  ? 46
                  : 80,
          },
          (_, index) => `192.0.2.${index}`,
        ),
      },
      plugins: { enabled: false },
    });
    await fs.writeFile(configPath, healthy);
    const io = createConfigIO({ configPath });
    const baseline = await io.readConfigFileSnapshot();
    expect(await io.promoteConfigSnapshotToLastKnownGood(baseline)).toBe(true);
    let expected = healthy;
    if (candidate === "newer-backup") {
      await io.writeConfigFile(
        { ...baseline.sourceConfig, update: { channel: "beta" } },
        { baseSnapshot: baseline },
      );
      expected = await fs.readFile(configPath, "utf8");
    }
    if (candidate !== "last-good-only") {
      await fs.writeFile(`${configPath}.bak`, expected);
    }
    const truncated = '{"gateway":{"port":19202}}\n';
    await fs.writeFile(configPath, truncated);
    const observed = await io.readConfigFileSnapshot();
    expect(observed.valid).toBe(true);
    const entry = readConfigHealthStateFromStore({
      env: process.env,
      homedir: () => home,
      logger: console,
    }).entries?.[configPath];
    expect(entry?.lastObservedSuspiciousSignature).toContain(`${observed.hash}:size-drop-`);

    expect(await io.prepareConfigRecovery(observed)).toBeNull();
    await io.readConfigFileSnapshot({ recoverSuspicious: true });
    await expectFiles({ [configPath]: truncated });
    let rejected = truncated;
    const baselineBytes = Buffer.byteLength(healthy);
    const sizeDropThreshold = Math.floor(baselineBytes / 2);
    const edits: { port: number; trustedProxies?: string[] }[] =
      candidate === "observed-repeated-truncation"
        ? [
            {
              port: 19203,
              trustedProxies: Array.from({ length: 7 }, (_, index) => `198.51.100.${index + 1}`),
            },
            { port: 19204, trustedProxies: undefined },
          ]
        : candidate === "repeated-edited-truncation"
          ? [{ port: 19203 }, { port: 19204 }]
          : candidate === "edited-truncation" || candidate === "newer-backup"
            ? [{ port: 19203 }]
            : [];
    for (const gatewayEdit of edits) {
      const before = await io.readConfigFileSnapshot();
      const predecessor = rejected;
      await io.writeConfigFile(
        { ...before.sourceConfig, gateway: { ...before.sourceConfig.gateway, ...gatewayEdit } },
        { baseSnapshot: before },
      );
      rejected = await fs.readFile(configPath, "utf8");
      await expectFiles({ [`${configPath}.bak`]: predecessor });
      if (gatewayEdit.trustedProxies) {
        expect(Buffer.byteLength(rejected)).toBeGreaterThanOrEqual(sizeDropThreshold);
      }
    }
    if (candidate === "observed-repeated-truncation") {
      const rejectedBytes = Buffer.byteLength(rejected);
      expect(rejectedBytes).toBeLessThan(sizeDropThreshold);
      const reread = await io.readConfigFileSnapshot();
      expect(
        readConfigHealthStateFromStore({ env: process.env, homedir: () => home, logger: console })
          .entries?.[configPath]?.lastObservedSuspiciousSignature,
      ).toBe(
        `${reread.hash}:size-drop-vs-last-good:${baselineBytes}->${rejectedBytes},gateway-mode-missing-vs-last-good`,
      );
    }
    if (candidate === "newer-backup") {
      await fs.writeFile(`${configPath}.bak`, expected);
    }
    await runDoctorConfigPreflight({ ...repairOptions, repairPrefixedConfig: false });
    await expectFiles({ [configPath]: rejected });
    await expectClobbered(configPath);

    const result = await runDoctorConfigPreflight(repairOptions);
    expect(result.snapshot.valid).toBe(true);
    await expectFiles({
      [configPath]: expected,
      [`${configPath}.last-good`]: healthy,
    });
    await expectClobbered(configPath, rejected);
  },
);

it.for(["healthy-reseed", "tampered-promotion", "intentional-reduction"] as const)(
  "does not roll back valid config for %s during explicit repair",
  async (scenario, { configPath }) => {
    const config = {
      gateway: {
        mode: "local" as const,
        trustedProxies: Array.from({ length: 80 }, (_, index) => `192.0.2.${index}`),
      },
      plugins: { enabled: false },
    };
    const healthy = JSON.stringify(config);
    await fs.writeFile(configPath, healthy);
    const io = createConfigIO({ configPath });
    const baseline = await io.readConfigFileSnapshot();
    expect(await io.promoteConfigSnapshotToLastKnownGood(baseline)).toBe(true);
    let original = JSON.stringify({
      ...config,
      gateway: { ...config.gateway, port: 19202 },
    });
    if (scenario === "intentional-reduction") {
      await io.writeConfigFile(
        { gateway: { mode: "local", port: 19202 }, plugins: { enabled: false } },
        { baseSnapshot: baseline, allowConfigSizeDrop: true },
      );
      original = await fs.readFile(configPath, "utf8");
      await fs.unlink(`${configPath}.bak`);
    } else {
      if (scenario === "tampered-promotion") {
        original = '{"gateway":{"mode":"local","port":19202}}\n';
        await fs.writeFile(`${configPath}.last-good`, healthy + "\n");
      }
      await fs.writeFile(configPath, original);
    }
    await io.readConfigFileSnapshot();
    const result = await runDoctorConfigPreflight(repairOptions);
    expect(result.snapshot.valid).toBe(true);
    await expectFiles({ [configPath]: original });
    await expectClobbered(configPath);
  },
);

it.for([true, false])(
  "keeps the active included prompt grant %s ahead of an opposite older backup",
  async (grant, { configPath, home }) => {
    const backup = JSON.stringify({
      gateway: { mode: "local" },
      plugins: {
        enabled: false,
        entries: { example: { hooks: { allowPromptInjection: !grant } } },
      },
    });
    const lastGoodPath = configPath + ".last-good";
    await fs.writeFile(lastGoodPath, backup);
    const fingerprint = createConfigHealthFingerprint({
      raw: backup,
      parsed: JSON.parse(backup),
      stat: await fs.stat(lastGoodPath),
    });
    patchConfigHealthEntryToStore(
      { env: process.env, homedir: () => home, logger: { warn() {} } },
      configPath,
      { lastKnownGood: fingerprint, lastPromotedGood: fingerprint },
    );
    const includePath = path.join(path.dirname(configPath), "active-policy.json");
    const included = JSON.stringify({
      enabled: false,
      entries: { example: { hooks: { allowPromptInjection: grant } } },
    });
    const original = JSON.stringify({
      gateway: { mode: "local" },
      plugins: { $include: "active-policy.json" },
      update: { channel: "beta" },
    });
    await fs.writeFile(includePath, included);
    await fs.writeFile(configPath, original);
    const result = await runDoctorConfigPreflight(repairOptions);
    expect(result.snapshot.sourceConfig.plugins?.entries?.example?.hooks).toMatchObject({
      allowPromptInjection: grant,
    });
    await expectFiles({ [configPath]: original, [includePath]: included, [lastGoodPath]: backup });
    await expectClobbered(configPath);
  },
);

it("preserves an invalid future-writer config instead of restoring an older backup", async ({
  configPath,
}) => {
  const original = '{ meta: { lastTouchedVersion: "9999.1.1" }, gateway: { mode: "invalid" } }\n';
  const backup = '{ gateway: { mode: "local", port: 19091 }, plugins: { enabled: false } }\n';

  await fs.writeFile(configPath, backup);
  const io = createConfigIO({ configPath });
  expect(await io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot())).toBe(
    true,
  );

  await fs.writeFile(configPath, original);

  const result = await withEnvAsync(
    { OPENCLAW_ALLOW_OLDER_BINARY_DESTRUCTIVE_ACTIONS: undefined },
    () => runDoctorConfigPreflight(repairOptions),
  );

  await expectFiles({ [configPath]: original, [`${configPath}.last-good`]: backup });
  expect(result.snapshot.valid).toBe(false);
  expect(result.snapshot.config.gateway?.port).toBeUndefined();
  await expectClobbered(configPath);
});

it.for(["authored", "env", "include"] as const)(
  "Doctor repairs only authored OTel backups without flattening %s ownership",
  async (owner, { configPath }) => {
    const includePath = path.join(path.dirname(configPath), "otel.json5");
    const includeRaw = '{ enabled: true, protocol: "grpc", traces: true }\n';
    const original = '{"update":{"channel":"stable"}}\n';
    const otel = {
      enabled: true,
      protocol: owner === "env" ? "${OTEL_PROTOCOL}" : "grpc",
      traces: true,
    };
    const backup = JSON.stringify({
      gateway: { mode: "local" },
      plugins: { enabled: false },
      diagnostics: { otel: owner === "include" ? { $include: "./otel.json5" } : otel },
    });
    await fs.writeFile(configPath, original);
    await fs.writeFile(`${configPath}.bak`, backup);
    if (owner === "include") {
      await fs.writeFile(includePath, includeRaw);
    }

    const result = await withEnvAsync({ OTEL_PROTOCOL: "grpc" }, () =>
      runDoctorConfigPreflight(repairOptions),
    );
    await expectFiles({ [`${configPath}.bak`]: backup });
    if (owner === "authored") {
      expect(result.snapshot).toMatchObject({ valid: true, legacyIssues: [] });
      expect(JSON.parse(await fs.readFile(configPath, "utf8"))).toMatchObject({
        gateway: { mode: "local" },
        diagnostics: { otel: { enabled: false, traces: true } },
      });
      expect(result.snapshot.config.diagnostics?.otel?.protocol).toBeUndefined();
    } else {
      await expectFiles({ [configPath]: original });
    }
    if (owner === "include") {
      expect(await fs.readFile(includePath, "utf8")).toBe(includeRaw);
    }
    await expectClobbered(configPath, owner === "authored" ? original : undefined);
  },
);

it("recovers roster ownership and the legacy default after runtime recovery refuses it", async ({
  configPath,
  home,
}) => {
  const entries = Object.fromEntries(
    ["alpha", "beta", "gamma"].map((id) => [id, { workspace: path.join(home, `workspace-${id}`) }]),
  );
  const bindings = [{ agentId: "beta", match: { channel: "discord" } }];
  const backup = JSON.stringify({
    gateway: { mode: "local" },
    plugins: { enabled: false },
    agents: {
      list: Object.entries(entries).map(([id, config]) =>
        Object.assign({ id }, config, id === "alpha" ? { default: true } : {}),
      ),
    },
    bindings,
  });
  const lastGoodPath = `${configPath}.last-good`;
  await fs.writeFile(lastGoodPath, backup);
  const fingerprint = createConfigHealthFingerprint({
    raw: backup,
    parsed: JSON.parse(backup),
    stat: await fs.stat(lastGoodPath),
  });
  patchConfigHealthEntryToStore(
    { env: process.env, homedir: () => home, logger: { warn() {} } },
    configPath,
    { lastKnownGood: fingerprint, lastPromotedGood: fingerprint },
  );
  const original = '{ "gateway": { "mode": "local" },';
  await fs.writeFile(configPath, original);
  const warn = vi.fn();
  const io = createConfigIO({
    configPath,
    env: process.env,
    observe: false,
    logger: { warn, error() {} },
  });
  const restored = await io.recoverConfigFromLastKnownGood({
    snapshot: await io.readConfigFileSnapshot(),
    reason: "doctor-invalid-config",
  });
  expect(restored).toBe(false);
  await expectFiles({ [configPath]: original, [lastGoodPath]: backup });
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining("Config last-known-good recovery skipped"),
  );
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("agents.list"));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("openclaw doctor --fix"));
  await expectClobbered(configPath);
  const snapshot = (await runDoctorConfigPreflight(repairOptions)).snapshot;
  expect(snapshot.valid).toBe(true);
  expect(snapshot.config.bindings).toEqual(bindings);
  expect(snapshot.config.agents?.defaults?.systemAgent?.agentId).toBe("alpha");
  expect(snapshot.config.agents?.entries).toEqual(entries);
  await expectFiles({ [lastGoodPath]: backup });
  await expectClobbered(configPath, original);
});

it("keeps a custom cron locator until state repair can preserve its retired data", async ({
  configPath,
  home,
}) => {
  const storePath = path.join(home, "custom-cron", "jobs.json");
  await fs.mkdir(path.dirname(storePath), { recursive: true });
  const original = JSON.stringify({ cron: { store: storePath }, update: { channel: "stable" } });
  const backup = '{"gateway":{"mode":"local"},"plugins":{"enabled":false}}\n';
  const retired = '{"version":1,"jobs":[{"id":"retained"}]}\n';
  await fs.writeFile(configPath, original);
  await fs.writeFile(`${configPath}.bak`, backup);
  await fs.writeFile(storePath, retired);

  await expect(runDoctorConfigPreflight(repairOptions)).rejects.toThrow(/openclaw doctor --fix/);

  await expectFiles({
    [configPath]: original,
    [`${configPath}.bak`]: backup,
    [storePath]: retired,
  });
  await expectClobbered(configPath);
});

it.for([
  "none",
  "both-roots",
  "OPENCLAW_HOME",
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
] as const)(
  "renames legacy config only without a relocation control (%s), then stays unchanged",
  async (selector, { configPath: target, home }) => {
    const stateDir = path.dirname(target);
    const source = path.join(stateDir, "clawdbot.json");
    await fs.writeFile(source, "{}\n");
    const original = await fs.stat(source, { bigint: true });
    if (selector === "both-roots") {
      await fs.mkdir(path.join(home, ".clawdbot"));
    }
    await withEnvAsync(
      {
        OPENCLAW_HOME: selector === "OPENCLAW_HOME" ? home : undefined,
        OPENCLAW_STATE_DIR: selector === "OPENCLAW_STATE_DIR" ? stateDir : undefined,
        OPENCLAW_CONFIG_PATH: selector === "OPENCLAW_CONFIG_PATH" ? target : undefined,
      },
      async () => {
        await runDoctorConfigPreflight({ migrateState: false, invalidConfigNote: false });
        if (selector !== "none") {
          await expect(fs.readFile(source, "utf8")).resolves.toBe("{}\n");
          await expect(fs.stat(target)).rejects.toMatchObject({ code: "ENOENT" });
        } else {
          const renamed = await fs.stat(target, { bigint: true });
          expect([renamed.dev, renamed.ino]).toEqual([original.dev, original.ino]);
          await expect(fs.readFile(target, "utf8")).resolves.toBe("{}\n");
          await expect(fs.stat(source)).rejects.toMatchObject({ code: "ENOENT" });
          await runDoctorConfigPreflight({ migrateState: false, invalidConfigNote: false });
          const again = await fs.stat(target, { bigint: true });
          expect(again).toMatchObject({
            dev: renamed.dev,
            ino: renamed.ino,
            mtimeNs: renamed.mtimeNs,
          });
        }
      },
    );
  },
);

const agentEntries = (...ids: string[]) => ({
  ownership: "explicit" as const,
  defaults: { systemAgent: { agentId: "main" } },
  entries: Object.fromEntries(ids.map((id) => [id, {}])),
});
const editedAgents = Array.from({ length: 30 }, (_, index) => `agent-${index}`);

it.for(
  [
    { edit: "agents removed and one added", config: { agents: agentEntries("main", "hand") } },
    { edit: "agents only removed", config: { agents: agentEntries("main") } },
    { edit: "only a changed gateway left", config: { gateway: { mode: "local", port: 19203 } } },
    { edit: "only the older gateway left", config: { gateway: { mode: "local", port: 19201 } } },
    {
      edit: "only the older gateway left and the newest copy missing",
      config: { gateway: { mode: "local", port: 19201 } },
      newestMissing: true,
    },
    { edit: "only an unchanged gateway left", config: {} },
    { edit: "gateway mode missing", config: { gateway: { port: 19202 } }, restored: true },
  ].flatMap((row) => (["load", "loadAsync", "doctor"] as const).map((route) => ({ row, route }))),
)("$route after an external edit: $row.edit", async ({ row, route }, { configPath }) => {
  const { config, restored = false, newestMissing = false } = row;
  const warn = vi.fn();
  const io = createConfigIO({ configPath, logger: { warn, error: vi.fn() } });
  const full = {
    gateway: { mode: "local" as const, port: 19202 },
    agents: agentEntries("main", ...editedAgents),
    plugins: { enabled: false },
  };
  const older = { ...full, gateway: { ...full.gateway, port: 19201 } };
  await fs.writeFile(configPath, JSON.stringify(older));
  await io.writeConfigFile(older, { baseSnapshot: await io.readConfigFileSnapshot() });
  await io.writeConfigFile(
    { ...full, update: { channel: "beta" } },
    { baseSnapshot: await io.readConfigFileSnapshot() },
  );
  expect(await io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot())).toBe(
    true,
  );
  const newest = await fs.readFile(configPath, "utf8");
  const backup = await fs.readFile(`${configPath}.bak`, "utf8");
  expect(backup).not.toBe(newest);

  const edited = `${JSON.stringify({ gateway: { mode: "local" }, ...config }, null, 2)}\n`;
  await fs.writeFile(configPath, edited);
  if (newestMissing) {
    await fs.rm(`${configPath}.last-good`);
  }
  if (route === "load") {
    io.loadConfig();
  } else if (route === "loadAsync") {
    await io.loadConfigAsync();
  } else {
    await runDoctorConfigPreflight(repairOptions);
  }

  await expectFiles({
    [configPath]: restored ? (route === "doctor" ? newest : backup) : edited,
    ...(newestMissing ? {} : { [`${configPath}.last-good`]: newest }),
  });
  await expectClobbered(configPath, restored ? edited : undefined);
  if (!restored) {
    const snapshot = await io.readConfigFileSnapshot();
    expect(await io.promoteConfigSnapshotToLastKnownGood(snapshot)).toBe(false);
    expect(warn.mock.calls.flat().join("\n")).toContain("Your config shrank from ");
  }
});

it.for(["intact", "missing", "changed"] as const)(
  "accepts a smaller edited file only once it is copied over the good copy: %s copy",
  async (goodCopyState, { configPath }) => {
    note.mockClear();
    const io = createConfigIO({ configPath, logger: { warn: vi.fn(), error: vi.fn() } });
    const full = {
      gateway: { mode: "local" as const },
      agents: agentEntries("main", ...editedAgents),
    };
    await fs.writeFile(configPath, JSON.stringify(full));
    const start = async () =>
      await io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot());
    const doctor = async (repairPrefixedConfig: boolean) => {
      note.mockClear();
      await runDoctorConfigPreflight({
        ...repairOptions,
        repairPrefixedConfig,
        invocationPurpose: "doctor",
      });
      return note.mock.calls.map(([message]) => String(message)).join("\n");
    };
    expect(await start()).toBe(true);
    const before = (await fs.stat(configPath)).size;

    const small = '{"gateway":{"mode":"local"}}\n';
    await fs.writeFile(configPath, small);
    const goodCopy = `${configPath}.last-good`;
    if (goodCopyState === "missing") {
      await fs.rm(goodCopy);
    } else if (goodCopyState === "changed") {
      await fs.writeFile(goodCopy, JSON.stringify({ ...full, agents: agentEntries("main") }));
    }
    const shrank = `Your config shrank from ${before} to ${small.length} bytes: ${configPath}.`;
    for (const repair of [false, true]) {
      expect(await start()).toBe(false);
      const notice = await doctor(repair);
      expect(notice).toContain(shrank);
      expect(notice.includes(`Compare it with ${goodCopy}.`)).toBe(goodCopyState !== "missing");
      await expectFiles({ [configPath]: small });
    }
    if (goodCopyState !== "intact") {
      await fs.rm(configPath);
      expect(await doctor(false)).not.toContain("Your config");
      return;
    }

    await fs.copyFile(configPath, goodCopy);
    expect(await start()).toBe(true);
    expect(await start()).toBe(true);
    expect(await doctor(false)).not.toContain("Your config");
    expect(await doctor(true)).not.toContain("Your config");
    await expectFiles({ [configPath]: small });
  },
);

it.for([
  {
    edit: "a missing gateway mode",
    config: { gateway: { port: 19202 } },
    copy: ".last-good",
    recorded: true,
  },
  {
    edit: "a missing gateway mode without recorded history",
    config: { gateway: {} },
    copy: ".last-good",
    agents: ["main"],
  },
  { edit: "no recorded history", config: { gateway: { mode: "local" } }, copy: ".last-good" },
  { edit: "only a backup left", config: { gateway: { mode: "local" } }, copy: ".bak" },
])("names the copy to compare after $edit", async (row, { configPath }) => {
  const { config, copy, recorded = false, agents = ["main", ...editedAgents] } = row;
  note.mockClear();
  const io = createConfigIO({ configPath, logger: { warn: vi.fn(), error: vi.fn() } });
  const healthy = JSON.stringify({
    gateway: { mode: "local" },
    agents: agentEntries(...agents),
  });
  if (!recorded) {
    await fs.writeFile(`${configPath}.bak`, healthy);
  } else {
    await fs.writeFile(configPath, healthy);
    expect(await io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot())).toBe(
      true,
    );
  }
  const goodCopy = `${configPath}${copy}`;
  await fs.writeFile(goodCopy, healthy);
  const small = JSON.stringify(config);
  await fs.writeFile(configPath, small);
  expect(await io.promoteConfigSnapshotToLastKnownGood(await io.readConfigFileSnapshot())).toBe(
    false,
  );
  await runDoctorConfigPreflight({
    ...repairOptions,
    repairPrefixedConfig: false,
    invocationPurpose: "doctor",
  });
  expect(note.mock.calls.map(([message]) => String(message)).join("\n")).toContain(
    `Your config shrank from ${healthy.length} to ${small.length} bytes: ${configPath}. Compare it with ${goodCopy}.`,
  );
  await expectFiles({ [configPath]: small, [goodCopy]: healthy });
});
