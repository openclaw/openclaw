import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import {
  readMacNodeWorkerProofRows,
  seedMacNodeWorkerProofState,
} from "../../scripts/lib/mac-node-worker-proof-state.mjs";
import { runNodeScript } from "../../test/helpers/run-node-script.js";
import {
  getGatewayStartGuardErrors,
  prepareGatewayRunBootstrap,
  recheckGatewayRunBootstrap,
} from "../cli/gateway-cli/pre-bootstrap.js";
import { createConfigIO } from "../config/io.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import { runClientCredentialOperation } from "../infra/client-credential-store.js";
import {
  generateStoredDeviceIdentity,
  storedDeviceIdentityToRow,
} from "../infra/device-identity-material.js";
import { StateDatabaseOfflineMaintenanceError } from "../infra/gateway-state-owner-record.js";
import { resolveRuntimeWorkerUrl } from "../infra/runtime-worker-url.js";
import { hasActiveStartupMigrationLeaseForTest } from "../infra/startup-migration-checkpoint.test-support.js";
import { ExitError } from "../runtime.js";
import { readConfigMachineStateAsync } from "../state/config-machine-state-async.js";
import { readConfigMachineState } from "../state/config-machine-state.js";
import { stateNativeProcessEntrypoints } from "../state/native-process-runtime.test-support.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import * as stateReadPool from "../state/openclaw-state-read-pool.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readAdmittedConfigSnapshot } from "./config-preflight-snapshot.js";
import { runStartupConfigPreflight } from "./startup-config-preflight.js";

it.runIf(process.platform !== "win32")(
  "repairs remount modes before Gateway preflight admits client credentials",
  async () => {
    await withOpenClawTestState({ label: "gateway-remounted-credentials" }, async (state) => {
      await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
      const identity = storedDeviceIdentityToRow("node", generateStoredDeviceIdentity(123), 456);
      const read = () =>
        runClientCredentialOperation(state.env, {
          kind: "identity.read",
          identity_key: identity.identity_key,
        });
      runClientCredentialOperation(state.env, { kind: "identity.create", identity });
      const credentials = resolveClientCredentialStorePath(state.env);
      for (const [target, broadened] of [
        [state.stateDir, 0o2770],
        [path.dirname(credentials), 0o2770],
        [credentials, 0o660],
      ] as const) {
        fs.chmodSync(target, broadened);
      }
      expect(() => read()).toThrow("directory is unsafe");

      const ready = await runStartupConfigPreflight({ gateway: true, observe: false });

      expect(ready.snapshot.valid).toBe(true);
      expect(read()).toEqual({ kind: "identity", identity });
      expect(fs.lstatSync(path.dirname(credentials)).mode & 0o7777).toBe(0o700);
      expect(fs.lstatSync(credentials).mode & 0o7777).toBe(0o600);
    });
  },
);

it.each([false, true])(
  "migrates native credentials before webhook readiness (routed root: %s)",
  async (routed) => {
    await withOpenClawTestState({ label: "gateway-native-bootstrap" }, async (state) => {
      const config = { gateway: { mode: "local" }, plugins: { enabled: false } };
      const selectedRoot = routed ? state.path("selected") : state.stateDir;
      const selectedConfig = path.join(selectedRoot, "openclaw.json");
      const selectedEnv = { ...state.env, OPENCLAW_STATE_DIR: selectedRoot };
      await state.writeConfig(config);
      let ambientDatabase: Buffer | undefined;
      if (routed) {
        seedMacNodeWorkerProofState(state.statePath("state", "openclaw.sqlite"));
        ambientDatabase = fs.readFileSync(state.statePath("state", "openclaw.sqlite"));
        fs.mkdirSync(selectedRoot);
        fs.writeFileSync(selectedConfig, JSON.stringify(config));
        await state.writeConfig({ env: { vars: { OPENCLAW_STATE_DIR: selectedRoot } } });
        delete process.env.OPENCLAW_STATE_DIR;
        delete process.env.OPENCLAW_CONFIG_PATH;
      }
      const configBefore = fs.readFileSync(selectedConfig, "utf8");
      const databasePath = path.join(selectedRoot, "state", "openclaw.sqlite");
      const nativeRows = seedMacNodeWorkerProofState(databasePath);

      const ready = await runStartupConfigPreflight({ gateway: true, observe: false });

      expect(ready.snapshot.valid).toBe(true);
      expect(ready.snapshot.path).toBe(selectedConfig);
      expect(fs.readFileSync(selectedConfig, "utf8")).toBe(configBefore);
      expect(readConfigMachineState(`webhookListeners:${selectedConfig}`)).toBe(true);
      if (routed) {
        expect(fs.readFileSync(state.statePath("state", "openclaw.sqlite"))).toEqual(
          ambientDatabase,
        );
        expect(fs.existsSync(resolveClientCredentialStorePath(state.env))).toBe(false);
      }
      await closeOpenClawStateDatabaseAsync();
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_STATE_SCHEMA_VERSION,
        );
        expect(database.prepare("SELECT boot_id FROM gateway_boot_lifecycle").all()).toEqual([]);
        expect(
          readMacNodeWorkerProofRows(database, resolveClientCredentialStorePath(selectedEnv)),
        ).toEqual(nativeRows);
        expect(
          database
            .prepare(
              "SELECT name FROM sqlite_schema WHERE name IN ('device_identities', 'device_auth_tokens', 'gateway_origin_device_tokens')",
            )
            .all(),
        ).toEqual([]);
      } finally {
        database.close();
      }
    });
  },
);

