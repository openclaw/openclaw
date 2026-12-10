import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gunzipSync } from "node:zlib";
import { afterAll, expect, it } from "vitest";
import { createFixtureLifetime } from "../../test/helpers/fixture-lifetime.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  generateStoredDeviceIdentity,
  insertStoredDeviceIdentityIfAbsent,
  readStoredDeviceIdentity,
} from "../infra/device-identity-store.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../infra/kysely-sync.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { revokeSqliteDatabaseAdmissionsForPath } from "../infra/sqlite-database-admission.js";
import { hasActiveStartupMigrationLeaseForTest } from "../infra/startup-migration-checkpoint.test-support.js";
import { ensureOpenClawAgentDatabaseSchema } from "../state/openclaw-agent-db.js";
import { repairAuditEventsSchema } from "../state/openclaw-state-db-audit-migration.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import type { DB as StateDatabase } from "../state/openclaw-state-db.generated.js";
import {
  closeOpenClawStateDatabaseByPathAsync,
  closeOpenClawStateDatabaseAsync,
  closeOpenClawStateDatabaseForTest,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  createBuiltRuntime,
  createSourceRuntime,
  runSourceRuntime,
} from "./doctor-config-preflight.process.test-support.js";
import { doctorConfigRuntimeEntrypoints } from "./doctor-config-runtime.test-support.js";

const tempDirs = createFixtureLifetime();
afterAll(() => tempDirs.cleanup());

function manifest(root: string): Record<string, string> {
  // Ignore lifecycle scratch and SQLite reader noise; persisted state stays byte-identical.
  return Object.fromEntries(
    listDirectoryTreeStrictSync(root)
      .map((walkEntry) => walkEntry.dirent)
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)))
      .filter((relative) => relative.split(path.sep)[0] !== "tmp" && !relative.endsWith("-shm"))
      .toSorted()
      .map((relative) => [
        relative,
        createHash("sha256")
          .update(fs.readFileSync(path.join(root, relative)))
          .digest("hex"),
      ]),
  );
}

function schemaMetadata(databasePath: string) {
  // Inspect a private copy: opening a consolidated WAL database can itself create a WAL.
  const root = tempDirs.createTempDir("openclaw-admission-schema-");
  const copy = path.join(root, "database.sqlite");
  for (const suffix of ["", "-wal", "-shm"]) {
    if (fs.existsSync(`${databasePath}${suffix}`)) {
      fs.copyFileSync(`${databasePath}${suffix}`, `${copy}${suffix}`);
    }
  }
  const db = new DatabaseSync(copy);
  try {
    return {
      userVersion: db.prepare("PRAGMA user_version").get()?.user_version,
      schemaMeta: db.prepare("SELECT * FROM schema_meta ORDER BY rowid").all(),
      rows: Object.fromEntries(
        db
          .prepare(
            "SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
          )
          .all()
          .map(({ name }) => {
            assert(typeof name === "string");
            return [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()];
          }),
      ),
    };
  } finally {
    db.close();
  }
}

function writeJson(file: string, value: unknown) {
  fs.writeFileSync(file, JSON.stringify(value));
}

function fixtureEnv(root: string, stateDir: string, configPath: string): NodeJS.ProcessEnv {
  return {
    HOME: root,
    USERPROFILE: root,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: configPath,
    OPENCLAW_DISABLE_BUNDLED_PLUGINS: "1",
    NO_COLOR: "1",
  };
}

function runFixture(runtimeRoot: string, env: NodeJS.ProcessEnv, script: string) {
  return tempDirs.track(
    runSourceRuntime(runtimeRoot, env, ["--input-type=module", "--eval", script], 60_000),
  );
}

