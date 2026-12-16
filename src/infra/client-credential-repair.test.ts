import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync } from "../state/openclaw-state-db-readonly.js";
import { hashClientCredentialRows } from "./client-credential-migration-data.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import * as clientCredentialReadiness from "./client-credential-readiness.js";
import {
  CLIENT_CREDENTIAL_LEGACY_KEYS,
  type ClientCredentialReceipt,
} from "./client-credential-receipt.js";
import {
  inspectClientCredentialStoreHealth,
  repairDamagedClientCredentialStore,
} from "./client-credential-repair.js";
import { CLIENT_CREDENTIAL_SCHEMA_SQL } from "./client-credential-schema.js";
import {
  openClientCredentialCustody,
  runClientCredentialOperation,
} from "./client-credential-store.js";
import {
  generateStoredDeviceIdentity,
  storedDeviceIdentityToRow,
} from "./device-identity-material.js";
import { corruptSqliteIndexKey } from "./sqlite-index-corruption.test-support.js";

const dirs = useAutoCleanupTempDirTracker(afterEach);

type CredentialFixture = {
  root: string;
  env: NodeJS.ProcessEnv;
  sharedPath: string;
  storePath: string;
};

function createSharedState(root: string, version = 42): string {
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
      INSERT INTO schema_meta VALUES ('primary', 'global', ${version}, NULL, 'test', 123456, 123456);
      INSERT INTO config_machine_state VALUES ('state.schema.contentVersion', '${version}', 1);
    `);
  } finally {
    database.close();
  }
  return sharedPath;
}

function insertSharedPairing(sharedPath: string): void {
  const database = new DatabaseSync(sharedPath);
  try {
    database.exec(`
      CREATE TABLE device_pairing_paired (
        device_id TEXT NOT NULL PRIMARY KEY,
        public_key TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        approved_at_ms INTEGER NOT NULL
      ) STRICT;
      INSERT INTO device_pairing_paired VALUES ('paired-device', 'paired-public-key', 1, 2);
    `);
  } finally {
    database.close();
  }
}

function legacyImportsClaim(): ClientCredentialReceipt["legacyImports"] {
  return Object.fromEntries(
    CLIENT_CREDENTIAL_LEGACY_KEYS.map((key) => [key, { sha256: null }]),
  ) as ClientCredentialReceipt["legacyImports"];
}

function createCredentialStore(env: NodeJS.ProcessEnv, sharedPath: string): void {
  const sharedReal = fs.realpathSync.native(sharedPath);
  const sharedStat = fs.statSync(sharedReal, { bigint: true });
  const receipt: ClientCredentialReceipt = {
    format: 1,
    source: {
      kind: "canonical",
      engine: "sqlite",
      identity: `${sharedReal}:123456`,
      generation: "bootstrap:123456",
      sha256: hashClientCredentialRows({ identities: [], tokens: [], origins: [], approvals: [] }),
      destinationVersion: 1,
    },
    sharedFile: {
      path: sharedReal,
      dev: String(sharedStat.dev),
      ino: String(sharedStat.ino),
    },
    legacyImports: legacyImportsClaim(),
  };
  using owner = openClientCredentialCustody(env, { createIfMissing: true, migration: true });
  if (!owner) {
    throw new Error("credential fixture did not create a store");
  }
  owner.transaction(() =>
    clientCredentialReadiness.writeClientCredentialReceipt(owner.database, receipt, "complete"),
  );
  owner.database.exec("CREATE TABLE repair_fixture (id INTEGER PRIMARY KEY, payload BLOB)");
  const insert = owner.database.prepare("INSERT INTO repair_fixture (payload) VALUES (?)");
  for (let index = 0; index < 200; index += 1) {
    insert.run(Buffer.alloc(400, index % 256));
  }
}

function damageCredentialStore(storePath: string): Buffer {
  const descriptor = fs.openSync(storePath, "r+");
  try {
    for (const offset of [4096, 8192, 12288]) {
      fs.writeSync(descriptor, Buffer.alloc(4096, 0xff), 0, 4096, offset);
    }
  } finally {
    fs.closeSync(descriptor);
  }
  return fs.readFileSync(storePath);
}

function fixture(): CredentialFixture {
  const root = dirs.make("client-credential-repair-");
  const env = { OPENCLAW_STATE_DIR: root };
  const sharedPath = createSharedState(root);
  createCredentialStore(env, sharedPath);
  return { root, env, sharedPath, storePath: resolveClientCredentialStorePath(env) };
}

function insertIdentity(env: NodeJS.ProcessEnv) {
  using owner = openClientCredentialCustody(env, { migration: true });
  if (!owner) {
    throw new Error("credential fixture did not open its store");
  }
  const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(123), 456);
  owner.database
    .prepare("INSERT INTO device_identities VALUES (?, ?, ?, ?, ?, ?)")
    .run(
      identity.identity_key,
      identity.device_id,
      identity.public_key_pem,
      identity.private_key_pem,
      identity.created_at_ms,
      identity.updated_at_ms,
    );
  return identity;
}

describe("client credential store repair", () => {
  it("admits a healthy store without changing it", () => {
    const { env, storePath } = fixture();
    const before = fs.readFileSync(storePath);
    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "ready" });
    expect(fs.readFileSync(storePath)).toEqual(before);
  });

  it("refuses a symlinked credential directory before quarantining another profile", async () => {
    const root = dirs.make("client-credential-repair-symlink-");
    const env = { OPENCLAW_STATE_DIR: root };
    createSharedState(root);
    const otherRoot = dirs.make("client-credential-repair-other-");
    const otherEnv = { OPENCLAW_STATE_DIR: otherRoot };
    createCredentialStore(otherEnv, createSharedState(otherRoot));
    const otherStorePath = resolveClientCredentialStorePath(otherEnv);
    const damagedBytes = damageCredentialStore(otherStorePath);
    fs.symlinkSync(path.join(otherRoot, "client"), path.join(root, "client"), "dir");

    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "unsafe" });
    const result = await repairDamagedClientCredentialStore({ env });
    expect(result).toMatchObject({ status: "not-needed" });
    expect(fs.readFileSync(otherStorePath)).toEqual(damagedBytes);
    expect(fs.readdirSync(path.dirname(otherStorePath))).toEqual(["credentials.sqlite"]);
  });

  it("preserves the damaged bytes and creates a fresh bound store", async () => {
    const { env, storePath } = fixture();
    const damagedBytes = damageCredentialStore(storePath);

    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({
      status: "damaged",
      path: storePath,
    });
    const result = await repairDamagedClientCredentialStore({ env });
    expect(result.status).toBe("replaced");
    if (result.status !== "replaced") {
      return;
    }
    expect(result.quarantinedFiles).toHaveLength(1);
    expect(fs.readFileSync(result.quarantinedFiles[0]!)).toEqual(damagedBytes);
    const diagnostic = JSON.parse(fs.readFileSync(result.diagnosticPath, "utf8")) as {
      integrityDetail: string;
      movedFiles: string[];
      recovery: string;
    };
    expect(diagnostic.integrityDetail).toContain("malformed");
    expect(diagnostic.movedFiles).toEqual(result.quarantinedFiles);
    expect(diagnostic.recovery).toContain("restore a verified backup");
    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "ready" });

    expect(
      runClientCredentialOperation(env, { kind: "identity.read", identity_key: "primary" }),
    ).toEqual({ kind: "identity", identity: null });
    const identity = storedDeviceIdentityToRow("primary", generateStoredDeviceIdentity(123), 456);
    expect(runClientCredentialOperation(env, { kind: "identity.create", identity })).toMatchObject({
      kind: "identity",
      identity: { identity_key: "primary" },
    });
  });

  it("leaves index-only corruption for preserving recovery", async () => {
    const { env, storePath } = fixture();
    const identity = insertIdentity(env);
    corruptSqliteIndexKey(
      storePath,
      "idx_device_identities_device",
      identity.device_id,
      `${identity.device_id[0] === "0" ? "1" : "0"}${identity.device_id.slice(1)}`,
    );

    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({
      status: "index-damaged",
      path: storePath,
    });
    const result = await repairDamagedClientCredentialStore({ env });
    expect(result).toMatchObject({ status: "not-needed" });
    expect(fs.existsSync(storePath)).toBe(true);
  });

  it("restores the damaged store when replacement receipt publication fails", async () => {
    const { env, storePath } = fixture();
    const damagedBytes = damageCredentialStore(storePath);
    const publicationError = new Error("SQLITE_FULL: database or disk is full");
    const writeSpy = vi
      .spyOn(clientCredentialReadiness, "writeClientCredentialReceipt")
      .mockImplementationOnce(() => {
        throw publicationError;
      });
    try {
      const result = await repairDamagedClientCredentialStore({ env });
      expect(result).toMatchObject({ status: "refused", path: storePath });
      if (result.status !== "refused") {
        return;
      }
      expect(result.reason).toContain("could not be published");
      expect(result.reason).toContain("repair can be retried");
      expect(fs.readFileSync(storePath)).toEqual(damagedBytes);
      expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "damaged" });
      expect(fs.readdirSync(path.dirname(storePath))).toEqual(
        expect.arrayContaining(["credentials.sqlite"]),
      );
      expect(fs.readdirSync(path.dirname(storePath))).not.toContain("credentials.sqlite-wal");
      expect(fs.readdirSync(path.dirname(storePath))).not.toContain("credentials.sqlite-shm");
    } finally {
      writeSpy.mockRestore();
    }

    const retry = await repairDamagedClientCredentialStore({ env });
    expect(retry.status).toBe("replaced");
    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "ready" });
  });

  it("loads pre-upgrade identity rows and keeps shared pairing rows after replacement", async () => {
    const { env, sharedPath, storePath } = fixture();
    insertSharedPairing(sharedPath);
    const identity = insertIdentity(env);
    expect(
      runClientCredentialOperation(env, {
        kind: "identity.read",
        identity_key: identity.identity_key,
      }),
    ).toMatchObject({
      kind: "identity",
      identity: { identity_key: identity.identity_key, device_id: identity.device_id },
    });

    damageCredentialStore(storePath);
    const result = await repairDamagedClientCredentialStore({ env });
    expect(result.status).toBe("replaced");

    const retainedPairing = await withExistingOpenClawStateDatabaseArtifactPreservingReadOnlyAsync(
      ({ db }) => db.prepare("SELECT device_id FROM device_pairing_paired").get(),
      { env },
    );
    expect(retainedPairing).toEqual({ device_id: "paired-device" });

    const owner = openClientCredentialCustody(env, { migration: true });
    try {
      expect(owner?.created).toBe(false);
      const state = owner && clientCredentialReadiness.readClientCredentialReceipt(owner.database);
      expect(state?.phase).toBe("complete");
      expect(state?.receipt.sharedFile.path).toBe(fs.realpathSync.native(sharedPath));
      expect(state?.receipt.legacyImports).toEqual(legacyImportsClaim());
    } finally {
      owner?.close();
    }
  });

  it("restores the damaged store when replacement initialization fails", async () => {
    const { env, storePath } = fixture();
    const damagedBytes = damageCredentialStore(storePath);
    const full = Object.assign(new Error("SQLITE_FULL: database or disk is full"), {
      code: "SQLITE_FULL",
    });
    const originalExec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")?.value as
      | ((this: DatabaseSync, sql: string) => void)
      | undefined;
    const execSpy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
      this: DatabaseSync,
      sql: string,
    ) {
      if (sql === CLIENT_CREDENTIAL_SCHEMA_SQL) {
        throw full;
      }
      return originalExec!.call(this, sql);
    });
    try {
      const result = await repairDamagedClientCredentialStore({ env });
      expect(result).toMatchObject({ status: "refused", path: storePath });
      if (result.status !== "refused") {
        return;
      }
      expect(result.reason).toContain("could not be published");
      expect(result.reason).toContain("repair can be retried");
      expect(fs.readFileSync(storePath)).toEqual(damagedBytes);
      expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "damaged" });
      const entries = fs.readdirSync(path.dirname(storePath));
      expect(entries).toContain("credentials.sqlite");
      expect(entries).not.toContain("credentials.sqlite-wal");
      expect(entries).not.toContain("credentials.sqlite-shm");
    } finally {
      execSpy.mockRestore();
    }

    const retry = await repairDamagedClientCredentialStore({ env });
    expect(retry.status).toBe("replaced");
    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "ready" });
  });

  it("restores the damaged store when the diagnostic cannot be written", async () => {
    const { env, storePath } = fixture();
    const damagedBytes = damageCredentialStore(storePath);
    const enospc = Object.assign(new Error("ENOSPC: no space left on device, write"), {
      code: "ENOSPC",
    });
    const originalWriteFileSync = fs.writeFileSync;
    const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation(((
      file: unknown,
      ...rest: unknown[]
    ) => {
      if (typeof file === "string" && file.includes(".diagnostic.")) {
        throw enospc;
      }
      return (originalWriteFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.writeFileSync);
    try {
      const result = await repairDamagedClientCredentialStore({ env });
      expect(result).toMatchObject({ status: "refused", path: storePath });
      if (result.status !== "refused") {
        return;
      }
      expect(result.reason).toContain("was restored");
      expect(result.reason).toContain("rerun openclaw doctor --fix --yes");
      expect(fs.readFileSync(storePath)).toEqual(damagedBytes);
      expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "damaged" });
      expect(fs.readdirSync(path.dirname(storePath))).toEqual(["credentials.sqlite"]);
    } finally {
      writeSpy.mockRestore();
    }
    const retry = await repairDamagedClientCredentialStore({ env });
    expect(retry.status).toBe("replaced");
    expect(inspectClientCredentialStoreHealth(env)).toMatchObject({ status: "ready" });
  });

  it("does not move a damaged store when the shared database is unavailable", async () => {
    const { env, sharedPath, storePath } = fixture();
    damageCredentialStore(storePath);
    fs.rmSync(sharedPath);

    const result = await repairDamagedClientCredentialStore({ env });
    expect(result).toMatchObject({ status: "refused" });
    expect(fs.existsSync(storePath)).toBe(true);
    expect(fs.readdirSync(path.dirname(storePath))).toEqual(["credentials.sqlite"]);
  });

  it("preserves a damaged store when shared credentials are still authoritative", async () => {
    const root = dirs.make("client-credential-repair-authoritative-");
    const env = { OPENCLAW_STATE_DIR: root };
    const sharedPath = createSharedState(root, 28);
    const database = new DatabaseSync(sharedPath);
    try {
      database.exec("CREATE TABLE device_identities (identity_key TEXT PRIMARY KEY) STRICT");
    } finally {
      database.close();
    }
    createCredentialStore(env, sharedPath);
    const storePath = resolveClientCredentialStorePath(env);
    damageCredentialStore(storePath);

    const result = await repairDamagedClientCredentialStore({ env });
    expect(result).toMatchObject({ status: "preserved" });
    expect(fs.existsSync(storePath)).toBe(false);
  });
});
