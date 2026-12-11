import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteWorkerStore } from "openclaw/plugin-sdk/sqlite-runtime";
import { expect, it } from "vitest";
import { RegistryClient } from "./registry-client.js";
import type { RegistryOperations } from "./registry-host.js";
import { grantsRevision } from "./stores-config.js";
import { afterTest, useTestTempDirs } from "./test-support.js";

const tempDirs = useTestTempDirs();
it("refuses a queued registry grant whose admitted writer ended, without reverting another write", async () => {
  const root = tempDirs.make("knowledge-registry-admission-");
  const registry = new RegistryClient(() => root);
  afterTest(() => registry.dispose());
  const initial = await registry.load();
  const database = new DatabaseSync(path.join(root, "registry.sqlite"));
  let active = true;
  const submitted = Promise.withResolvers<void>();
  database.exec("BEGIN IMMEDIATE");
  const pending = registry.grant(
    ["agent:main:group:revoked", "read-write", grantsRevision(initial.grants)],
    () => {
      if (!active) {
        throw new Error("admitted request ended");
      }
      submitted.resolve();
    },
  );
  try {
    await submitted.promise;
    active = false;
  } finally {
    database.exec("ROLLBACK");
    database.close();
  }
  await expect(pending).rejects.toThrow("admitted request ended");
  const unchanged = await registry.load();
  expect(unchanged.grants).toEqual(initial.grants);
  await registry.grant(
    ["agent:main:group:current", "read", grantsRevision(unchanged.grants)],
    () => {},
  );
  await registry.close();
  expect((await registry.load()).grants).toEqual({ "agent:main:group:current": "read" });
});

it("reopens a closed registry handle without replaying a mutation", async () => {
  const root = tempDirs.make("knowledge-registry-reopen-");
  const registry = new RegistryClient(() => root);
  afterTest(() => registry.dispose());
  const initial = await registry.load();
  await registry.grant(
    ["agent:main:group:retained", "read", grantsRevision(initial.grants)],
    () => {},
  );
  const store: SqliteWorkerStore<RegistryOperations> = await Reflect.get(registry, "worker");
  await store.close();
  await expect(registry.load()).rejects.toThrow();
  expect((await registry.load()).grants).toEqual({ "agent:main:group:retained": "read" });
});
