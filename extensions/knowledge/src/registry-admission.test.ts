import { EventEmitter } from "node:events";
import { mkdirSync, renameSync, rmdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { deserialize } from "node:v8";
import { Worker } from "node:worker_threads";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { PluginJsonValue, PluginWorkAccessPolicy } from "openclaw/plugin-sdk/plugin-entry";
import {
  hasSqliteWorkerOutcomeUnknown,
  type SqliteWorkerStore,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { expect, it, vi } from "vitest";
import { featurePrincipal, type VaultAccess } from "./access.js";
import { RegistryClient } from "./registry-client.js";
import type { RegistryOperations } from "./registry-host.js";
import { createStoreOperations } from "./store-assignments.js";
import { grantsRevision, parsePolicy } from "./stores-config.js";
import { Stores } from "./stores.js";
import {
  afterTest,
  operatorContext,
  storeFixture,
  toolContext,
  useTestTempDirs,
} from "./test-support.js";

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

it("fences grant-dependent work until an unknown registry write is reconciled", async () => {
  const host = await storeFixture(tempDirs.make("knowledge-registry-unknown-"));
  const stores = new Stores(host.api, parsePolicy(undefined), () => {});
  afterTest(() => stores.stop());
  const sessionKey = "agent:main:group:revoked";
  await stores.ensure();
  await stores.registry.grant([sessionKey, "read-write", stores.grants().revision], () => {});
  const principal = () =>
    featurePrincipal(
      toolContext(host.api, "main", {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "revoked-conversation",
      }),
      true,
      true,
      "main",
      stores.grantFor,
    );
  const open = () => stores.open(principal(), { provision: false });
  const prepared = await open();
  if (prepared.kind !== "ready") {
    throw new Error("expected a ready store");
  }
  const entered = Promise.withResolvers<VaultAccess>();
  const release = Promise.withResolvers<void>();
  const running = host.workAccess.run(async () => {
    entered.resolve(prepared.admit());
    await release.promise;
  });
  afterTest(async () => {
    release.resolve();
    await running;
  });
  const retained = await entered.promise;
  expect(retained.scope).toEqual({ visibility: "private" });
  const sentinel = path.join(host.stateRoot, "registry.id");
  const backup = path.join(host.stateRoot, "registry.id.backup");
  let damaged = false;
  let dropped = false;
  let target: { worker: Worker; id: number } | undefined;
  // oxlint-disable-next-line typescript/unbound-method -- Every forwarded call supplies the intercepted Worker receiver.
  const postMessage = Worker.prototype.postMessage;
  const requests = vi.spyOn(Worker.prototype, "postMessage");
  requests.mockImplementation(function (this: Worker, request: unknown, transfer) {
    if (
      isRecord(request) &&
      request.type === "execute" &&
      typeof request.id === "number" &&
      request.input instanceof Uint8Array
    ) {
      const command: unknown = deserialize(request.input);
      if (
        isRecord(command) &&
        command.type === "grant" &&
        Array.isArray(command.input) &&
        command.input[0] === sessionKey
      ) {
        target = { worker: this, id: request.id };
      }
    }
    return postMessage.call(this, request, transfer);
  });
  const messages = vi.spyOn(Worker.prototype, "emit");
  messages.mockImplementation(function (this: Worker, event: string | symbol, ...args: unknown[]) {
    const reply = args[0];
    if (
      event === "message" &&
      target !== undefined &&
      this === target.worker &&
      isRecord(reply) &&
      reply.id === target.id &&
      reply.ok === true
    ) {
      messages.mockRestore();
      requests.mockRestore();
      renameSync(sentinel, backup);
      mkdirSync(sentinel);
      damaged = true;
      dropped = true;
      void this.terminate();
      return true;
    }
    return EventEmitter.prototype.emit.call(this, event, ...args);
  });
  try {
    const result = await Promise.allSettled([
      stores.registry.grant([sessionKey, "none", stores.grants().revision], () => {}),
    ]);
    expect(dropped).toBe(true);
    expect(result[0]?.status).toBe("rejected");
    const failure = result[0]?.status === "rejected" ? result[0].reason : undefined;
    expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(true);
    expect(stores.registry.failure).toBeDefined();
    await stores.registry.close();
    const database = new DatabaseSync(path.join(host.stateRoot, "registry.sqlite"), {
      readOnly: true,
    });
    try {
      expect(
        database.prepare("SELECT value FROM meta WHERE key='conversation_grants'").get(),
      ).toBeUndefined();
    } finally {
      database.close();
    }
    expect.soft(() => retained.assertCurrent()).toThrow();
    expect.soft(() => stores.grants()).toThrow();
    await expect.soft(stores.ensure()).rejects.toThrow();
    await expect.soft(host.workAccess.run(async () => prepared.admit())).rejects.toThrow();
    await expect.soft(open()).rejects.toThrow();
  } finally {
    requests.mockRestore();
    messages.mockRestore();
    if (damaged) {
      rmdirSync(sentinel);
      renameSync(backup, sentinel);
    }
  }
  const reconciled = await stores.registry.load();
  expect(reconciled.grants).toEqual({});
  await stores.grantStop(reconciled);
  expect(() => retained.assertCurrent()).toThrow();
  expect(stores.grants().section).toEqual({});
});

it("rolls back a grant when its return snapshot cannot be materialized", async () => {
  const root = tempDirs.make("knowledge-registry-snapshot-");
  const registry = new RegistryClient(() => root);
  afterTest(() => registry.dispose());
  const initial = await registry.load();
  const sessionKey = "agent:main:group:retained";
  const granted = await registry.grant(
    [sessionKey, "read-write", grantsRevision(initial.grants)],
    () => {},
  );
  const requestId = "pending-assignment";
  await registry.call("begin", {
    requestId,
    intent: "{}",
    expectedRevision: "before",
    nextSection: "{}",
    nextRevision: "after",
    rebind: { from: "agent:main", to: "named:team", label: "Team" },
  });
  await registry.close();
  const damaged = new DatabaseSync(path.join(root, "registry.sqlite"));
  try {
    damaged.prepare("UPDATE operations SET rebind=? WHERE request_id=?").run("{", requestId);
  } finally {
    damaged.close();
  }
  const result = await Promise.allSettled([
    registry.grant([sessionKey, "none", grantsRevision(granted.snapshot.grants)], () => {}),
  ]);
  expect(result[0]?.status).toBe("rejected");
  const failure = result[0]?.status === "rejected" ? result[0].reason : undefined;
  expect(failure).toMatchObject({ name: "SyntaxError" });
  expect(hasSqliteWorkerOutcomeUnknown(failure)).toBe(false);
  await registry.close();
  const database = new DatabaseSync(path.join(root, "registry.sqlite"));
  try {
    expect
      .soft(database.prepare("SELECT value FROM meta WHERE key='conversation_grants'").get()?.value)
      .toBe(JSON.stringify({ [sessionKey]: "read-write" }));
    database
      .prepare("UPDATE operations SET rebind=? WHERE request_id=?")
      .run(JSON.stringify({ from: "agent:main", to: "named:team", label: "Team" }), requestId);
  } finally {
    database.close();
  }
  expect((await registry.load()).grants).toEqual({ [sessionKey]: "read-write" });
});

it("conflicts an identical concurrent revocation while the winning Stop is pending", async () => {
  const host = await storeFixture(tempDirs.make("knowledge-registry-grant-cas-"));
  const stopping = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<{ status: "unconfirmed" }>();
  let holdStop = false;
  let stopCalls = 0;
  host.api.registerWorkAccessPolicy = <Facts extends PluginJsonValue>(
    policy: PluginWorkAccessPolicy<Facts>,
  ) =>
    host.workAccess.register<Facts>({
      ...policy,
      bindLifetime(lifetime) {
        policy.bindLifetime({
          ...lifetime,
          stopLostAccess: (...args) => {
            const result = lifetime.stopLostAccess(...args);
            if (!holdStop) {
              return result;
            }
            stopCalls += 1;
            stopping.resolve();
            return result.then(() => stopped.promise);
          },
        });
      },
    });
  const stores = new Stores(host.api, parsePolicy(undefined), () => {});
  afterTest(() => stores.stop());
  const operations = createStoreOperations(stores);
  const sessionKey = "agent:main:group:revoked";
  const admin = () => operatorContext(host.api, ["operator.admin"]);
  const initial = await host.workAccess.run(() => operations.stores_snapshot({}, admin()));
  await host.workAccess.run(() =>
    operations.stores_grant(
      { sessionKey, access: "read-write", expectedRevision: initial.grants.revision },
      admin(),
    ),
  );
  const expectedRevision = stores.grants().revision;
  const queued = Promise.withResolvers<void>();
  const grant = stores.registry.grant.bind(stores.registry);
  let writers = 0;
  const admissions = vi.spyOn(stores.registry, "grant").mockImplementation(async (...args) => {
    writers += 1;
    if (writers === 2) {
      queued.resolve();
    }
    await queued.promise;
    return grant(...args);
  });
  holdStop = true;
  const revoke = () =>
    host.workAccess.run(() =>
      operations.stores_grant({ sessionKey, access: "none", expectedRevision }, admin()),
    );
  const pending = [revoke(), revoke()];
  const outcomes = Promise.all(pending);
  try {
    await stopping.promise;
    const loser = await Promise.race(pending);
    expect(loser).toMatchObject({ outcome: "conflict" });
    expect(loser.snapshot?.grants.entries).toEqual([]);
    expect(stopCalls).toBe(1);
  } finally {
    admissions.mockRestore();
    stopped.resolve({ status: "unconfirmed" });
    await outcomes;
  }
  const results = await outcomes;
  expect(results.map((result) => result.outcome).toSorted()).toEqual(["applied", "conflict"]);
  expect(results.find((result) => result.outcome === "applied")?.message).toBe(
    "Access removed. Stopping previously started work is unconfirmed.",
  );
});

it("retains a failed publication baseline until lost access can be stopped", async () => {
  const host = await storeFixture(tempDirs.make("knowledge-registry-publication-"));
  const stores = new Stores(host.api, parsePolicy(undefined), () => {});
  afterTest(() => stores.stop());
  const sessionKey = "agent:main:group:revoked";
  await stores.ensure();
  await stores.registry.grant([sessionKey, "read-write", stores.grants().revision], () => {});
  const before = stores.registry.current!;
  const prepared = await stores.open(
    featurePrincipal(
      toolContext(host.api, "main", {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "revoked-conversation",
      }),
      true,
      true,
      "main",
      stores.grantFor,
    ),
    { provision: false },
  );
  if (prepared.kind !== "ready") {
    throw new Error("expected a ready store");
  }
  const entered = Promise.withResolvers<VaultAccess>();
  const release = Promise.withResolvers<void>();
  let settled = false;
  const running = host.workAccess.instance.run(() =>
    host.workAccess.run(async () => {
      entered.resolve(prepared.admit());
      await release.promise;
      settled = true;
    }),
  );
  try {
    const retained = await entered.promise;
    expect(() => retained.assertCurrent()).not.toThrow();
    expect(host.workAccess.instance.quiesce()).toBe(true);
    expect(settled).toBe(false);
    const committed = await stores.registry.grant(
      [sessionKey, "none", grantsRevision(before.grants)],
      () => {},
    );
    expect(committed).toMatchObject({ applied: true, snapshot: { grants: {} } });
    await expect(stores.grantStop(committed.snapshot)).resolves.toEqual({ status: "unconfirmed" });
    expect.soft(stores.registry.current).toBe(before);
    expect.soft(stores.registry.failure).toBeDefined();
    expect.soft(() => retained.assertCurrent()).toThrow();
    expect.soft(() => stores.grants()).toThrow();
    await expect(stores.ensure()).rejects.toThrow(/reloaded or disabled/);
    await stores.registry.close();
    const database = new DatabaseSync(path.join(host.stateRoot, "registry.sqlite"), {
      readOnly: true,
    });
    try {
      expect(
        database.prepare("SELECT value FROM meta WHERE key='conversation_grants'").get(),
      ).toBeUndefined();
    } finally {
      database.close();
    }
    host.workAccess.instance.resume();
    const reconciled = await stores.registry.load();
    expect(reconciled.grants).toEqual({});
    expect(settled).toBe(false);
    expect.soft(() => retained.assertCurrent()).toThrow();
    release.resolve();
    await running;
    await expect(stores.grantStop(reconciled)).resolves.toEqual({ status: "stopped" });
    expect(stores.registry.failure).toBeUndefined();
  } finally {
    host.workAccess.instance.resume();
    release.resolve();
    await running;
  }
});

it("stops independent work after a committed grant revocation rolls back replacement", async () => {
  const host = await storeFixture(tempDirs.make("knowledge-registry-rollback-"));
  const stores = new Stores(host.api, parsePolicy(undefined), () => {});
  afterTest(() => stores.stop());
  const sessionKey = "agent:main:group:revoked";
  await stores.ensure();
  await stores.registry.grant([sessionKey, "read-write", stores.grants().revision], () => {});
  const expectedRevision = stores.grants().revision;
  const prepared = await stores.open(
    featurePrincipal(
      toolContext(host.api, "main", {
        kind: "conversation",
        agentId: "main",
        sessionKey,
        sessionId: "rollback-conversation",
      }),
      true,
      true,
      "main",
      stores.grantFor,
    ),
    { provision: false },
  );
  if (prepared.kind !== "ready") {
    throw new Error("expected a ready store");
  }
  const settlement = Promise.withResolvers<void>();
  const retained = await host.workAccess.instance.run(() =>
    host.workAccess.run(async () => {
      const access = prepared.admit();
      const signal = host.workAccess.retainIndependentProcess(settlement.promise);
      signal.addEventListener("abort", () => settlement.resolve(), { once: true });
      return { access, signal };
    }),
  );
  expect(retained.signal.aborted).toBe(false);
  const entered = Promise.withResolvers<void>();
  const commit = Promise.withResolvers<void>();
  const operations = createStoreOperations(stores);
  const writer = host.workAccess.instance.run(() =>
    host.workAccess.run(async () => {
      entered.resolve();
      await commit.promise;
      return operations.stores_grant(
        { sessionKey, access: "none", expectedRevision },
        operatorContext(host.api, ["operator.admin"]),
      );
    }),
  );
  const outcome = Promise.allSettled([writer]);
  try {
    await entered.promise;
    expect(host.workAccess.instance.quiesce()).toBe(true);
    commit.resolve();
    const [result] = await outcome;
    expect(result).toMatchObject({
      status: "fulfilled",
      value: { outcome: "applied" },
    });
    const database = new DatabaseSync(path.join(host.stateRoot, "registry.sqlite"), {
      readOnly: true,
    });
    try {
      expect(
        database.prepare("SELECT value FROM meta WHERE key='conversation_grants'").get(),
      ).toBeUndefined();
    } finally {
      database.close();
    }
    host.workAccess.instance.resume();
    expect(retained.signal.aborted).toBe(true);
    expect(() => retained.access.assertCurrent()).toThrow();
  } finally {
    host.workAccess.instance.resume();
    commit.resolve();
    settlement.resolve();
    await outcome;
  }
});

it.each(["throw", "reject"] as const)(
  "preserves a committed grant result when Stop %ss",
  async (failure) => {
    const host = await storeFixture(tempDirs.make("knowledge-registry-stop-rejection-"));
    let failStop = false;
    host.api.registerWorkAccessPolicy = <Facts extends PluginJsonValue>(
      policy: PluginWorkAccessPolicy<Facts>,
    ) =>
      host.workAccess.register<Facts>({
        ...policy,
        bindLifetime(lifetime) {
          policy.bindLifetime({
            ...lifetime,
            stopLostAccess: (...args) => {
              if (failStop) {
                const error = new Error("Stop transport failed");
                if (failure === "throw") {
                  throw error;
                }
                return Promise.reject(error);
              }
              return lifetime.stopLostAccess(...args);
            },
          });
        },
      });
    const stores = new Stores(host.api, parsePolicy(undefined), () => {});
    afterTest(() => stores.stop());
    const sessionKey = "agent:main:group:revoked";
    await stores.ensure();
    await stores.registry.grant([sessionKey, "read-write", stores.grants().revision], () => {});
    const before = stores.registry.current;
    const expectedRevision = stores.grants().revision;
    failStop = true;
    const result = await host.workAccess.run(() =>
      createStoreOperations(stores).stores_grant(
        { sessionKey, access: "none", expectedRevision },
        operatorContext(host.api, ["operator.admin"]),
      ),
    );
    expect(result).toMatchObject({
      outcome: "applied",
      message: "Access removed. Stopping previously started work is unconfirmed.",
    });
    if (failure === "throw") {
      expect(result.snapshot).toBeUndefined();
      expect(stores.registry.current).toBe(before);
      expect(stores.registry.failure).toBeDefined();
      expect(() => stores.grants()).toThrow("Stop transport failed");
      await expect(stores.ensure()).rejects.toThrow("Stop transport failed");
    } else {
      expect(result.snapshot?.grants.entries).toEqual([]);
      expect(stores.registry.failure).toBeUndefined();
      expect(stores.grants().section).toEqual({});
      await expect(stores.grantStop(stores.registry.current!)).resolves.toEqual({
        status: "unconfirmed",
      });
    }
    await stores.registry.close();
    failStop = false;
    expect((await stores.registry.load()).grants).toEqual({});
  },
);
