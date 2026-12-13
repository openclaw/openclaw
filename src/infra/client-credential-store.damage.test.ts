import fs from "node:fs";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import { resolveClientCredentialStorePath } from "./client-credential-paths.js";
import {
  openClientCredentialCustody,
  runClientCredentialOperation,
} from "./client-credential-store.js";

const sqliteOpenState = vi.hoisted(() => ({ fail: false }));
vi.mock("./node-sqlite.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./node-sqlite.js")>();
  return {
    ...actual,
    openNodeSqliteDatabase: (...args: Parameters<typeof actual.openNodeSqliteDatabase>) => {
      if (sqliteOpenState.fail) {
        throw new Error("SQLITE_FULL: simulated initialization failure");
      }
      return actual.openNodeSqliteDatabase(...args);
    },
  };
});

const dirs = useAutoCleanupTempDirTracker(afterEach);

function createDamagedStore(): { env: NodeJS.ProcessEnv; storePath: string } {
  const root = dirs.make("client-credential-damaged-");
  const env = { OPENCLAW_STATE_DIR: root };
  using owner = openClientCredentialCustody(env, { createIfMissing: true, migration: true });
  if (!owner) {
    throw new Error("credential fixture did not create a store");
  }
  owner.database.exec("CREATE TABLE damage_fixture (id INTEGER PRIMARY KEY, payload BLOB)");
  const insert = owner.database.prepare("INSERT INTO damage_fixture (payload) VALUES (?)");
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
  return { env, storePath };
}

function captureError(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to fail");
}

it("keeps sidecars that predate a failed store initialization", () => {
  const root = dirs.make("client-credential-sidecars-");
  const env = { OPENCLAW_STATE_DIR: root };
  const storePath = resolveClientCredentialStorePath(env);
  fs.mkdirSync(path.dirname(storePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${storePath}-journal`, "pre-existing journal bytes");

  sqliteOpenState.fail = true;
  try {
    expect(() =>
      openClientCredentialCustody(env, { createIfMissing: true, migration: true }),
    ).toThrow("SQLITE_FULL");
  } finally {
    sqliteOpenState.fail = false;
  }

  expect(fs.existsSync(storePath)).toBe(false);
  expect(fs.readFileSync(`${storePath}-journal`, "utf8")).toBe("pre-existing journal bytes");
});

it("reports a damaged credential store without exposing raw SQLite text on every request", () => {
  const { env, storePath } = createDamagedStore();

  const first = captureError(() =>
    runClientCredentialOperation(env, { kind: "identity.read", identity_key: "primary" }),
  );
  const second = captureError(() =>
    runClientCredentialOperation(env, { kind: "identity.read", identity_key: "primary" }),
  );

  expect(first).toBeInstanceOf(Error);
  const error = first as Error;
  expect(error.name).toBe("ClientCredentialStoreDamagedError");
  expect(error.message).toContain(storePath);
  expect(error.message).toContain("openclaw doctor --fix");
  expect(error.message).not.toContain("database disk image is malformed");
  expect(second).toBe(first);
  expect(fs.existsSync(storePath)).toBe(true);
  expect(path.dirname(storePath)).toBe(path.dirname(resolveClientCredentialStorePath(env)));
});
