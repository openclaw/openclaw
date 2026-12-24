import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { seedClaim } from "../config/sessions/legacy-main-session-migration.test-support.js";
import type { OpenClawConfig } from "../config/types.js";
import { createSqliteFamilyEngines } from "../infra/database-engine/selection-fixture.test-support.js";
import { runPluginDoctorStateMigrationPlans } from "../infra/state-migrations.plugin-doctor.js";
import type {
  PluginDoctorStateMigration,
  PluginDoctorStateMigrationEntry,
} from "../plugins/doctor-contract-module.js";
import type * as DoctorContractRegistry from "../plugins/doctor-contract-registry.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { closeOpenClawAgentDatabasesAsync } from "../state/openclaw-agent-db.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import {
  assertDatabasePortPluginMigrationsComplete,
  inspectDatabasePortSources,
} from "./doctor-database-port-migrations.js";
import { doctorDatabasePort } from "./doctor-database-port.js";
import { repairReservedIncognitoSessionKeys } from "./doctor-session-incognito-key-repair.js";

const controls = vi.hoisted(() => ({ entries: [] as PluginDoctorStateMigrationEntry[] }));

vi.mock("../plugins/doctor-contract-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DoctorContractRegistry>();
  return {
    ...actual,
    readPluginDoctorContracts: async (
      params: Parameters<typeof actual.readPluginDoctorContracts>[0],
    ) =>
      params.surface === "stateMigrations"
        ? controls.entries
        : actual.readPluginDoctorContracts(params),
  };
});

afterEach(() => {
  controls.entries = [];
});

function portGate(state: OpenClawTestState, config: OpenClawConfig) {
  return (
    options: Partial<Parameters<typeof assertDatabasePortPluginMigrationsComplete>[0]> = {},
  ) =>
    assertDatabasePortPluginMigrationsComplete({
      config,
      env: state.env,
      stateDir: state.stateDir,
      to: "postgres",
      ...options,
    });
}

const sqlitePortConfig = (): OpenClawConfig => ({
  database: { engine: "sqlite", postgres: { connection: "postgres://unused.invalid/test" } },
  plugins: { enabled: false },
});

function migrationEntry(
  pluginId: string,
  migration: PluginDoctorStateMigration,
): PluginDoctorStateMigrationEntry {
  return { pluginId, channelIds: pluginId === "matrix" ? ["matrix"] : [], migration };
}

