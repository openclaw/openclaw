import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { inspectServiceRuntimeIntent } from "../cli/daemon-cli/status.runtime-intent.js";
import { formatCliFailureLines } from "../cli/failure-output.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { withDaemonRuntimePinStore } from "../daemon/runtime-pin-store.js";
import { createMockGatewayService } from "../daemon/service.test-helpers.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import {
  ClientCredentialMigrationRequiredError,
  readClientCredentialReceipt,
  writeClientCredentialReceipt,
} from "../infra/client-credential-readiness.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import { withEngineStoreAdmission } from "../infra/database-engine/admission-scope.js";
import { withDatabaseEngineSelection } from "../infra/database-engine/context.js";
import { resolveDatabaseFamilyEngines } from "../infra/database-engine/registry.js";
import {
  storeDeviceAuthToken as seedDeviceAuthToken,
  loadDeviceAuthToken as readDeviceAuthTokenForTest,
} from "../infra/device-auth-store.js";
import { generateStoredDeviceIdentity } from "../infra/device-identity-material.js";
import {
  loadDeviceIdentityIfPresent,
  loadOrCreateDeviceIdentity,
} from "../infra/device-identity.js";
import { listDirectoryTreeStrictSync } from "../infra/directory-walk.js";
import { readGatewayLockProcessNamespace } from "../infra/gateway-lock-payload.js";
import {
  acquireGatewayStateOwner,
  GatewayStateOwnerContentionError,
} from "../infra/gateway-state-owner.js";
import {
  createLegacyStateMigrationStepReceipt,
  DoctorStateMigrationRefusalError,
  readStartupMigrationWarning,
} from "../infra/state-migrations.messages.js";
import { createStateSchemaMigrationStep } from "../infra/state-migrations.state-schema.js";
import { DoctorMaintenanceRefusalError } from "../infra/update-doctor-result.js";
import { CommandProcessCleanupError } from "../process/exec-result.js";
import { withCommandProcessScope } from "../process/exec-spawn.js";
import { stateV24Schema } from "../state/openclaw-historical-imports.test-support.js";
import { OPENCLAW_STATE_SCHEMA_VERSION } from "../state/openclaw-state-db-contract.js";
import {
  closeOpenClawStateDatabaseAsync,
  openOpenClawStateDatabase,
} from "../state/openclaw-state-db.js";
import { observeMainThreadSql } from "../test-utils/main-thread-sql-spies.test-support.js";
import { reserveTestPortListener } from "../test-utils/port-claims.js";
import { useStateDatabaseTempDirs } from "../test-utils/state-database-temp-dirs.js";
import * as doctorMaintenance from "./doctor-maintenance.js";
import {
  prepareLegacyMacIdentityCredentials,
  prepareStartupClientCredentials,
} from "./startup-client-credentials.js";