it("admits the recoverable config before migrating native credentials", async () => {
  await withOpenClawTestState(
    {
      label: "gateway-native-config-recovery",
      env: { CREDENTIAL_RECOVERY_SOURCE_PROBE: undefined },
    },
    async (state) => {
      const backup = {
        gateway: { mode: "local" },
        plugins: { enabled: false },
        meta: { migrations: { webhookListeners: true } },
      };
      const original = JSON.stringify({
        update: { channel: "stable" },
        env: { vars: { CREDENTIAL_RECOVERY_SOURCE_PROBE: "clobbered-source" } },
      });
      fs.writeFileSync(state.configPath, original);
      fs.writeFileSync(`${state.configPath}.bak`, JSON.stringify(backup));
      const databasePath = state.statePath("state", "openclaw.sqlite");
      const nativeRows = seedMacNodeWorkerProofState(databasePath);
      const runtime = {
        log() {},
        error() {},
        exit(code: number): never {
          throw new ExitError(code);
        },
      };
      expect(await prepareGatewayRunBootstrap({ opts: {}, runtime })).toBe(true);

      const ready = await runStartupConfigPreflight({
        gateway: true,
        observe: false,
        validateStartupConfig: (snapshot) => {
          // Recovery discards the clobbered source's environment before credential writes.
          expect(process.env.CREDENTIAL_RECOVERY_SOURCE_PROBE).toBeUndefined();
          const errors = getGatewayStartGuardErrors({
            configExists: snapshot.exists,
            mode: snapshot.config.gateway?.mode,
          });
          if (errors.length) {
            throw new ExitError(78);
          }
        },
        beforeStatePreparation: (snapshot) =>
          recheckGatewayRunBootstrap({ opts: {}, runtime, snapshot }),
      });

      expect(ready.snapshot.valid).toBe(true);
      expect(JSON.parse(fs.readFileSync(state.configPath, "utf8"))).toEqual(backup);
      expect(fs.readFileSync(`${state.configPath}.bak`, "utf8")).toBe(JSON.stringify(backup));
      const clobbered = fs
        .readdirSync(state.stateDir)
        .filter((name) => name.includes(".clobbered."));
      expect(clobbered).toHaveLength(1);
      expect(fs.readFileSync(state.statePath(clobbered[0]!), "utf8")).toBe(original);
      expect(hasActiveStartupMigrationLeaseForTest()).toBe(false);
      await closeOpenClawStateDatabaseAsync();
      const database = new DatabaseSync(databasePath, { readOnly: true });
      try {
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_STATE_SCHEMA_VERSION,
        );
        expect(
          readMacNodeWorkerProofRows(database, resolveClientCredentialStorePath(state.env)),
        ).toEqual(nativeRows);
      } finally {
        database.close();
      }
    },
  );
});