type AdmissionCase = {
  workspace?: boolean;
  repairable?: boolean;
  config?: "clobbered" | "local" | "absent";
  consolidated?: boolean;
  unavailablePlugin?: boolean;
  selectedSession?: boolean;
  restored?: boolean;
  redirected?: boolean;
  identityFile?: string;
  canonicalIdentity?: boolean;
};
it.each<[string, AdmissionCase]>([
  ["Config auto-restored from backup", { config: "clobbered", restored: true }],
  ["Config auto-restored from backup", { config: "clobbered", restored: true, redirected: true }],
  ["Legacy workspace setup state requires migration", { config: "clobbered", workspace: true }],
  ["Legacy session store requires migration", { selectedSession: true }],
  ["Missing config", { config: "absent" }],
  ["Missing config", { config: "absent", consolidated: true }],
  ["Configured plugin load path is unavailable", { consolidated: true, unavailablePlugin: true }],
  ["OpenClaw config is invalid", { consolidated: true, unavailablePlugin: true, repairable: true }],
  ["Legacy device identity is invalid or unsupported", { identityFile: "device.json" }],
  ["__CANONICAL_IDENTITY_READY__", { identityFile: "device.json", canonicalIdentity: true }],
])(
  "startup admission preserves shipped state: %s (%j)",
  async (
    reason,
    {
      workspace = false,
      repairable = false,
      config = "local",
      consolidated,
      unavailablePlugin,
      selectedSession,
      restored,
      redirected,
      identityFile,
      canonicalIdentity,
    },
  ) => {
    const root = fs.realpathSync(tempDirs.createTempDir("openclaw-startup-admission-"));
    const preparedPreflightUrl = resolveRuntimeWorkerUrl(doctorConfigRuntimeEntrypoints.preflight);
    const compiled = preparedPreflightUrl.pathname.endsWith(".js");
    const runtimeRoot = compiled
      ? createBuiltRuntime(root, fileURLToPath(new URL("../", preparedPreflightUrl)))
      : createSourceRuntime(root);
    // Keep package discovery fixture-local in both source and prepared subprocesses.
    const runtimeLocation = compiled
      ? { root: runtimeRoot }
      : {
          currentModuleUrl: pathToFileURL(
            path.join(runtimeRoot, "src/commands/doctor-config-runtime.test-support.ts"),
          ).href,
        };
    const runtimeUrl = (entry: Parameters<typeof resolveRuntimeWorkerUrl>[0]) =>
      resolveRuntimeWorkerUrl({ ...entry, ...runtimeLocation }).href;
    const stateDir = path.join(root, "state");
    const workspaceDir = path.join(
      stateDir,
      config === "clobbered" ? "recovered-workspace" : "workspace",
    );
    const configPath = path.join(stateDir, "openclaw.json");
    const baseEnv = fixtureEnv(root, stateDir, configPath);
    const admitted = restored || canonicalIdentity || (unavailablePlugin && !repairable);
    const databasePath = path.join(stateDir, "state", "openclaw.sqlite");
    // Logs live under the state dir, which file logging refuses when group-writable (umask 0002).
    fs.mkdirSync(stateDir, { mode: 0o700 });
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    fs.mkdirSync(path.join(stateDir, "agents", "main", "agent"), { recursive: true });
    fs.mkdirSync(workspaceDir);
    if (selectedSession || admitted) {
      // Config admission and legacy-session checks begin with current credential ownership.
      openOpenClawStateDatabase({ path: databasePath, env: baseEnv });
      await closeOpenClawStateDatabaseByPathAsync(databasePath);
    } else {
      fs.writeFileSync(
        databasePath,
        gunzipSync(fs.readFileSync("test/fixtures/sqlite/openclaw-state-v2026.7.1-2.sqlite.gz")),
      );
    }
    // Keeping this idle connection open retains a real WAL in the manifest.
    const prepared = new DatabaseSync(databasePath);
    try {
      prepared.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
      if (!selectedSession) {
        repairAuditEventsSchema(prepared);
      }
      const identity = canonicalIdentity ? generateStoredDeviceIdentity() : undefined;
      if (identity) {
        insertStoredDeviceIdentityIfAbsent(identity, { env: baseEnv });
      } else if (admitted) {
        expect(readStoredDeviceIdentity({ env: baseEnv })).toBeNull();
      }
      if (consolidated) {
        prepared.close();
      }
      if (config !== "absent") {
        writeJson(configPath, {
          // A missing plugin path is advisory; an invalid port must still refuse
          // before state writes, even when the session keys can be migrated.
          gateway: { mode: "local", ...(repairable ? { port: "invalid" } : {}) },
          plugins: unavailablePlugin
            ? { load: { paths: [path.join(root, "missing-plugin")] } }
            : { enabled: false },
          agents: selectedSession
            ? { entries: { agent: { workspace: workspaceDir } } }
            : { defaults: { workspace: workspaceDir } },
          session: selectedSession
            ? { store: path.join(stateDir, "external/{agentId}/sessions.json") }
            : repairable
              ? { idleMinutes: 45 }
              : undefined,
        });
        if (config === "clobbered") {
          fs.copyFileSync(configPath, `${configPath}.bak`);
          fs.writeFileSync(
            configPath,
            '{"update":{"channel":"stable"},"env":{"vars":{"OPENCLAW_GATEWAY_TOKEN":"discarded-test-token"}}}\n',
          );
        }
      }
      if (selectedSession) {
        const legacyStore = path.join(stateDir, "external", "agent", "sessions.json");
        fs.mkdirSync(path.dirname(legacyStore), { recursive: true });
        writeJson(legacyStore, {
          "agent:agent:retained": {
            sessionId: "retained-session",
            sessionFile: "retained-session.jsonl",
            updatedAt: 1,
          },
        });
        fs.writeFileSync(
          path.join(path.dirname(legacyStore), "retained-session.jsonl"),
          '{"type":"session","version":3,"id":"retained-session"}\n' +
            '{"type":"message","id":"retained-message","parentId":null,"message":{"role":"user","content":[{"type":"text","text":"Retained before startup"}]}}\n',
        );
      }
      if (workspace) {
        writeJson(path.join(workspaceDir, "openclaw-workspace-state.json"), {
          version: 1,
          bootstrapSeededAt: "2026-07-02T00:00:00.000Z",
          setupCompletedAt: "2026-07-02T00:00:00.000Z",
        });
      }
      const identityPath = identityFile ? path.join(stateDir, "identity", identityFile) : null;
      const legacyIdentityRaw = '{"retiredIdentity":"leave for Doctor"}\n';
      if (identityPath) {
        fs.mkdirSync(path.dirname(identityPath), { recursive: true });
        fs.writeFileSync(identityPath, legacyIdentityRaw);
      }
      fs.writeFileSync(
        path.join(stateDir, "agents", "main", "agent", "auth-profiles.json"),
        '{"version":1,"profiles":{}}\n',
      );
      const configBefore = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : null;
      const schemaBefore = schemaMetadata(databasePath);
      const before = manifest(stateDir);
      expect(schemaBefore.userVersion).toBe(
        selectedSession || admitted ? OPENCLAW_STATE_SCHEMA_VERSION : 1,
      );
      if (!selectedSession && !admitted) {
        expect(Boolean(before[path.join("state", "openclaw.sqlite-wal")])).toBe(!consolidated);
      }
      const entry = `
        const { ensureConfigReady } = await import(${JSON.stringify(runtimeUrl(doctorConfigRuntimeEntrypoints.configGuard))});
        const { ExitError } = await import(${JSON.stringify(runtimeUrl(doctorConfigRuntimeEntrypoints.runtime))});
        await ensureConfigReady({
          commandPath: ["gateway", "run"],
          runtime: { log: console.log, error: console.error, exit(code) { throw new ExitError(code); } },
        });
        if (${Boolean(unavailablePlugin)}) {
          const { runStartupConfigPreflight } = await import(${JSON.stringify(runtimeUrl(doctorConfigRuntimeEntrypoints.startup))});
          const { snapshot } = await runStartupConfigPreflight({ gateway: false, observe: false });
          console.log("AVAILABILITY_WARNINGS=" + JSON.stringify(snapshot.warnings));
        }
        if (${Boolean(restored)} && process.env.OPENCLAW_GATEWAY_TOKEN) {
          throw new Error("Discarded clobbered config environment leaked through admission.");
        }
        if (${Boolean(redirected)} &&
            (process.env.PGCLI_ADMISSION_BOOTSTRAP !== "retained" ||
             process.env.PGCLI_ADMISSION_DOTENV !== "retained")) {
          throw new Error("Config recovery discarded accepted routing or dotenv environment.");
        }
        if (${Boolean(canonicalIdentity)}) {
          const { isDeepStrictEqual } = await import("node:util");
          const { readStoredDeviceIdentityReadOnly } = await import(${JSON.stringify(
            runtimeUrl({
              currentModuleUrl: import.meta.url,
              sourceWorkerName: "../infra/device-identity-store",
              distWorkerPath: "infra/device-identity-store.js",
            }),
          )});
          if (!isDeepStrictEqual(readStoredDeviceIdentityReadOnly(), ${JSON.stringify(identity)})) {
            throw new Error("Startup replaced the canonical identity.");
          }
          console.log("__CANONICAL_IDENTITY_READY__");
        }
      `;
      const env: NodeJS.ProcessEnv = {
        ...baseEnv,
        PATH: process.env.PATH,
        OPENCLAW_WORKSPACE_DIR:
          config === "clobbered" ? path.join(stateDir, "empty-workspace") : workspaceDir,
        OPENCLAW_BUNDLED_PLUGINS_DIR: path.join(root, "bundled"),
      };
      if (redirected) {
        fs.mkdirSync(path.join(root, ".openclaw"));
        writeJson(path.join(root, ".openclaw", "openclaw.json"), {
          env: {
            vars: {
              OPENCLAW_STATE_DIR: stateDir,
              PGCLI_ADMISSION_BOOTSTRAP: "retained",
            },
          },
        });
        fs.writeFileSync(path.join(stateDir, ".env"), "PGCLI_ADMISSION_DOTENV=retained\n");
        delete env.OPENCLAW_STATE_DIR;
        delete env.OPENCLAW_CONFIG_PATH;
      }
      const result = await runFixture(
        runtimeRoot,
        env,
        `
        try {
          ${entry}
        } catch (error) {
          console.error(error.message);
          process.exitCode = typeof error.code === "number" ? error.code : 1;
        }
      `,
      );
      const output = `${result.stdout}\n${result.stderr}`;
      expect(result.code, output).toBe(admitted ? 0 : 78);
      expect(output).toContain(reason);
      if (admitted) {
        expect(schemaMetadata(databasePath).userVersion).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
      }
      if (identityPath) {
        expect(fs.readFileSync(identityPath, "utf8")).toBe(legacyIdentityRaw);
      }
      if (restored) {
        expect(fs.readFileSync(configPath, "utf8")).toBe(
          fs.readFileSync(`${configPath}.bak`, "utf8"),
        );
      } else if (unavailablePlugin && !repairable) {
        // An unavailable package is advisory; startup preserves its current config and inputs.
        expect(fs.readFileSync(configPath, "utf8")).toBe(configBefore);
        expect(fs.existsSync(`${configPath}.bak`)).toBe(false);
        const warningLine = output
          .split("\n")
          .find((line) => line.startsWith("AVAILABILITY_WARNINGS="));
        assert(warningLine, "Admission must expose its typed availability warning");
        const warnings = JSON.parse(warningLine.slice("AVAILABILITY_WARNINGS=".length));
        expect(warnings).toContainEqual(
          expect.objectContaining({
            code: "configured-plugin-path-unavailable",
            path: "plugins.load.paths",
            source: path.join(root, "missing-plugin"),
          }),
        );
        const after = manifest(stateDir);
        for (const [file, hash] of Object.entries(before)) {
          if (!file.startsWith(path.join("state", "openclaw.sqlite"))) {
            expect(after[file], file).toBe(hash);
          }
        }
      } else if (identityFile && !canonicalIdentity) {
        // Outside a launcher trial, a later identity refusal retains completed
        // schema steps. The recovery image preserves every original table row.
        expect(fs.readFileSync(configPath, "utf8")).toBe(configBefore);
        const after = manifest(stateDir);
        for (const [file, hash] of Object.entries(before)) {
          if (!file.startsWith(path.join("state", "openclaw.sqlite"))) {
            expect(after[file], file).toBe(hash);
          }
        }
        const backups = fs
          .readdirSync(path.dirname(databasePath))
          .filter(
            (name) =>
              name.startsWith("openclaw.sqlite.pre-startup-migration-") &&
              name.endsWith(".bak") &&
              !name.endsWith(".scoped.bak"),
          );
        expect(backups).toHaveLength(1);
        expect(schemaMetadata(path.join(path.dirname(databasePath), backups[0]!))).toEqual(
          schemaBefore,
        );
        const live = schemaMetadata(databasePath);
        expect(live.userVersion).toBe(OPENCLAW_STATE_SCHEMA_VERSION);
        expect(live.schemaMeta).toContainEqual(
          expect.objectContaining({
            meta_key: "primary",
            schema_version: OPENCLAW_STATE_SCHEMA_VERSION,
          }),
        );
      } else if (!canonicalIdentity) {
        const after = manifest(stateDir);
        const wal = path.relative(stateDir, `${databasePath}-wal`);
        if (!(wal in before) && wal in after) {
          expect(fs.statSync(`${databasePath}-wal`).size).toBe(0);
          delete after[wal];
        }
        if (unavailablePlugin && repairable && process.platform !== "win32") {
          // Read-only repair projection reports unavailable compatibility inputs without writes.
          const added = Object.keys(after).filter((file) => !(file in before));
          expect(added).toHaveLength(1);
          const logFile = added[0]!;
          expect(path.dirname(logFile)).toBe("logs");
          expect(path.basename(logFile)).toMatch(/^openclaw-\d{4}-\d{2}-\d{2}\.log$/u);
          const warning =
            `Configured plugin load path is unavailable: ${path.join(root, "missing-plugin")}. ` +
            "Uninspected plugin configuration is preserved. Restore access to the path, " +
            "then run `openclaw doctor --fix`.";
          expect(output).toContain(warning);
          const records = fs
            .readFileSync(path.join(stateDir, logFile), "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
          const pluginWarnings = records.filter(
            (record) => record["0"] === '{"subsystem":"plugins/doctor-contracts"}',
          );
          expect(pluginWarnings.length).toBeGreaterThan(0);
          for (const record of pluginWarnings) {
            expect(record).toEqual(
              expect.objectContaining({
                "0": '{"subsystem":"plugins/doctor-contracts"}',
                message: warning,
                _meta: expect.objectContaining({ logLevelName: "WARN" }),
              }),
            );
          }
          delete after[logFile];
        }
        if ((workspace || selectedSession || identityFile) && process.platform !== "win32") {
          // Default diagnostics are state-local; only the verified new refusal log is exempt.
          const added = Object.keys(after).filter((file) => !(file in before));
          expect(added).toHaveLength(1);
          const logFile = added[0]!;
          expect(path.dirname(logFile)).toBe("logs");
          expect(path.basename(logFile)).toMatch(/^openclaw-\d{4}-\d{2}-\d{2}\.log$/u);
          const records = fs
            .readFileSync(path.join(stateDir, logFile), "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line));
          const migration = workspace
            ? "workspace setup state migration"
            : selectedSession
              ? "session store migration"
              : "state migration";
          const refusal =
            `gateway requires ${migration}. Stop the service with openclaw gateway stop ` +
            "(or its service owner), then run openclaw doctor --fix, then start it again with openclaw gateway start.";
          const unavailableLaunchd =
            "failed to park the managed LaunchAgent: Native Gateway service membership could not be verified. " +
            "From an interactive external shell not started by the service, run openclaw gateway stop && openclaw update --yes && openclaw gateway start. " +
            "If the update fails, follow its recovery guidance before starting the Gateway. No service teardown was attempted. " +
            "With native helper support (systemd-run on Linux), use openclaw gateway call update.run --params '{}' for a managed handoff.";
          const messages = records.some((record) => record.message === unavailableLaunchd)
            ? [unavailableLaunchd, refusal]
            : [refusal];
          expect(records.filter((record) => record["0"] === '{"subsystem":"gateway"}')).toEqual(
            messages.map((message) =>
              expect.objectContaining({
                "0": '{"subsystem":"gateway"}',
                message,
                _meta: expect.objectContaining({ logLevelName: "ERROR" }),
              }),
            ),
          );
          delete after[logFile];
        }
        expect(after).toEqual(before);
        expect(schemaMetadata(databasePath)).toEqual(schemaBefore);
      }
    } finally {
      if (prepared.isOpen) {
        prepared.close();
      }
    }
  },
  75_000,
);
async function seedMalformedDatabase(
  stateDir: string,
  mutation: string,
  shared = false,
): Promise<string> {
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  // Exercise the migration refusal with known shared history, rather than a lost journal.
  const statePath = openOpenClawStateDatabase({ env }).path;
  closeOpenClawStateDatabaseForTest();
  await closeOpenClawStateDatabaseAsync();
  const databasePath = shared
    ? statePath
    : path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
  fs.mkdirSync(path.dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  try {
    if (!shared) {
      ensureOpenClawAgentDatabaseSchema(database, {
        agentId: "main",
        env,
        path: databasePath,
        register: false,
      });
    }
    database.exec(mutation);
  } finally {
    database.close();
  }
  // The offline mutation must not inherit the creator's clean-close admission.
  revokeSqliteDatabaseAdmissionsForPath(databasePath);
  return databasePath;
}

it.each<[string, string, boolean, string?]>([
  ["no agent owner", "UPDATE schema_meta SET agent_id = NULL WHERE meta_key = 'primary'", false],
  [
    "column definitions differ for worktrees",
    "ALTER TABLE worktrees DROP COLUMN run_end_cleanup_json; ALTER TABLE worktrees ADD COLUMN run_end_cleanup_json INTEGER;",
    true,
  ],
  ["Deferred legacy agent/session migration: select an agent owner", "", false],
  [
    "ownership metadata is invalid",
    "INSERT OR REPLACE INTO config_machine_state(state_key, value_json, updated_at_ms) VALUES ('gateway.supervision', '\"invalid\"', 1)",
    true,
    "openclaw database ownership claim",
  ],
])(
  "preserves unused legacy state but refuses an unsafe required store: %s",
  async (reason, mutation, shared, recovery = "openclaw doctor --fix") => {
    const database = mutation !== "";
    const root = fs.realpathSync(tempDirs.createTempDir("openclaw-legacy-owner-refusal-"));
    const stateDir = path.join(root, "state");
    const configPath = path.join(root, "openclaw.json");
    const config = {
      meta: { migrations: { webhookListeners: true } },
      gateway: { mode: "local", auth: { mode: "none" } },
      agents: {
        ownership: "explicit",
        ...(database ? { defaults: { systemAgent: { agentId: "main" } } } : {}),
        entries: { main: {}, blocker: {}, digest: {} },
      },
    } satisfies OpenClawConfig;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...fixtureEnv(root, stateDir, configPath),
      OPENCLAW_TEST_FAST: "1",
    };
    delete env.NODE_ENV;
    delete env.OPENCLAW_HOME;
    delete env.VITEST;

    fs.mkdirSync(path.join(stateDir, "agent"), { recursive: true });
    writeJson(configPath, config);
    const legacyPath = database
      ? await seedMalformedDatabase(stateDir, mutation, shared)
      : path.join(stateDir, "agent", "settings.json");
    const approvalsPath = path.join(stateDir, "exec-approvals.json");
    const approvalsJson = JSON.stringify({ version: 1, defaults: {}, agents: {} });
    if (!database) {
      fs.writeFileSync(legacyPath, '{"legacy":true}\n');
      fs.writeFileSync(approvalsPath, approvalsJson);
    }
    const before = fs.readFileSync(legacyPath);
    const configBefore = fs.readFileSync(configPath);
    const preflightUrl = resolveRuntimeWorkerUrl(doctorConfigRuntimeEntrypoints.startup).href;
    const script = `
        const { runStartupConfigPreflight } = await import(${JSON.stringify(preflightUrl)});
        try {
          await runStartupConfigPreflight({
            gateway: true,
          });
          console.log("__READY__");
        } catch (error) {
          console.error("__REFUSED__", error instanceof Error ? error.stack : String(error));
          process.exitCode = typeof error.code === "number" ? error.code : 1;
        }
      `;
    const result = await runFixture(createSourceRuntime(root), env, script);
    const output = `${result.stderr}\n${result.stdout}`;

    expect(result, output).toMatchObject({ code: database ? 78 : 0, signal: null });
    if (database) {
      expect(result.stdout, output).not.toContain("__READY__");
      expect(result.stderr, output).toContain("__REFUSED__");
      expect(output).toContain(recovery);
      expect(output).toContain(reason);
      expect(fs.readFileSync(configPath)).toEqual(configBefore);
    } else {
      expect(result.stdout, output).toContain("__READY__");
      expect(output).not.toContain("__REFUSED__");
      expect(JSON.parse(fs.readFileSync(configPath, "utf8"))).toMatchObject(config);
      expect(fs.existsSync(approvalsPath)).toBe(false);
      expect(fs.existsSync(`${approvalsPath}.doctor-importing`)).toBe(false);
      const archives = fs
        .readdirSync(stateDir)
        .filter((name) => name.startsWith("exec-approvals.json.migrated."));
      expect(archives).toHaveLength(1);
      const archivePath = path.join(stateDir, archives[0]!);
      expect(fs.readFileSync(archivePath, "utf8")).toBe(approvalsJson);
      if (process.platform !== "win32") {
        expect(fs.statSync(archivePath).mode & 0o777).toBe(0o600);
      }
      // The startup child has exited; inspect its committed state without creating an owner.
      using migrated = new DatabaseSync(path.join(stateDir, "state", "openclaw.sqlite"), {
        readOnly: true,
      });
      const query =
        getNodeSqliteKysely<Pick<StateDatabase, "migration_sources" | "exec_approvals_config">>(
          migrated,
        );
      const receipts = executeSqliteQuerySync(
        migrated,
        query
          .selectFrom("migration_sources")
          .selectAll()
          .where("migration_kind", "=", "legacy-exec-approvals-json"),
      ).rows;
      expect(receipts).toHaveLength(1);
      const sourceHash = createHash("sha256").update(approvalsJson).digest("hex");
      expect(receipts[0]).toMatchObject({
        source_path: approvalsPath,
        source_sha256: sourceHash,
        source_size_bytes: Buffer.byteLength(approvalsJson),
        removed_source: 1,
        status: "completed",
      });
      expect(JSON.parse(receipts[0]?.report_json ?? "null")).toMatchObject({
        decision: "empty-legacy-retired",
        archivePath,
        sourceSha256: sourceHash,
        importedRecordCount: 0,
        removesSource: true,
      });
      expect(
        executeSqliteQuerySync(
          migrated,
          query.selectFrom("exec_approvals_config").select("config_key"),
        ).rows,
      ).toEqual([]);
    }
    expect(fs.readFileSync(legacyPath)).toEqual(before);
    expect(hasActiveStartupMigrationLeaseForTest({ env })).toBe(false);
  },
  75_000,
);