describe("automatic client credential preparation", () => {
  const dirs = useStateDatabaseTempDirs();
  afterEach(() => vi.unstubAllEnvs());
  const runtime = {
    log() {},
    error() {},
    exit(code: number) {
      throw new Error(`Unexpected startup exit ${code}`);
    },
  };
  function target() {
    const root = fs.realpathSync(dirs.make("credential-startup-"));
    const env = {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      OPENCLAW_HOME: root,
      OPENCLAW_PROFILE: "default",
      OPENCLAW_STATE_DIR: root,
      OPENCLAW_CONFIG_PATH: path.join(root, "openclaw.json"),
    };
    return {
      root,
      env,
      prepare: (
        options: Omit<
          NonNullable<Parameters<typeof prepareStartupClientCredentials>[0]>,
          "env"
        > = {},
      ) => prepareStartupClientCredentials({ env, runtime, ...options }),
    };
  }
  it("preserves released macOS shared credentials without using the selected Gateway", async () => {
    const { env, root } = target();
    const shared = path.join(root, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(shared));
    fs.copyFileSync(
      new URL(
        "../../test/fixtures/state-corpus-populated/2026.8.35/state/state/openclaw.sqlite",
        import.meta.url,
      ),
      shared,
    );
    let expected;
    {
      using db = new DatabaseSync(shared);
      expect(db.prepare("PRAGMA user_version").get()?.user_version).toBe(15);
      expect(db.prepare("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
      db.exec(
        "UPDATE device_identities SET private_key_pem = replace(private_key_pem, ' PRIVATE_KEY-----', ' PRIVATE KEY-----')",
      );
      expected = db.prepare("SELECT * FROM device_identities WHERE identity_key='primary'").get();
      db.exec(
        "INSERT INTO device_auth_tokens SELECT device_id, 'node', 'synthetic-retained', '[]', 123 FROM device_identities WHERE identity_key='primary'",
      );
    }
    fs.writeFileSync(
      env.OPENCLAW_CONFIG_PATH,
      JSON.stringify({
        database: { engine: "postgres", postgres: { connection: "postgresql://localhost/test" } },
      }),
    );
    await expect(prepareLegacyMacIdentityCredentials(env, runtime)).rejects.toThrow(/non-SQLite/);
    expect(fs.existsSync(resolveClientCredentialStorePath(env))).toBe(false);
    fs.writeFileSync(env.OPENCLAW_CONFIG_PATH, "{}");
    await prepareLegacyMacIdentityCredentials(env, runtime);
    using owner = openClientCredentialCustody(env, { inspect: true })!;
    expect(readClientCredentialReceipt(owner.database)).toMatchObject({
      phase: "complete",
      receipt: { source: { kind: "canonical", engine: "sqlite" } },
    });
    expect(
      owner.database.prepare("SELECT * FROM device_identities WHERE identity_key='primary'").get(),
    ).toEqual(expected);
    expect(
      owner.database.prepare("SELECT token FROM device_auth_tokens WHERE role='node'").get()?.token,
    ).toBe("synthetic-retained");
  });

  it("does not migrate a foreign versioned database as a macOS identity root", async () => {
    const { root, env } = target();
    const shared = path.join(root, "state", "openclaw.sqlite");
    fs.mkdirSync(path.dirname(shared));
    {
      using db = new DatabaseSync(shared);
      db.exec(
        "PRAGMA journal_mode=WAL; CREATE TABLE unrelated(value TEXT); PRAGMA user_version=15",
      );
    }
    const before = fs.readFileSync(shared);
    await expect(prepareLegacyMacIdentityCredentials(env, runtime)).rejects.toThrow(
      /expected global/,
    );
    expect(fs.readFileSync(shared).equals(before)).toBe(true);
    expect(fs.existsSync(resolveClientCredentialStorePath(env))).toBe(false);
  });

  async function bootstrap(postgresConnection?: string) {
    const fixture = target();
    const identity = loadOrCreateDeviceIdentity({ env: fixture.env });
    const tokenClock = vi.spyOn(Date, "now").mockReturnValueOnce(123);
    const tokenWrite = seedDeviceAuthToken({
      env: fixture.env,
      deviceId: identity.deviceId,
      role: "node",
      token: "synthetic-startup-token",
      scopes: ["node.invoke"],
    });
    tokenClock.mockRestore();
    const token = await tokenWrite;
    const shared = path.join(fixture.root, "state", "openclaw.sqlite");
    if (postgresConnection) {
      const config = {
        database: {
          engine: "postgres" as const,
          postgres: { connection: postgresConnection, schemaPrefix: "credential_startup" },
        },
      };
      fs.writeFileSync(fixture.env.OPENCLAW_CONFIG_PATH, JSON.stringify(config));
      expect(() =>
        withDatabaseEngineSelection(
          {
            effectiveEngines: resolveDatabaseFamilyEngines(config),
            postgres: config.database.postgres,
          },
          () => withEngineStoreAdmission(() => openOpenClawStateDatabase({ env: fixture.env })),
        ),
      ).toThrow(/ECONNREFUSED/);
    } else {
      openOpenClawStateDatabase({ env: fixture.env });
    }
    await closeOpenClawStateDatabaseAsync();
    return {
      ...fixture,
      identity,
      token,
      shared,
      local: resolveClientCredentialStorePath(fixture.env),
    };
  }
  type Fixture = Awaited<ReturnType<typeof bootstrap>>;
  async function expectCredentials(fixture: Fixture) {
    expect(loadDeviceIdentityIfPresent({ env: fixture.env })).toEqual(fixture.identity);
    expect(
      await readDeviceAuthTokenForTest({
        env: fixture.env,
        deviceId: fixture.identity.deviceId,
        role: "node",
      }),
    ).toEqual(fixture.token);
  }
  function editReceipt(
    env: NodeJS.ProcessEnv,
    edit: (receipt: NonNullable<ReturnType<typeof readClientCredentialReceipt>>["receipt"]) => void,
    phase?: NonNullable<ReturnType<typeof readClientCredentialReceipt>>["phase"],
  ) {
    using owner = openClientCredentialCustody(env, { migration: true })!;
    const stored = readClientCredentialReceipt(owner.database)!;
    edit(stored.receipt);
    owner.transaction(() =>
      writeClientCredentialReceipt(owner.database, stored.receipt, phase ?? stored.phase),
    );
  }
  function changeRecordedFile(env: NodeJS.ProcessEnv, field: "dev" | "ino") {
    editReceipt(env, (receipt) => {
      receipt.sharedFile![field] = String(BigInt(receipt.sharedFile![field]) + 1000n);
    });
  }
  function restoreLegacyBootstrapReceipt(env: NodeJS.ProcessEnv) {
    editReceipt(
      env,
      (receipt) => {
        receipt.source = null;
      },
      "complete",
    );
  }
  function snapshotFiles(root: string) {
    return Object.fromEntries(
      listDirectoryTreeStrictSync(root).map(({ relativePath }) => {
        const pathname = path.join(root, relativePath);
        return [
          relativePath,
          fs.statSync(pathname).isDirectory() ? null : fs.readFileSync(pathname),
        ];
      }),
    );
  }

  it.each([
    { filename: "identity/node-device-auth.json", claim: "auth:node", kind: "auth" },
    { filename: "exec-approvals.json", claim: undefined, kind: "approvals" },
  ] as const)(
    "preserves malformed $kind without importing it",
    async ({ filename, claim, kind }) => {
      const fixture = await bootstrap();
      if (claim) {
        editReceipt(
          fixture.env,
          (receipt) => {
            delete receipt.legacyImports[claim];
          },
          "complete",
        );
      }
      const sourcePath = path.join(fixture.root, filename);
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(sourcePath, '{"retiredCredential":"preserve for recovery"}');
      const before = snapshotFiles(fixture.root);
      if (kind === "approvals") {
        await expect(fixture.prepare({ config: {} })).resolves.toBeUndefined();
        expect(readStartupMigrationWarning()).toContain("legacy-exec-approvals-invalid");
        expect(readStartupMigrationWarning()).not.toContain("preserve for recovery");
      } else {
        await expect(fixture.prepare({ config: {} })).rejects.toThrow(
          ClientCredentialMigrationRequiredError,
        );
      }
      expect(snapshotFiles(fixture.root)).toEqual(before);
    },
  );

  it("ignores obsolete canonical and consumed JSON while importing required sibling auth", async () => {
    const fixture = await bootstrap();
    editReceipt(
      fixture.env,
      (receipt) => {
        delete receipt.legacyImports["identity:primary"];
        delete receipt.legacyImports["auth:node"];
      },
      "complete",
    );
    const directory = path.join(fixture.root, "identity");
    fs.mkdirSync(directory, { recursive: true });
    const identityPath = path.join(directory, "device.json");
    const consumedAuthPath = path.join(directory, "device-auth.json");
    const obsolete = '{"obsolete":"already canonical or consumed"}';
    fs.writeFileSync(identityPath, obsolete);
    fs.writeFileSync(consumedAuthPath, obsolete);
    const sourcePath = path.join(directory, "node-device-auth.json");
    const source = JSON.stringify({
      version: 1,
      deviceId: fixture.identity.deviceId,
      tokens: {
        operator: {
          token: "synthetic-imported-token",
          scopes: ["operator.read"],
          updatedAtMs: 456,
        },
      },
    });
    fs.writeFileSync(sourcePath, source);
    await fixture.prepare({ config: {} });
    await expectCredentials(fixture);
    expect(
      await readDeviceAuthTokenForTest({
        env: fixture.env,
        deviceId: fixture.identity.deviceId,
        role: "operator",
      }),
    ).toMatchObject({
      token: "synthetic-imported-token",
      scopes: ["operator.read"],
      updatedAtMs: 456,
    });
    expect(fs.readFileSync(identityPath, "utf8")).toBe(obsolete);
    expect(fs.readFileSync(consumedAuthPath, "utf8")).toBe(obsolete);
    expect(fs.readFileSync(sourcePath, "utf8")).toBe(source);
    using owner = openClientCredentialCustody(fixture.env, { readOnly: true })!;
    expect(
      readClientCredentialReceipt(owner.database)?.receipt.legacyImports["auth:node"],
    ).toBeDefined();
  });

  it("recovers an interrupted approvals hardlink claim during automatic preparation", async () => {
    const fixture = await bootstrap();
    const sourcePath = path.join(fixture.root, "exec-approvals.json");
    const claimPath = `${sourcePath}.doctor-importing`;
    const source = '{"defaults":{},"agents":{}}\n';
    fs.writeFileSync(sourcePath, source);
    fs.linkSync(sourcePath, claimPath);
    await fixture.prepare({ config: {} });
    expect(fs.existsSync(sourcePath)).toBe(false);
    expect(fs.existsSync(claimPath)).toBe(false);
    const archives = fs
      .readdirSync(fixture.root)
      .filter((name) => name.startsWith("exec-approvals.json.migrated."));
    expect(archives).toHaveLength(1);
    expect(fs.readFileSync(path.join(fixture.root, archives[0]!), "utf8")).toBe(source);
    expect(loadDeviceIdentityIfPresent({ env: fixture.env })).toEqual(fixture.identity);
  });

  it.each([false, true])(
    "settles runtime intent before native startup after credential cutover (pin=%s)",
    async (pinned) => {
      const fixture = target();
      const shared = path.join(fixture.root, "state", "openclaw.sqlite");
      const identity = generateStoredDeviceIdentity(123);
      const pin = {
        state_key: "daemon-runtime-pin:" + "a".repeat(64),
        value_json:
          ' { "version": 1, "pin": { "runtime": "node", "path": "/fixture/operator-node" }, "definition": "retained" }\n',
        updated_at_ms: 456,
      };
      fs.mkdirSync(path.dirname(shared), { recursive: true });
      {
        using database = new DatabaseSync(shared);
        database.exec(stateV24Schema());
        database.exec(
          "PRAGMA user_version = 24; INSERT INTO schema_meta (meta_key, role, schema_version, created_at, updated_at) VALUES ('primary', 'global', 24, 1, 1)",
        );
        database
          .prepare("INSERT INTO device_identities VALUES (?,?,?,?,?,?)")
          .run(
            "primary",
            identity.deviceId,
            identity.publicKeyPem,
            identity.privateKeyPem,
            123,
            123,
          );
        database
          .prepare("INSERT INTO device_auth_tokens VALUES (?,?,?,?,?)")
          .run(identity.deviceId, "node", "synthetic-upgrade-token", '["node.invoke"]', 123);
        if (pinned) {
          database
            .prepare("INSERT INTO config_machine_state VALUES (?,?,?)")
            .run(pin.state_key, pin.value_json, pin.updated_at_ms);
        }
      }
      const status = () =>
        inspectServiceRuntimeIntent({
          kind: "gateway",
          service: createMockGatewayService(),
          command: null,
          env: fixture.env,
          serviceEnv: fixture.env,
          inspectionKnown: true,
        });
      expect((await status()).runtimeIntent.status).toBe("migrationPending");
      await fixture.prepare({ config: {}, prepareRuntimePins: true });
      await closeOpenClawStateDatabaseAsync();
      {
        using database = new DatabaseSync(shared, { readOnly: true });
        expect(database.prepare("PRAGMA user_version").get()?.user_version).toBe(
          OPENCLAW_STATE_SCHEMA_VERSION,
        );
        expect(database.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
      }
      expect(loadDeviceIdentityIfPresent({ env: fixture.env })?.deviceId).toBe(identity.deviceId);
      expect(
        await readDeviceAuthTokenForTest({
          env: fixture.env,
          deviceId: identity.deviceId,
          role: "node",
        }),
      ).toMatchObject({ token: "synthetic-upgrade-token" });
      expect((await status()).runtimeIntent.status).toBe("known");
      expect(
        withDaemonRuntimePinStore(fixture.env, false, (db) =>
          db.prepare("SELECT * FROM daemon_runtime_pins").all(),
        ),
      ).toEqual(pinned ? [pin] : []);
      await fixture.prepare({ config: {}, prepareRuntimePins: true });
      expect((await status()).runtimeIntent.status).toBe("known");
    },
  );

  it("admits a released prompt permission for native startup and leaves its migration to Doctor", async () => {
    const fixture = await bootstrap();
    const config = JSON.stringify({
      plugins: { entries: { "memory-core": { hooks: { allowPromptInjection: false } } } },
    });
    fs.writeFileSync(fixture.env.OPENCLAW_CONFIG_PATH, config);
    await fixture.prepare({ prepareRuntimePins: true });
    expect(fs.readFileSync(fixture.env.OPENCLAW_CONFIG_PATH, "utf8")).toBe(config);
  });

  it("refuses native startup when the retired permission conflicts with the current grant", async () => {
    const fixture = target();
    const config = JSON.stringify({
      plugins: {
        entries: {
          "memory-core": { hooks: { allowPromptInjection: false, allowPromptModification: true } },
        },
      },
    });
    fs.writeFileSync(fixture.env.OPENCLAW_CONFIG_PATH, config);
    await expect(fixture.prepare({ prepareRuntimePins: true })).rejects.toThrow(
      /allowPromptInjection must be a boolean and must agree/,
    );
    expect(fs.readFileSync(fixture.env.OPENCLAW_CONFIG_PATH, "utf8")).toBe(config);
  });

  it("refuses conflicting runtime intent even when credential preparation already completed", async () => {
    const fixture = await bootstrap();
    const key = "daemon-runtime-pin:" + "b".repeat(64);
    {
      using database = new DatabaseSync(fixture.shared);
      database.prepare("INSERT INTO config_machine_state VALUES (?,?,?)").run(key, "source", 1);
    }
    withDaemonRuntimePinStore(fixture.env, true, (db) => {
      db.prepare("INSERT INTO daemon_runtime_pins VALUES (?,?,?)").run(key, "target", 2);
    });
    await expect(fixture.prepare({ config: {}, prepareRuntimePins: true })).rejects.toThrow(
      "migration conflict",
    );
    expect(
      withDaemonRuntimePinStore(fixture.env, false, (db) =>
        db.prepare("SELECT value_json FROM daemon_runtime_pins WHERE state_key = ?").get(key),
      ),
    ).toEqual({ value_json: "target" });
    await closeOpenClawStateDatabaseAsync();
    {
      using database = new DatabaseSync(fixture.shared, { readOnly: true });
      expect(
        database
          .prepare("SELECT value_json FROM config_machine_state WHERE state_key = ?")
          .get(key),
      ).toEqual({ value_json: "source" });
    }
    await expectCredentials(fixture);
  });

  it("names the invalid config fields without echoing their values", async () => {
    const fixture = target();
    fs.writeFileSync(
      fixture.env.OPENCLAW_CONFIG_PATH,
      JSON.stringify({ meta: { migrations: { unsupportedMarker: "synthetic-config-value" } } }),
    );

    const error = await fixture
      .prepare({ prepareRuntimePins: true })
      .catch((cause: unknown) => cause);
    // The native app only receives what the CLI prints without debug output.
    const failure = formatCliFailureLines({
      title: "The CLI command failed.",
      error,
      argv: ["node", "openclaw", "doctor"],
      env: fixture.env,
    }).join("\n");

    expect(failure).toContain(
      `Cannot prepare client credentials with invalid config at ${fixture.env.OPENCLAW_CONFIG_PATH}`,
    );
    expect(failure).toContain("meta.migrations");
    expect(failure).toContain("unsupportedMarker");
    expect(failure).not.toContain("synthetic-config-value");
  });

  it("leaves a fresh profile empty", async () => {
    const fixture = target();
    await fixture.prepare();
    expect(fs.readdirSync(fixture.root)).toEqual([]);
  });

  it("prepares admitted credentials without main-thread SQL, including restart", async () => {
    const fixture = await bootstrap();
    const sql = observeMainThreadSql();
    try {
      sql.calibrate();
      await fixture.prepare();
      sql.expectIdle();
      await closeOpenClawStateDatabaseAsync();
      sql.clear();
      await fixture.prepare();
      sql.expectIdle();
    } finally {
      sql.restore();
    }
    expect(loadDeviceIdentityIfPresent({ env: fixture.env })).toEqual(fixture.identity);
  });

  it("recovers a rebound fresh bootstrap without changing credentials or another root", async () => {
    const fixture = await bootstrap();
    const other = target();
    vi.stubEnv("OPENCLAW_STATE_DIR", other.root);
    vi.stubEnv("OPENCLAW_CONFIG_PATH", other.env.OPENCLAW_CONFIG_PATH);
    changeRecordedFile(fixture.env, "ino");
    await fixture.prepare();
    await expectCredentials(fixture);
    expect(fs.readdirSync(other.root)).toEqual([]);
    expect(process.env.OPENCLAW_STATE_DIR).toBe(other.root);
    const bytes = fs.readFileSync(fixture.local);
    await fixture.prepare();
    expect(fs.readFileSync(fixture.local)).toEqual(bytes);
  });

  it.each(["missing", "legacy", "native-v0", "empty", "replaced"] as const)(
    "keeps the recovery advice when the shared database is %s",
    async (state) => {
      const fixture = await bootstrap();
      if (state === "legacy") {
        restoreLegacyBootstrapReceipt(fixture.env);
      } else if (state === "native-v0") {
        editReceipt(fixture.env, (receipt) => {
          receipt.source!.engine = "native-v0";
        });
      }
      const bytes = fs.readFileSync(fixture.local);
      fs.renameSync(fixture.shared, `${fixture.shared}.previous`);
      if (state === "empty") {
        fs.writeFileSync(fixture.shared, "");
      } else if (state === "replaced") {
        const replacement = await bootstrap();
        fs.copyFileSync(replacement.shared, fixture.shared);
      }

      const refusal = fixture.prepare({ prepareRuntimePins: true });
      await expect(refusal).rejects.toThrow(
        /Restore the matching database and local credentials from a trusted full backup/,
      );
      await expect(refusal).rejects.toThrow("OPENCLAW_STATE_DIR to the restored state directory");
      await expect(refusal).rejects.toThrow("OPENCLAW_CONFIG_PATH to the restored config");
      expect(fs.readFileSync(fixture.local)).toEqual(bytes);
      if (state !== "empty" && state !== "replaced") {
        expect(fs.existsSync(fixture.shared)).toBe(false);
      }
    },
  );

  it("directs full Doctor to the restored state after a database replacement", async () => {
    const fixture = await bootstrap();
    const replacement = await bootstrap();
    fs.renameSync(fixture.shared, `${fixture.shared}.previous`);
    fs.copyFileSync(replacement.shared, fixture.shared);
    const bytes = fs.readFileSync(fixture.local);
    const step = createStateSchemaMigrationStep({
      stateDir: fixture.root,
      env: fixture.env,
      mode: "doctor",
      requiredness: "required",
    });
    const result = await step.run();
    const refusal = new DoctorStateMigrationRefusalError([
      createLegacyStateMigrationStepReceipt(step, result),
    ]);
    expect(refusal.message).toContain("openclaw backup restore");
    expect(refusal.message).toContain("OPENCLAW_STATE_DIR");
    expect(refusal.message).toContain("OPENCLAW_CONFIG_PATH to the restored config");
    expect(refusal.message).not.toContain("against the same state/config");
    expect(fs.readFileSync(fixture.local)).toEqual(bytes);
  });

  it("preserves the local credentials when the source generation does not match", async () => {
    const fixture = await bootstrap();
    changeRecordedFile(fixture.env, "ino");
    {
      using source = new DatabaseSync(fixture.shared);
      source
        .prepare("UPDATE schema_meta SET created_at = created_at + 1 WHERE meta_key = 'primary'")
        .run();
    }
    const bytes = fs.readFileSync(fixture.local);
    await expect(fixture.prepare()).rejects.toThrow(ClientCredentialMigrationRequiredError);
    expect(fs.readFileSync(fixture.local)).toEqual(bytes);
  });

  it("stays ready without Doctor maintenance after the shared device is renumbered", async () => {
    const fixture = await bootstrap();
    changeRecordedFile(fixture.env, "dev");
    const maintenance = vi.spyOn(doctorMaintenance, "beginDoctorMaintenance");
    await fixture.prepare();
    expect(maintenance).not.toHaveBeenCalled();
    await expectCredentials(fixture);
  });

  it("upgrades a healthy legacy bootstrap before its shared file is next rebound", async () => {
    const fixture = await bootstrap();
    restoreLegacyBootstrapReceipt(fixture.env);
    await fixture.prepare();
    changeRecordedFile(fixture.env, "ino");
    await fixture.prepare();
    await expectCredentials(fixture);
  });

  it("keeps healthy legacy credentials readable while a Gateway owns shared state", async () => {
    const fixture = await bootstrap();
    restoreLegacyBootstrapReceipt(fixture.env);
    const before = fs.readFileSync(fixture.local);
    const serving = acquireGatewayStateOwner({
      databasePath: fixture.shared,
      payload: {
        pid: process.pid,
        processNamespace: readGatewayLockProcessNamespace(),
        role: "gateway",
        createdAt: new Date().toISOString(),
        configPath: fixture.env.OPENCLAW_CONFIG_PATH,
        stateDir: fixture.root,
      },
    });
    try {
      await fixture.prepare();
      expect(fs.readFileSync(fixture.local)).toEqual(before);
      await expectCredentials(fixture);
    } finally {
      serving.release();
    }
  });

  it.each([
    { label: "readable credentials", required: false, recoveryPreview: false },
    { label: "required recovery", required: true, recoveryPreview: false },
    { label: "a validated config recovery preview", required: false, recoveryPreview: true },
  ])(
    "preserves offline PostgreSQL credentials with $label",
    async ({ required, recoveryPreview }) => {
      const reservation = await reserveTestPortListener({
        offsets: [0],
        createListener: () => net.createServer(),
      });
      await runQaGatewayFixture(
        async () => {
          await reservation.releaseListener();
          const fixture = await bootstrap(
            `postgresql://synthetic@127.0.0.1:${reservation.claim.port}/synthetic`,
          );
          const config: OpenClawConfig | undefined = recoveryPreview
            ? JSON.parse(fs.readFileSync(fixture.env.OPENCLAW_CONFIG_PATH, "utf8"))
            : undefined;
          if (recoveryPreview) {
            fs.writeFileSync(fixture.env.OPENCLAW_CONFIG_PATH, '{"update":{"channel":"stable"}}');
          }
          const originalConfig = fs.readFileSync(fixture.env.OPENCLAW_CONFIG_PATH);
          restoreLegacyBootstrapReceipt(fixture.env);
          if (required) {
            changeRecordedFile(fixture.env, "ino");
          }
          const before = fs.readFileSync(fixture.local);
          const error = vi.fn();
          const preparation = fixture.prepare({ runtime: { ...runtime, error }, config });
          if (required) {
            await expect(preparation).rejects.toThrow(/ECONNREFUSED/);
            expect(error).not.toHaveBeenCalled();
          } else {
            await expect(preparation).resolves.toBeUndefined();
            expect(error).toHaveBeenCalledWith(
              "Client credential metadata upgrade deferred; existing credentials remain available. Startup will retry automatically.",
            );
            await expectCredentials(fixture);
          }
          expect(fs.readFileSync(fixture.local)).toEqual(before);
          expect(fs.readFileSync(fixture.env.OPENCLAW_CONFIG_PATH)).toEqual(originalConfig);
        },
        closeOpenClawStateDatabaseAsync,
        () => (reservation.listener.listening ? reservation.releaseListener() : undefined),
        reservation.claim.release,
      );
    },
  );

  it.each(["contention", "cleanup", "nested cleanup", "command cleanup", "cancellation"] as const)(
    "preserves %s outcome after another startup completes migration",
    async (failureKind) => {
      const fixture = await bootstrap();
      changeRecordedFile(fixture.env, "ino");
      const contention = new GatewayStateOwnerContentionError(fixture.shared);
      const controller = new AbortController();
      const cleanup = new Error("Synthetic maintenance release failure");
      const aggregate = new AggregateError([contention, cleanup], "Admission cleanup failed");
      const failures = {
        contention: new Error("Maintenance admission refused", { cause: contention }),
        cleanup: aggregate,
        "nested cleanup": new Error("Maintenance admission failed", { cause: aggregate }),
        "command cleanup": new CommandProcessCleanupError({ cause: contention }),
        cancellation: new Error("Synthetic cancellation", { cause: contention }),
      };
      const failure = failures[failureKind];
      vi.spyOn(doctorMaintenance, "beginDoctorMaintenance").mockImplementationOnce(async () => {
        await fixture.prepare();
        if (failureKind === "cancellation") {
          controller.abort(failure);
        }
        throw failure;
      });
      const preparation = withCommandProcessScope(() => fixture.prepare(), controller.signal);
      if (failureKind === "contention") {
        await expect(preparation).resolves.toBeUndefined();
      } else {
        await expect(preparation).rejects.toBe(failure);
      }
      await expectCredentials(fixture);
    },
  );

  it("does not defer an optional upgrade after the local receipt becomes unreadable", async () => {
    const fixture = await bootstrap();
    restoreLegacyBootstrapReceipt(fixture.env);
    const refusal = new DoctorMaintenanceRefusalError("Synthetic admission refusal", {
      kind: "data-at-risk",
      reason: "gateway-state-unverified",
    });
    let refusedBytes: Buffer | undefined;
    vi.spyOn(doctorMaintenance, "beginDoctorMaintenance").mockImplementationOnce(async () => {
      changeRecordedFile(fixture.env, "ino");
      refusedBytes = fs.readFileSync(fixture.local);
      throw refusal;
    });
    await expect(fixture.prepare()).rejects.toBe(refusal);
    expect(fs.readFileSync(fixture.local)).toEqual(refusedBytes);
  });

  it("does not replace missing SQLite credentials", async () => {
    const fixture = await bootstrap();
    fs.unlinkSync(fixture.local);
    await expect(fixture.prepare()).rejects.toThrow(ClientCredentialMigrationRequiredError);
    expect(fs.existsSync(fixture.local)).toBe(false);
  });
});