/** Hold state custody from another process, as a concurrent CLI or Doctor would. */
async function holdForeignStateOwner(
  databasePath: string,
  holder: "schema-lease" | "offline-maintenance",
  signal: AbortSignal,
) {
  const ownerUrl = resolveRuntimeWorkerUrl(stateNativeProcessEntrypoints.gatewayStateOwner);
  // A schema lease is the transient custody any state CLI takes (e.g. `gateway status`
  // loading the device identity). The process root is the record Doctor's
  // maintenance lock persists through acquireGatewayLock.
  const acquire =
    holder === "schema-lease"
      ? `acquireStateDatabaseSchemaLease(${JSON.stringify(databasePath)})`
      : `acquireGatewayStateOwner({ databasePath: ${JSON.stringify(databasePath)} })`;
  let readOutput = () => ({ stdout: "", stderr: "" });
  const exited = runNodeScript(
    (workerArgv) => [
      ...workerArgv(ownerUrl).slice(0, -1),
      "--input-type=module",
      "--eval",
      `const owner = await import(${JSON.stringify(ownerUrl.href)});
      const held = owner.${acquire};
      process.stdout.write("held\\n");
      ${holder === "schema-lease" ? "setTimeout(() => held.release(), 750);" : "setInterval(() => {}, 1_000);"}`,
    ],
    process.env,
    30_000,
    {
      signal,
      onReady(_child, read) {
        readOutput = read;
      },
    },
  ).catch(() => undefined);
  const deadline = performance.now() + 20_000;
  while (!readOutput().stdout.includes("held")) {
    if (performance.now() > deadline) {
      throw new Error(`Foreign state owner never held custody: ${readOutput().stderr}`);
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 10);
    });
  }
  return { exited };
}

it.each(["schema-lease", "offline-maintenance"] as const)(
  "handles a foreign %s held after Gateway read admission",
  async (holder) => {
    await withOpenClawTestState({ label: `gateway-foreign-${holder}` }, async (state) => {
      await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
      const databasePath = openOpenClawStateDatabase({ env: state.env }).path;
      await closeOpenClawStateDatabaseAsync();
      const stop = new AbortController();
      let foreignOwner: Promise<unknown> | undefined;
      let preparations = 0;
      const ready = runStartupConfigPreflight({
        gateway: true,
        observe: false,
        // The second preparation runs after read admission, right before native bootstrap.
        beforeStatePreparation: async () => {
          if (++preparations === 2) {
            foreignOwner = (await holdForeignStateOwner(databasePath, holder, stop.signal)).exited;
          }
          return true;
        },
      });
      try {
        if (holder === "schema-lease") {
          await expect(ready).resolves.toMatchObject({ snapshot: { valid: true } });
        } else {
          await expect(ready).rejects.toBeInstanceOf(StateDatabaseOfflineMaintenanceError);
        }
        expect(foreignOwner).toBeDefined();
      } finally {
        stop.abort();
        await foreignOwner;
        await closeOpenClawStateDatabaseAsync();
      }
    });
  },
);

it.each(["fresh", "existing"] as const)(
  "waits for a foreign schema lease before reading webhook completion on a %s profile",
  async (profile) => {
    await withOpenClawTestState({ label: "gateway-webhook-completion-lease" }, async (state) => {
      await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
      const databasePath = state.statePath("state", "openclaw.sqlite");
      if (profile === "existing") {
        openOpenClawStateDatabase({ env: state.env });
        await closeOpenClawStateDatabaseAsync();
      }
      const stop = new AbortController();
      let foreignOwner: Promise<unknown> | undefined;
      const pins = await import("./doctor/shared/legacy-webhook-pins.js");
      const read = pins.readWebhookCompletion;
      const spy = vi
        .spyOn(pins, "readWebhookCompletion")
        .mockImplementationOnce(async (...args) => {
          const owner = await holdForeignStateOwner(databasePath, "schema-lease", stop.signal);
          foreignOwner = owner.exited;
          return read(...args);
        });
      try {
        const ready = await runStartupConfigPreflight({ gateway: true, observe: false });
        expect(ready.snapshot.valid).toBe(true);
        expect(foreignOwner).toBeDefined();
      } finally {
        spy.mockRestore();
        stop.abort();
        await foreignOwner;
        await closeOpenClawStateDatabaseAsync();
      }
    });
  },
);

