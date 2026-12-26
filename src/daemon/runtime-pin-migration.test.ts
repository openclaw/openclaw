import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { inspectServiceRuntimeIntent } from "../cli/daemon-cli/status.runtime-intent.js";
import * as containerEnvironment from "../infra/container-environment.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import { createConfigMachineStateStep } from "../infra/state-migrations.config-machine-state-step.js";
import * as temporaryState from "../infra/tmp-openclaw-dir.js";
import { redactSupportDiagnosticLine } from "../logging/diagnostic-support-redaction.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../state/openclaw-state-db.paths.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { resolveDaemonRuntimePinStorePath } from "./runtime-pin-paths.js";
import {
  readDaemonRuntimePin,
  readDaemonRuntimePinMigrationPending,
  withDaemonRuntimePinMigration,
} from "./runtime-pin-state.js";
import { withDaemonRuntimePinStore } from "./runtime-pin-store.js";
import { createMockGatewayService } from "./service.test-helpers.js";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
afterEach(() => vi.restoreAllMocks());

describe("runtime pin migration before service resume", () => {
  it.each([
    { engine: "sqlite", damage: "non-SQLite", container: undefined },
    { engine: "sqlite", damage: "truncated", container: "gateway-test" },
    { engine: "postgres", damage: "non-SQLite", container: "gateway-test" },
    { engine: "postgres", damage: "truncated", container: undefined },
  ] as const)(
    "refuses a $damage service database with $engine shared state and leaves it intact",
    async ({ engine, damage, container }) => {
      vi.spyOn(containerEnvironment, "isContainerEnvironment").mockReturnValue(false);
      await withOpenClawTestState({ label: "runtime-pin-corruption" }, async (state) => {
        withDaemonRuntimePinStore(state.env, true, () => undefined);
        const file = resolveDaemonRuntimePinStorePath(state.env);
        if (damage === "truncated") {
          await fs.truncate(file, 100);
        } else {
          await fs.writeFile(file, "not a service database");
        }
        const before = await fs.readFile(file);
        const step = createConfigMachineStateStep({
          config: {},
          configPath: state.configPath,
          configIncludedPaths: [],
          stateDir: state.stateDir,
          env: {
            ...state.env,
            OPENCLAW_PROFILE: "test-service",
            OPENCLAW_CONTAINER_HINT: container,
          },
        });
        const result = await withDatabaseEngineSelection(
          {
            effectiveEngines: resolveDatabaseFamilyEngines({ database: { engine } }),
            postgres:
              engine === "postgres"
                ? { connection: "postgres://unused", schemaPrefix: "pin_corruption" }
                : undefined,
          },
          () => step.run(),
        );
        expect(result.changes).toEqual([]);
        expect(result.warnings).toHaveLength(1);
        const [warning] = result.warnings;
        const compact = redactSupportDiagnosticLine(warning, {
          env: state.env,
          stateDir: state.stateDir,
        });
        expect(compact).toContain("Stop the Gateway");
        expect(compact).toContain("verified backup");
        expect(warning).toContain(file);
        expect(warning).toContain("verified backup");
        expect(warning).toContain("--session-sqlite recover");
        expect(warning).toContain("same user account");
        expect(warning).toContain("mode to 0600");
        expect(warning).toContain("Runtime pin store owner is unsafe");
        expect(warning).toContain("openclaw --profile test-service doctor --fix");
        if (container) {
          expect(warning).toContain("separate repair container");
          expect(warning).toContain("same image and mounts");
          expect(warning).toContain("same user and original environment");
          expect(warning).toContain("OPENCLAW_STATE_DIR");
          expect(warning).toContain("OPENCLAW_CONFIG_PATH");
          expect(warning).toContain("OPENCLAW_PROFILE");
          expect(warning).toContain("HOME");
          expect(warning).toContain("Service database path shown above");
          expect(warning).toContain("original container network");
          expect(warning).toContain("database is reachable");
          expect(warning).not.toContain("--container gateway-test");
        } else {
          const disable = "openclaw --profile test-service gateway stop --disable";
          expect(warning).toContain(disable);
          expect(warning).toContain("--force");
          expect(warning).toContain("only after that command succeeds");
          expect(warning.indexOf(disable)).toBeLessThan(warning.lastIndexOf("doctor --fix"));
          expect(warning).toContain("OPENCLAW_STATE_DIR");
          expect(warning).toContain("OPENCLAW_CONFIG_PATH");
        }
        expect(warning).toContain("no service is registered");
        expect(warning).toContain("-wal");
        expect(warning).toContain("launchd");
        expect(await fs.readFile(file)).toEqual(before);
      });
    },
  );

  it("shows container recovery guidance when Doctor runs inside a container without a hint", async () => {
    vi.spyOn(containerEnvironment, "isContainerEnvironment").mockReturnValue(true);
    await withOpenClawTestState({ label: "runtime-pin-direct-container" }, async (state) => {
      withDaemonRuntimePinStore(state.env, true, () => undefined);
      const file = resolveDaemonRuntimePinStorePath(state.env);
      await fs.truncate(file, 100);
      const result = await createConfigMachineStateStep({
        config: {},
        configPath: state.configPath,
        configIncludedPaths: [],
        stateDir: state.stateDir,
        env: {
          ...state.env,
          OPENCLAW_PROFILE: "test-service",
          OPENCLAW_CONTAINER_HINT: undefined,
        },
      }).run();
      expect(result.warnings).toHaveLength(1);
      const [warning] = result.warnings;
      expect(warning).toContain("separate repair container");
      expect(warning).toContain("same user and original environment");
      expect(warning).toContain("original container network");
      expect(warning).toContain(file);
    });
  });

  it.each(["pins", "shared"] as const)(
    "attributes locked migration damage to the %s store",
    async (damage) => {
      await withOpenClawTestState({ label: "runtime-pin-locked-damage" }, async (state) => {
        vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(state.stateDir);
        const { env, configPath, stateDir } = state;
        const file = resolveDaemonRuntimePinStorePath(env);
        const key = "daemon-runtime-pin:test";
        const root = withDaemonRuntimePinStore(env, true, (db) =>
          db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'daemon_runtime_pins'").get(),
        );
        if (damage === "pins") {
          runOpenClawStateWriteTransaction(
            ({ db }) => {
              db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run(key, "{}", 123);
            },
            { env },
          );
          // Invalidate only the pins B-tree page, leaving the header and receipt readable.
          const bytes = await fs.readFile(file);
          const pageSize = bytes.readUInt16BE(16);
          const page = Number(root?.rootpage);
          expect(page).toBeGreaterThan(1);
          bytes[(page - 1) * (pageSize === 1 ? 65536 : pageSize)] = 0;
          await fs.writeFile(file, bytes);
        } else {
          const shared = resolveOpenClawStateSqlitePath(env);
          await fs.mkdir(path.dirname(shared), { recursive: true });
          await fs.writeFile(shared, "not a shared database", { mode: 0o600 });
        }
        const before = await fs.readFile(file);
        const result = await createConfigMachineStateStep({
          config: {},
          configPath,
          configIncludedPaths: [],
          stateDir,
          env,
        }).run();
        expect(result.changes).toEqual([]);
        expect(result.warnings).toHaveLength(1);
        const [warning] = result.warnings;
        if (damage === "pins") {
          expect(warning).toContain("Service database damaged.");
          expect(warning).toContain("verified backup");
          expect(warning).toContain(file);
          expect(
            runOpenClawStateWriteTransaction(
              ({ db }) =>
                db
                  .prepare("SELECT state_key FROM config_machine_state WHERE state_key = ?")
                  .get(key),
              { env },
            ),
          ).toEqual({ state_key: key });
        } else {
          expect(warning).toContain("Failed migrating daemon runtime pins");
          expect(warning).not.toContain("Service database damaged.");
        }
        expect(await fs.readFile(file)).toEqual(before);
      });
    },
  );

  it.each([
    { entry: "resume", malformed: false },
    { entry: "resume", malformed: true },
    { entry: "post-update Doctor", malformed: false },
  ])(
    "preserves stored intent through $entry (malformed=$malformed)",
    async ({ entry, malformed }) => {
      await withOpenClawTestState({ label: "runtime-pin-resume" }, async (state) => {
        withDaemonRuntimePinStore(state.env, true, () => undefined);
        openOpenClawStateDatabase({ env: state.env });
        vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
        vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(state.stateDir);
        const env = { ...state.env, OPENCLAW_LAUNCHD_LABEL: "dev.openclaw.migration-fixture" };
        const command = { programArguments: ["/fixture/node", "/fixture/openclaw.mjs", "gateway"] };
        const pin = { runtime: "node", path: "/fixture/node" };
        const stateKey = `daemon-runtime-pin:${digest(["gateway", "darwin", env.OPENCLAW_LAUNCHD_LABEL, state.configPath])}`;
        const valueJson = malformed
          ? "{ malformed"
          : JSON.stringify({
              version: 1,
              pin,
              definition: digest([command.programArguments, null]),
            });
        runOpenClawStateWriteTransaction(
          ({ db }) => {
            db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run(
              stateKey,
              valueJson,
              123,
            );
          },
          { env },
        );
        const service = createMockGatewayService();
        const status = () =>
          inspectServiceRuntimeIntent({
            kind: "gateway",
            service,
            command,
            env,
            serviceEnv: env,
            inspectionKnown: true,
          });

        if (entry === "resume") {
          expect(readDaemonRuntimePinMigrationPending(env)).toBe(true);
          expect((await status()).runtimeIntent).toEqual({
            status: "migrationPending",
            nextStep: "run openclaw doctor",
          });
          expect(() => readDaemonRuntimePin({ kind: "gateway", env }, command)).toThrow(
            "migration pending",
          );
        }
        let admitted = false;
        const readMigratedPin = () => {
          admitted = true;
          expect(readDaemonRuntimePinMigrationPending(env)).toBe(false);
          const stored = withDaemonRuntimePinStore(env, false, (db) =>
            db
              .prepare(
                "SELECT value_json, updated_at_ms FROM daemon_runtime_pins WHERE state_key = ?",
              )
              .get(stateKey),
          );
          expect(stored).toEqual({ value_json: valueJson, updated_at_ms: 123 });
          if (malformed) {
            expect(() => readDaemonRuntimePin({ kind: "gateway", env }, command)).toThrow();
          } else {
            expect(readDaemonRuntimePin({ kind: "gateway", env }, command).pin).toEqual(pin);
          }
        };
        if (entry === "resume") {
          await withDaemonRuntimePinMigration(env, readMigratedPin);
        } else {
          const result = await createConfigMachineStateStep({
            config: {},
            configPath: state.configPath,
            configIncludedPaths: [],
            stateDir: state.stateDir,
            env,
          }).run();
          expect(result.warnings).toEqual([]);
          readMigratedPin();
        }
        expect(admitted).toBe(true);
        expect((await status()).runtimeIntent.status).toBe(malformed ? "unknown" : "known");
        const copied = entry === "resume";
        expect(
          runOpenClawStateWriteTransaction(
            ({ db }) =>
              db
                .prepare("SELECT state_key FROM config_machine_state WHERE state_key = ?")
                .get(stateKey),
            { env },
          ),
        ).toEqual(copied ? { state_key: stateKey } : undefined);
        expect(
          withDaemonRuntimePinStore(env, false, (db) =>
            db.prepare("SELECT source_state, phase FROM daemon_runtime_pin_migration").get(),
          ),
        ).toEqual({
          source_state: resolveOpenClawStateSqlitePath(env),
          phase: copied ? "copied" : "complete",
        });
      });
    },
  );

  it("treats another state root's complete receipt as pending", async () => {
    await withOpenClawTestState({ label: "runtime-pin-receipt-root" }, async (state) => {
      withDaemonRuntimePinStore(state.env, true, (db) => {
        db.prepare("INSERT INTO daemon_runtime_pin_migration VALUES (1, ?, 'complete', 1)").run(
          path.join(state.root, "other.sqlite"),
        );
      });
      expect(readDaemonRuntimePinMigrationPending(state.env)).toBe(true);
    });
  });

  it("does not admit the service callback when migration conflicts", async () => {
    await withOpenClawTestState({ label: "runtime-pin-conflict" }, async (state) => {
      vi.spyOn(temporaryState, "resolvePreferredOpenClawTmpDir").mockReturnValue(state.stateDir);
      runOpenClawStateWriteTransaction(
        ({ db }) => {
          db.prepare("INSERT INTO config_machine_state VALUES (?, ?, ?)").run(
            "daemon-runtime-pin:conflict",
            "source",
            1,
          );
        },
        { env: state.env },
      );
      withDaemonRuntimePinStore(state.env, true, (db) => {
        db.prepare("INSERT INTO daemon_runtime_pins VALUES (?, ?, ?)").run(
          "daemon-runtime-pin:conflict",
          "target",
          2,
        );
      });
      let admitted = false;
      await expect(
        withDaemonRuntimePinMigration(state.env, () => {
          admitted = true;
        }),
      ).rejects.toThrow("migration conflict");
      expect(admitted).toBe(false);
      expect(readDaemonRuntimePinMigrationPending(state.env)).toBe(true);
    });
  });
});
