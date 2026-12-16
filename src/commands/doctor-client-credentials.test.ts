import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveClientCredentialStorePath } from "../infra/client-credential-paths.js";
import { inspectClientCredentialStoreHealth } from "../infra/client-credential-repair.js";
import { openClientCredentialCustody } from "../infra/client-credential-store.js";
import type { RuntimeEnv } from "../runtime.js";
import { prepareDoctorClientCredentials } from "./doctor-client-credentials.js";
import type { DoctorDatabasePreflight } from "./doctor-database-preflight.js";
import { createDoctorPrompter } from "./doctor-prompter.js";
import type { DoctorOptions } from "./doctor.types.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

function createSharedState(root: string): void {
  const sharedPath = path.join(root, "state", "openclaw.sqlite");
  fs.mkdirSync(path.dirname(sharedPath), { recursive: true });
  const database = new DatabaseSync(sharedPath);
  try {
    database.exec(`
      CREATE TABLE schema_meta (
        meta_key TEXT NOT NULL PRIMARY KEY,
        role TEXT NOT NULL,
        schema_version INTEGER NOT NULL,
        agent_id TEXT,
        app_version TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE config_machine_state (
        state_key TEXT NOT NULL PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      ) STRICT;
      INSERT INTO schema_meta VALUES ('primary', 'global', 42, NULL, 'test', 123456, 123456);
      INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '42', 1);
    `);
  } finally {
    database.close();
  }
}

function createDamagedStore(env: NodeJS.ProcessEnv): string {
  using owner = openClientCredentialCustody(env, { createIfMissing: true, migration: true });
  if (!owner) {
    throw new Error("credential fixture did not create a store");
  }
  owner.database.exec("CREATE TABLE repair_fixture (id INTEGER PRIMARY KEY, payload BLOB)");
  const insert = owner.database.prepare("INSERT INTO repair_fixture (payload) VALUES (?)");
  for (let index = 0; index < 200; index += 1) {
    insert.run(Buffer.alloc(400, index % 256));
  }
  const storePath = resolveClientCredentialStorePath(env);
  const descriptor = fs.openSync(storePath, "r+");
  try {
    for (const offset of [4096, 8192, 12288]) {
      fs.writeSync(descriptor, Buffer.alloc(4096, 0xff), 0, 4096, offset);
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return storePath;
}

function doctorFixture(): {
  root: string;
  runtime: RuntimeEnv;
  options: DoctorOptions;
  prompter: ReturnType<typeof createDoctorPrompter>;
  schemas: DoctorDatabasePreflight;
} {
  const root = dirs.make("doctor-client-credentials-");
  createSharedState(root);
  createDamagedStore({ OPENCLAW_STATE_DIR: root });
  vi.stubEnv("OPENCLAW_STATE_DIR", root);
  const options: DoctorOptions = { repair: true, nonInteractive: true };
  const runtime: RuntimeEnv = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };
  return {
    root,
    runtime,
    options,
    prompter: createDoctorPrompter({ runtime, options }),
    schemas: { incompatible: [], indeterminate: [] },
  };
}

describe("Doctor client credential repair", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("preserves a damaged store and creates a replacement only with --fix --yes", async () => {
    const fixture = doctorFixture();
    const options: DoctorOptions = { ...fixture.options, yes: true };
    const prompter = createDoctorPrompter({ runtime: fixture.runtime, options });

    await expect(
      prepareDoctorClientCredentials({
        runtime: fixture.runtime,
        options,
        prompter,
        maintenanceActive: true,
        schemas: fixture.schemas,
      }),
    ).resolves.toBe(true);
    expect(fixture.runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("Preserved the damaged client credential files"),
    );
    expect(inspectClientCredentialStoreHealth(process.env)).toMatchObject({ status: "ready" });
  });

  it("leaves a damaged store unchanged when repair is not approved", async () => {
    const fixture = doctorFixture();

    await expect(
      prepareDoctorClientCredentials({
        runtime: fixture.runtime,
        options: fixture.options,
        prompter: fixture.prompter,
        maintenanceActive: true,
        schemas: fixture.schemas,
      }),
    ).resolves.toBe(false);
    expect(inspectClientCredentialStoreHealth(process.env)).toMatchObject({ status: "damaged" });
    expect(fixture.runtime.log).toHaveBeenCalledWith(
      expect.stringContaining("The damaged file has not been changed"),
    );
  });
});