describe("database port legacy import preflight", () => {
  it.each([
    { pluginId: "codex", id: "codex-native-task-assignments" },
    { pluginId: "matrix", id: "matrix-inbound-dedupe-to-claimable-dedupe" },
  ])(
    "preserves pending $pluginId SQLite input until its real Doctor migration completes",
    async ({ pluginId, id }) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const { stateMigrations } = (await import(
          /* @vite-ignore */ new URL(
            `../../extensions/${pluginId}/doctor-contract-api.ts`,
            import.meta.url,
          ).href
        )) as { stateMigrations: PluginDoctorStateMigration[] };
        const migration = stateMigrations.find((entry) => entry.id === id);
        assert(migration, `Missing ${id}`);
        controls.entries = [migrationEntry(pluginId, migration)];
        const config = sqlitePortConfig();
        await state.writeConfig(config);
        let source: string;
        if (pluginId === "codex") {
          const { db } = openOpenClawStateDatabase({ env: state.env });
          db.prepare(`INSERT INTO task_runs (
          task_id, runtime, task_kind, source_id, requester_session_key, owner_key,
          scope_kind, agent_id, requester_agent_id, run_id, task, status,
          delivery_status, notify_policy, created_at, ended_at, terminal_summary, detail_json
        ) VALUES ('retained-task', 'subagent', 'codex-native', 'source', 'agent:main:parent',
          'agent:main:parent', 'session', 'main', 'main', 'codex-thread:child:turn:turn',
          'Synthetic retained task', 'succeeded', 'pending', 'silent', 100, 200,
          'Retained result', ?)`).run(
            JSON.stringify({
              nativeHistory: {
                parentThreadId: "parent",
                sessionId: "retired-session",
                lifecycleRevision: "retired-revision",
                connectionFingerprint: "a".repeat(64),
              },
            }),
          );
          await closeOpenClawStateDatabaseAsync();
          source = state.statePath("state", "openclaw.sqlite");
        } else {
          source = state.statePath(
            "matrix/accounts/default/matrix.example.org__bot/0123456789abcdef/state/openclaw.sqlite",
          );
          await fs.mkdir(path.dirname(source), { recursive: true });
          const roomId = "!room:example.org",
            eventId = "$retained-event",
            ts = Date.now();
          const key = `default:${createHash("sha256").update(`default\0${roomId}\0${eventId}`).digest("hex")}`;
          using db = new DatabaseSync(source);
          db.exec(`CREATE TABLE plugin_state_entries (
          plugin_id TEXT NOT NULL, namespace TEXT NOT NULL, entry_key TEXT NOT NULL,
          value_json TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER,
          PRIMARY KEY (plugin_id, namespace, entry_key)
        ) STRICT; PRAGMA user_version = 1;`);
          db.prepare(
            "INSERT INTO plugin_state_entries VALUES ('matrix', 'inbound-dedupe', ?, ?, ?, NULL)",
          ).run(key, JSON.stringify({ roomId, eventId, ts }), ts);
        }
        const before = await fs.readFile(source);
        const gate = portGate(state, config);
        await expect(gate()).rejects.toThrow(`${pluginId}/${id}`);
        expect(await fs.readFile(source)).toEqual(before);
        const migrate = (engine: "sqlite" | "postgres") =>
          runPluginDoctorStateMigrationPlans({
            detected: {
              stateDir: state.stateDir,
              oauthDir: state.statePath("oauth"),
              doctorOnlyStateMigrations: true,
            },
            config: { ...config, database: { ...config.database, engine } },
            env: state.env,
          });
        expect(await migrate("postgres")).toMatchObject({
          changes: [],
          warnings: [],
          notices: [
            `${migration.label}: legacy SQLite migration not applicable on PostgreSQL; legacy data is migrated before port.`,
          ],
        });
        expect(await fs.readFile(source)).toEqual(before);
        const repaired = await migrate("sqlite");
        expect(repaired.warnings).toEqual([]);
        expect(repaired.changes.length).toBeGreaterThan(0);
        await expect(gate()).resolves.toBeUndefined();
        await closeOpenClawStateDatabaseAsync();
      });
    },
  );

  it("refuses before port preparation and permits retry after the source migration completes", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const config = sqlitePortConfig();
      await state.writeConfig(config);
      const source = state.path("legacy.sqlite");
      {
        using db = new DatabaseSync(source);
        db.exec("CREATE TABLE legacy (value TEXT); INSERT INTO legacy VALUES ('pending')");
      }
      const migrateLegacyState = vi.fn(() => ({ changes: [], warnings: [] }));
      controls.entries = [
        migrationEntry("legacy-owner", {
          id: "legacy-import",
          label: "Legacy data",
          sqliteOnly: { family: "workboard" },
          doctorOnly: true,
          phase: "after-session-repair",
          detectLegacyState: () => {
            using db = new DatabaseSync(source, { readOnly: true });
            return db.prepare("SELECT 1 FROM legacy").get()
              ? { preview: ["Legacy data needs import"] }
              : null;
          },
          migrateLegacyState,
        }),
      ];
      const before = await fs.readFile(source);
      const configBefore = await fs.readFile(state.configPath);
      for (const family of [undefined, "workboard"] as const) {
        await expect(doctorDatabasePort({ family, to: "postgres" })).rejects.toThrow(
          "legacy-owner/legacy-import (Legacy data). Run openclaw doctor --fix first, then retry port.",
        );
      }
      await expect(
        doctorDatabasePort({ family: "state", to: "postgres", dryRun: true }),
      ).resolves.toMatchObject({ phase: "preflight" });
      expect(await fs.readFile(source)).toEqual(before);
      expect(await fs.readFile(state.configPath)).toEqual(configBefore);
      await expect(
        fs.stat(state.statePath("recovery", "database-port", "manifest.json")),
      ).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(migrateLegacyState).not.toHaveBeenCalled();
      {
        using db = new DatabaseSync(source);
        db.exec("DELETE FROM legacy");
      }
      await expect(portGate(state, config)()).resolves.toBeUndefined();
    });
  });

  it.each(["agent", "state"] as const)(
    "names a former agent directory database whose reserved keys block a %s port",
    async (family) => {
      await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
        const config: OpenClawConfig = {
          ...sqlitePortConfig(),
          agents: { entries: { main: {} } },
        };
        await state.writeConfig(config);
        const former = {
          databaseAgentId: "main",
          databasePath: path.join(state.agentDir("former"), "openclaw-agent.sqlite"),
          key: "agent:main:dashboard:incognito-closed",
        };
        const current = {
          ...former,
          databasePath: path.join(state.agentDir("main"), "openclaw-agent.sqlite"),
        };
        const close = async () => {
          await closeOpenClawAgentDatabasesAsync();
          await closeOpenClawStateDatabaseAsync();
        };
        const port = async (source = config) => {
          await close();
          return inspectDatabasePortSources(
            {
              family,
              stateDir: state.stateDir,
              configPath: state.configPath,
              env: state.env,
              engineSelection: { effectiveEngines: createSqliteFamilyEngines() },
              assertCurrent: () => undefined,
              phase: "preflight",
              target: state.stateDir,
              directory: "",
              prepared: [],
            },
            source,
            "sqlite",
            "postgres",
          ).then(
            () => "ready",
            (error: unknown) => {
              if ((error as { code?: string }).code !== "RESERVED_INCOGNITO_SESSION_KEYS") {
                throw error;
              }
              return String(error);
            },
          );
        };
        const doctor = () =>
          repairReservedIncognitoSessionKeys({ apply: true, cfg: config, env: state.env });
        seedClaim(former);
        expect(await port()).toContain(
          family === "agent" ? await fs.realpath(former.databasePath) : "ready",
        );

        openOpenClawStateDatabase({ env: state.env })
          .db.prepare(
            "INSERT INTO subagent_runs (run_id, child_session_key, requester_session_key, requester_store_path, created_at) VALUES (?, ?, ?, ?, 1)",
          )
          .run("former", "agent:main:run", former.key, await fs.realpath(former.databasePath));
        expect(await port()).toContain(await fs.realpath(former.databasePath));
        await doctor();
        expect(await port()).toContain(await fs.realpath(former.databasePath));
        await fs.rename(state.agentDir("former"), state.path("former-backup"));
        await doctor();
        expect(await port()).toBe("ready");
        await fs.rename(state.path("former-backup"), state.agentDir("former"));
        expect(await port()).toContain(await fs.realpath(former.databasePath));

        writeConfigMachineState("tui.lastSession.main", former.key, { env: state.env });
        await doctor();
        seedClaim({
          ...current,
          key: "agent:main:child",
          entry: { sessionId: "child", updatedAt: 1, parentSessionKey: former.key },
        });
        await doctor();
        const refusal = await port();
        expect(refusal).toContain(await fs.realpath(former.databasePath));
        expect(refusal).toContain("move it out of the state directory, run openclaw doctor --fix");

        await close();
        await fs.rename(state.agentDir("former"), state.path("former-backup"));
        expect(await port()).toContain("found unrepaired");
        await doctor();
        expect(await port()).toBe("ready");

        seedClaim(current);
        writeConfigMachineState("tui.lastSession.main", former.key, { env: state.env });
        await close();
        await fs.rename(state.path("former-backup"), state.agentDir("former"));
        expect(await port()).toContain(await fs.realpath(former.databasePath));

        const configured = await port({ ...config, session: { store: former.databasePath } });
        expect(configured).toContain("found unrepaired");
        expect(configured).not.toContain("move it out of the state directory");
      });
    },
  );

  it("detects only families whose effective engine moves from SQLite to PostgreSQL", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const detected: string[] = [];
      controls.entries = (["state", "agent", "workboard", "logbook", "team-reports"] as const).map(
        (family) =>
          migrationEntry(family, {
            id: `${family}-import`,
            label: family,
            sqliteOnly: { family },
            detectLegacyState: () => {
              detected.push(family);
              return null;
            },
            migrateLegacyState: () => {
              throw new Error("port must never run Doctor migrations");
            },
          }),
      );
      const gate = portGate(state, { database: { engine: "sqlite" } });
      await gate({
        config: {
          database: {
            engine: "sqlite",
            families: { state: { engine: "postgres" }, agent: { engine: "sqlite" } },
          },
        },
      });
      expect(detected).toEqual(["workboard", "logbook", "team-reports"]);
      detected.length = 0;
      await gate({ family: "workboard" });
      expect(detected).toEqual(["workboard"]);
      detected.length = 0;
      await gate({ config: { database: { engine: "postgres" } }, to: "sqlite" });
      expect(detected).toEqual([]);
    });
  });

  it("fails closed without exposing detector errors", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      controls.entries = [
        migrationEntry("source-owner", {
          id: "unreadable-import",
          label: "Unreadable legacy data",
          sqliteOnly: { family: "state" },
          detectLegacyState: () => {
            throw new Error("private legacy payload");
          },
          migrateLegacyState: () => ({ changes: [], warnings: [] }),
        }),
      ];
      await expect(portGate(state, {})()).rejects.toThrow(
        "Database port could not inspect SQLite migration source-owner/unreadable-import (Unreadable legacy data). Run openclaw doctor --fix first, then retry port.",
      );
    });
  });
});