it.each([
  ["schema-lease", "before parent admission"],
  ["offline-maintenance", "before parent admission"],
  ["schema-lease", "after parent admission"],
  ["offline-maintenance", "after parent admission"],
] as const)("handles a foreign %s acquired %s without redispatch", async (holder, boundary) => {
  await withOpenClawTestState({ label: "gateway-worker-handoff" }, async (state) => {
    await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
    const databasePath = openOpenClawStateDatabase({ env: state.env }).path;
    await closeOpenClawStateDatabaseAsync();
    const stop = new AbortController();
    const key =
      boundary === "before parent admission"
        ? "startup.test"
        : `webhookListeners:${state.configPath}`;
    let foreignOwner: Promise<unknown> | undefined;
    let dispatches = 0;
    const createPool = stateReadPool.createStateReadPool;
    const poolSpy = vi.spyOn(stateReadPool, "createStateReadPool").mockImplementation((...args) => {
      const pool = createPool(...args);
      const runTask = pool.runTask;
      pool.runTask = (input, options) =>
        runTask(async () => {
          if (
            boundary === "before parent admission" &&
            options?.diagnosticOperation === "machineState.read" &&
            !foreignOwner
          ) {
            foreignOwner = (await holdForeignStateOwner(databasePath, holder, stop.signal)).exited;
          }
          const request = typeof input === "function" ? await input() : input;
          if (request.command.type === "machineState.read" && request.command.input.key === key) {
            dispatches += 1;
            if (boundary === "after parent admission" && dispatches === 1) {
              // Host admission passed; the real worker still has to admit its native read.
              foreignOwner = (await holdForeignStateOwner(databasePath, holder, stop.signal))
                .exited;
            }
          }
          return request;
        }, options);
      return pool;
    });
    try {
      const readSnapshot = vi.fn(async () => {
        await readConfigMachineStateAsync(key, { env: state.env });
        return {
          snapshot: await createConfigIO({
            env: state.env,
            observe: false,
            pluginValidation: "core-only",
          }).readConfigFileSnapshot(),
        };
      });
      // The webhook pin read occurs later; exercise parent admission inside the parallel
      // full-config callback instead, using the same real read worker.
      const ready =
        boundary === "before parent admission"
          ? readAdmittedConfigSnapshot({ env: state.env, readSnapshot })
          : runStartupConfigPreflight({ gateway: true, observe: false });
      if (holder === "schema-lease") {
        await expect(ready).resolves.toMatchObject({ snapshot: { valid: true } });
      } else if (boundary === "before parent admission") {
        await expect(ready).rejects.toBeInstanceOf(StateDatabaseOfflineMaintenanceError);
      } else {
        // Ordinary worker errors preserve their name/message, not their prototype.
        await expect(ready).rejects.toMatchObject({
          name: "StateDatabaseAccessError",
          message: expect.stringContaining(databasePath + " is undergoing offline maintenance"),
        });
      }
      expect(foreignOwner).toBeDefined();
      if (boundary === "before parent admission") {
        expect(readSnapshot).toHaveBeenCalledTimes(1);
      }
      expect(dispatches).toBe(
        holder === "offline-maintenance" && boundary === "before parent admission" ? 0 : 1,
      );
    } finally {
      stop.abort();
      await foreignOwner;
      poolSpy.mockRestore();
      await closeOpenClawStateDatabaseAsync();
    }
  });
});

it.each(["invalid config", "rejected guard"] as const)(
  "preserves pending native credentials before startup admission for %s",
  async (refusal) => {
    await withOpenClawTestState({ label: "gateway-native-admission" }, async (state) => {
      await state.writeConfig({ gateway: { mode: "local" }, plugins: { enabled: false } });
      const databasePath = state.statePath("state", "openclaw.sqlite");
      seedMacNodeWorkerProofState(databasePath);
      const databaseBefore = fs.readFileSync(databasePath);
      if (refusal === "invalid config") {
        fs.writeFileSync(state.configPath, "{ invalid source");
        const ready = await runStartupConfigPreflight({ gateway: true, observe: false });
        expect(ready.snapshot.valid).toBe(false);
        expect(fs.readFileSync(state.configPath, "utf8")).toBe("{ invalid source");
      } else {
        await expect(
          runStartupConfigPreflight({
            gateway: true,
            observe: false,
            beforeStatePreparation: async () => false,
          }),
        ).rejects.toThrow("selected config changed during startup");
      }
      expect(fs.readFileSync(databasePath)).toEqual(databaseBefore);
      expect(fs.existsSync(resolveClientCredentialStorePath(state.env))).toBe(false);
    });
  },
);
