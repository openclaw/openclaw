import { getSessionBindingService } from "openclaw/plugin-sdk/conversation-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type {
  OpenKeyedStoreOptions,
  PluginStateEntry,
  PluginStateKeyedStore,
  PluginStateSyncKeyedStore,
} from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  createPluginStateKeyedStoreV2ForTests,
  createPluginStateSyncKeyedStoreForTests,
  resetPluginStateStoreForTests,
  openOpenClawStateDatabase,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  hasSqliteWorkerOutcomeUnknown,
  SqliteWorkerError,
} from "openclaw/plugin-sdk/sqlite-runtime";
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { discordPlugin } from "../channel.js";
import * as discordSend from "../send.js";
import { EMPTY_DISCORD_TEST_CONFIG } from "../test-support/config.js";
import {
  unbindThreadBindingsBySessionKey as unbind,
  unbindThreadBindingsBySessionKeyAsync as unbindAsync,
} from "./thread-bindings.lifecycle.js";
import { createThreadBindingManager, getThreadBindingManager } from "./thread-bindings.manager.js";
import { ensureBindingsLoaded, ensureBindingsLoadedAsync } from "./thread-bindings.state.js";
import { resetThreadBindingsForTests } from "./thread-bindings.test-support.js";
import type { ThreadBindingManager, ThreadBindingRecord } from "./thread-bindings.types.js";

type AsyncStore = Pick<
  PluginStateKeyedStore<ThreadBindingRecord>,
  "entries" | "register" | "delete"
>;
type SyncStore = Pick<
  PluginStateSyncKeyedStore<ThreadBindingRecord>,
  "entries" | "register" | "delete" | "update"
>;
const stores = vi.hoisted(() => ({
  warn: vi.fn(),
  entries: vi.fn<AsyncStore["entries"]>(),
  register: vi.fn<AsyncStore["register"]>(),
  delete: vi.fn<AsyncStore["delete"]>(),
  syncEntries: vi.fn<SyncStore["entries"]>(),
  syncRegister: vi.fn<SyncStore["register"]>(),
  syncDelete: vi.fn<SyncStore["delete"]>(),
  syncUpdate: vi.fn<NonNullable<SyncStore["update"]>>(),
  openKeyedStoreV2: vi.fn<(options: OpenKeyedStoreOptions) => AsyncStore>(),
  openSyncKeyedStore: vi.fn<(options: OpenKeyedStoreOptions) => SyncStore>(),
}));

vi.mock("../runtime.js", () => {
  const runtime = { state: stores, logging: { getChildLogger: () => ({ warn: stores.warn }) } };
  return { getDiscordRuntime: () => runtime, getOptionalDiscordRuntime: () => runtime };
});

function persistedBinding(
  targetSessionKey = "agent:main:subagent:child",
  overrides: Partial<ThreadBindingRecord> = {},
) {
  const value: ThreadBindingRecord = {
    accountId: "work",
    channelId: "parent-1",
    threadId: "thread-1",
    targetKind: "subagent",
    targetSessionKey,
    agentId: "main",
    boundBy: "system",
    boundAt: 100,
    lastActivityAt: 100,
    ...overrides,
  };
  return { key: `${value.accountId}:${value.threadId}`, value, createdAt: 100 };
}

const replacementTarget = {
  ...persistedBinding("agent:main:subagent:replacement").value,
  webhookId: "synthetic-webhook",
  webhookToken: "synthetic-token",
} satisfies Parameters<ThreadBindingManager["bindTarget"]>[0];

const storeOptions = { namespace: "thread-bindings", maxEntries: 10_000 };
const bindingScope = { channel: "discord", accountId: "work" };
const nativeStore = (options: OpenKeyedStoreOptions = storeOptions) =>
  createPluginStateSyncKeyedStoreForTests<ThreadBindingRecord>("discord", options);

function expectStoredField<K extends keyof ThreadBindingRecord>(
  store: Pick<PluginStateSyncKeyedStore<ThreadBindingRecord>, "lookup">,
  manager: ThreadBindingManager,
  field: K,
  expected: ThreadBindingRecord[K] | undefined,
) {
  expect([
    store.lookup("work:thread-1")?.[field],
    manager.getByThreadId("thread-1")?.[field],
  ]).toEqual([expected, expected]);
}

function createTestManager(options: { accountId?: string; persist?: boolean } = {}) {
  return createThreadBindingManager({
    accountId: "work",
    cfg: EMPTY_DISCORD_TEST_CONFIG,
    persist: false,
    enableSweeper: false,
    ...options,
  });
}

function installCanonicalRows(initial: PluginStateEntry<ThreadBindingRecord>[]) {
  const rows = new Map(initial.map(({ key, value }) => [key, value]));
  const entries = () => [...rows].map(([key, value]) => ({ key, value, createdAt: 100 }));
  stores.entries.mockImplementation(async () => entries());
  stores.syncEntries.mockImplementation(entries);
  stores.register.mockImplementation(async (key, value, options) => {
    options?.assertCurrent?.();
    rows.set(key, value);
  });
  stores.delete.mockImplementation(async (key, options) => {
    options?.assertCurrent?.();
    return rows.delete(key);
  });
  stores.syncRegister.mockImplementation((key, value) => void rows.set(key, value));
  stores.syncDelete.mockImplementation((key) => rows.delete(key));
  stores.syncUpdate.mockImplementation((key, update) => {
    const next = update(rows.get(key));
    if (next === undefined) {
      return false;
    }
    rows.set(key, next);
    return true;
  });
  return rows;
}

function persistentManager(entries?: PluginStateEntry<ThreadBindingRecord>[]) {
  if (entries) {
    stores.entries.mockResolvedValueOnce(entries);
  }
  return createTestManager({ persist: true });
}

function pauseNextWrite(rows?: Map<string, ThreadBindingRecord>) {
  const entered = createDeferred<void>();
  const finish = createDeferred<void>();
  stores.register.mockImplementationOnce(async (key, value, options) => {
    entered.resolve();
    await finish.promise;
    options?.assertCurrent?.();
    rows?.set(key, value);
  });
  return { entered, finish };
}

beforeEach(async () => {
  await resetThreadBindingsForTests();
  for (const mock of Object.values(stores)) {
    mock.mockReset();
  }
  stores.entries.mockResolvedValue([]);
  stores.syncEntries.mockReturnValue([]);
  stores.syncDelete.mockReturnValue(true);
  stores.syncUpdate.mockReturnValue(false);
  stores.register.mockResolvedValue();
  stores.delete.mockResolvedValue(true);
  stores.openKeyedStoreV2.mockImplementation(() => ({
    entries: stores.entries,
    register: stores.register,
    delete: stores.delete,
  }));
  stores.openSyncKeyedStore.mockImplementation(() => ({
    entries: stores.syncEntries,
    register: stores.syncRegister,
    delete: stores.syncDelete,
    update: stores.syncUpdate,
  }));
});

afterEach(resetThreadBindingsForTests);

it("awaits one shared cold read before publishing channel binding managers", async () => {
  const ready = createDeferred<PluginStateEntry<ThreadBindingRecord>[]>();
  const entered = createDeferred<void>();
  stores.entries.mockImplementationOnce(() => {
    entered.resolve();
    return ready.promise;
  });
  stores.syncEntries.mockImplementation(() => {
    entered.resolve();
    return [];
  });
  const createManager = discordPlugin.conversationBindings!.createManager!;
  const pending = ["work", "other"].map((accountId) =>
    Promise.resolve(createManager({ cfg: EMPTY_DISCORD_TEST_CONFIG, accountId })),
  );
  try {
    await entered.promise;
    expect(getThreadBindingManager("work")).toBeNull();
    expect(stores.entries).toHaveBeenCalledTimes(1);
  } finally {
    ready.resolve([persistedBinding()]);
    await Promise.all(pending);
  }
  expect(getThreadBindingManager("work")?.getByThreadId("thread-1")).toEqual(
    persistedBinding().value,
  );
  expect(getThreadBindingManager("other")?.listBindings()).toEqual([]);
  expect(stores.openSyncKeyedStore).not.toHaveBeenCalled();
});

it.each(["resolve", "reject"] as const)(
  "keeps newer synchronous initialization and activity when an older async read %ss",
  async (settlement) => {
    const ready = createDeferred<PluginStateEntry<ThreadBindingRecord>[]>();
    stores.entries.mockReturnValueOnce(ready.promise);
    const loading = ensureBindingsLoadedAsync();
    const current = persistedBinding("agent:main:subagent:replacement");
    let manager: ThreadBindingManager | undefined;
    try {
      stores.syncEntries.mockReturnValueOnce([current]);
      ensureBindingsLoaded();
      manager = await createTestManager();
      await manager.touchThread({ threadId: "thread-1", at: 200, persist: false });
    } finally {
      if (settlement === "resolve") {
        ready.resolve([persistedBinding()]);
      } else {
        ready.reject(new Error("older read failed"));
      }
      await loading;
    }
    expect(manager?.getByThreadId("thread-1")).toEqual({ ...current.value, lastActivityAt: 200 });
  },
);

it("keeps an in-memory fallback after a failed write", async () => {
  stores.register.mockRejectedValueOnce(new Error("persistence failed"));
  const manager = await persistentManager([persistedBinding()]);
  await manager.bindTarget(replacementTarget);
  expect(manager.getByThreadId("thread-1")).toMatchObject({
    targetSessionKey: replacementTarget.targetSessionKey,
  });
  expect(stores.openSyncKeyedStore).not.toHaveBeenCalled();
});

it.each(["async", "sync"] as const)(
  "routes nothing until an account start can read the saved bindings (first read: %s)",
  async (first) => {
    const saved = persistedBinding();
    installCanonicalRows([saved]);
    if (first === "sync") {
      stores.syncEntries.mockImplementationOnce(() => {
        throw new Error("state unavailable");
      });
      ensureBindingsLoaded();
    }
    stores.entries.mockRejectedValueOnce(new Error("state unavailable"));
    await expect(persistentManager()).rejects.toThrow(
      "Discord can't read its saved conversation routes",
    );
    expect(getThreadBindingManager("work")).toBeNull();
    const manager = await persistentManager();
    expect(manager.listBindings()).toEqual([saved.value]);
  },
);

it.each(["bindingId", "targetSessionKey"] as const)(
  "keeps a binding whose queued removal by %s was revoked",
  async (by) => {
    const saved = persistedBinding();
    const rows = installCanonicalRows([saved]);
    const manager = await persistentManager();
    const { entered, finish } = pauseNextWrite(rows);
    const touching = manager.touchThread({ threadId: "thread-1", at: 200 });
    await entered.promise;
    let current = true;
    const removal = getSessionBindingService().unbind({
      [by]: by === "bindingId" ? saved.key : saved.value.targetSessionKey,
      scope: bindingScope,
      reason: "manual",
      assertCurrent: () => {
        if (!current) {
          throw new Error("Command revoked");
        }
      },
    });
    const refused = expect(removal).rejects.toThrow("Command revoked");
    current = false;
    finish.resolve();
    await touching;
    await refused;
    const kept = { ...saved.value, lastActivityAt: 200 };
    expect([rows.get(saved.key), manager.getByThreadId("thread-1")]).toEqual([kept, kept]);
  },
);

describe("when the caller requires a saved binding", () => {
  const dm = { threadId: "user:1", channelId: "user:1", targetKind: "session" } as const;
  const conversation = { ...bindingScope, conversationId: dm.threadId };
  const change = {
    bind: () =>
      getSessionBindingService().bind({
        targetSessionKey: "agent:main:private:new",
        targetKind: "session",
        placement: "current",
        conversation,
        requireDurable: true,
      }),
    unbindId: () =>
      getSessionBindingService().unbind({
        bindingId: `work:${dm.threadId}`,
        scope: bindingScope,
        reason: "manual",
        requireDurable: true,
      }),
    unbindSession: () =>
      getSessionBindingService().unbind({
        targetSessionKey: "agent:main:focus",
        scope: bindingScope,
        reason: "manual",
        requireDurable: true,
      }),
  };

  it.each(["bind", "unbindId", "unbindSession"] as const)(
    "changes nothing on %s while the store refuses or cannot confirm it, then saves the retry",
    async (operation) => {
      const saved = persistedBinding("agent:main:focus", dm);
      const rows = installCanonicalRows([saved]);
      const manager = await persistentManager();
      const write = operation === "bind" ? stores.register : stores.delete;
      const unchanged = () =>
        expect([rows.get(saved.key), manager.getByThreadId(dm.threadId)]).toEqual([
          saved.value,
          saved.value,
        ]);

      write.mockRejectedValueOnce(new Error("store refused"));
      await expect(change[operation]()).rejects.toThrow("store refused");
      unchanged();
      write.mockRejectedValueOnce(new SqliteWorkerError("worker lost", "outcome-unknown"));
      await expect(change[operation]()).rejects.toSatisfy(hasSqliteWorkerOutcomeUnknown);
      unchanged();

      await change[operation]();
      const target = operation === "bind" ? "agent:main:private:new" : undefined;
      expect([
        rows.get(saved.key)?.targetSessionKey,
        manager.getByThreadId(dm.threadId)?.targetSessionKey,
      ]).toEqual([target, target]);
    },
  );

  it.each(["bind", "unbindId", "unbindSession"] as const)(
    "saves %s and later changes once the store recovers from an earlier failure",
    async (operation) => {
      const saved = persistedBinding("agent:main:focus", dm);
      const other = persistedBinding("agent:main:other", { threadId: "thread-2" });
      const rows = installCanonicalRows([saved, other]);
      const manager = await persistentManager();
      stores.register.mockRejectedValueOnce(new Error("store refused"));
      await manager.touchThread({ threadId: "thread-2", at: 200 });
      expect(rows.get(other.key)).toEqual(other.value);

      const write = operation === "bind" ? stores.register : stores.delete;
      write.mockRejectedValueOnce(new Error("still refused"));
      await expect(change[operation]()).rejects.toThrow("still refused");
      expect([rows.get(saved.key), manager.getByThreadId(dm.threadId)]).toEqual([
        saved.value,
        saved.value,
      ]);

      await change[operation]();
      const target = operation === "bind" ? "agent:main:private:new" : undefined;
      expect([
        rows.get(saved.key)?.targetSessionKey,
        manager.getByThreadId(dm.threadId)?.targetSessionKey,
      ]).toEqual([target, target]);
      await manager.bindTarget({ ...replacementTarget, threadId: "thread-2" });
      expect(rows.get(other.key)?.targetSessionKey).toBe(replacementTarget.targetSessionKey);
    },
  );
});

it.each([0, 1])(
  "reports an unconfirmed removal as unconfirmed when the caller also loses access (other bindings: %s)",
  async (others) => {
    const saved = persistedBinding();
    installCanonicalRows([
      saved,
      ...(others ? [persistedBinding("agent:main:subagent:other", { threadId: "thread-2" })] : []),
    ]);
    await persistentManager();
    let current = true;
    stores.delete.mockImplementationOnce(async () => {
      current = false;
      throw new SqliteWorkerError("worker lost", "outcome-unknown");
    });
    const removal = getSessionBindingService().unbind({
      bindingId: saved.key,
      scope: bindingScope,
      reason: "manual",
      assertCurrent: () => {
        if (!current) {
          throw new Error("Command revoked");
        }
      },
    });
    await expect(removal).rejects.toSatisfy(hasSqliteWorkerOutcomeUnknown);
  },
);

it("does not turn revoked bind authority into an in-memory fallback", async () => {
  const manager = await persistentManager([persistedBinding()]);
  const { entered, finish } = pauseNextWrite();
  let current = true;
  const binding = manager.bindTarget({
    ...replacementTarget,
    assertCurrent: () => {
      if (!current) {
        throw new Error("binding authority revoked");
      }
    },
  });
  const outcome = expect(binding).rejects.toThrow("binding authority revoked");
  await entered.promise;
  current = false;
  finish.resolve();
  await outcome;
  expect(manager.getByThreadId("thread-1")).toEqual(persistedBinding().value);
});

it.each([
  "committed-intro-unbind",
  "committed-intro-touch",
  "stopping-unbind",
  "queued-unbind",
  "queued-age",
] as const)("settles real SQLite compatibility at %s", async (boundary) => {
  await withOpenClawTestState({ label: "discord-binding-commit-order" }, async () => {
    const entered = createDeferred<void>();
    const finish = createDeferred<void>();
    const pause = async () => {
      entered.resolve();
      await finish.promise;
    };
    const introOperation = boundary.startsWith("committed-intro-");
    const webhookSend = introOperation
      ? vi
          .spyOn(discordSend, "sendWebhookMessageDiscord")
          .mockRejectedValue(new Error("Synthetic transport boundary"))
      : undefined;
    const botSend = introOperation
      ? vi
          .spyOn(discordSend, "sendMessageDiscord")
          .mockRejectedValue(new Error("Unexpected bot intro"))
      : undefined;
    const queuedOperation = boundary.startsWith("queued-");
    const removes = boundary === "committed-intro-unbind" || boundary === "queued-unbind";
    stores.openKeyedStoreV2.mockImplementation((options) => {
      const store = createPluginStateKeyedStoreV2ForTests<ThreadBindingRecord>("discord", options, {
        assertCurrent() {},
      });
      return {
        ...store,
        register: async (...args: Parameters<typeof store.register>) => {
          if (boundary === "stopping-unbind") {
            await pause();
          }
          await store.register(...args);
          if (queuedOperation || introOperation) {
            await pause();
          }
        },
      };
    });
    stores.openSyncKeyedStore.mockImplementation(nativeStore);
    const saved = persistedBinding();
    const originalTarget = { targetSessionKey: saved.value.targetSessionKey };
    const bindingTarget = introOperation
      ? saved.value.targetSessionKey
      : "agent:main:subagent:replacement";
    const store = nativeStore();
    store.register(saved.key, saved.value);
    const manager = await persistentManager();
    const notify = vi.spyOn(manager, "notifyUnbound").mockImplementation(() => {});
    const mutation = manager.bindTarget({
      ...replacementTarget,
      targetSessionKey: bindingTarget,
      ...(introOperation ? { introText: "Binding ready" } : {}),
    });
    const outcome = expect(mutation).resolves.toMatchObject({ targetSessionKey: bindingTarget });
    let stopping: Promise<void> | undefined;
    let followup: Promise<unknown[]> | undefined;
    const followupFailure = vi.fn(() => []);
    try {
      await entered.promise;
      expect(store.lookup(saved.key)?.targetSessionKey).toBe(
        boundary === "stopping-unbind" ? saved.value.targetSessionKey : bindingTarget,
      );
      if (boundary === "committed-intro-unbind") {
        expect(unbind({ ...originalTarget, sendFarewell: false })).toHaveLength(1);
        expect([store.lookup(saved.key), manager.getByThreadId("thread-1")]).toEqual([
          undefined,
          undefined,
        ]);
      } else if (boundary === "stopping-unbind") {
        stopping = manager.stop();
        expect(() => unbind(originalTarget)).toThrow("manager is stopping");
        expect(store.lookup(saved.key)).toEqual(saved.value);
      } else if (queuedOperation) {
        const params = { targetSessionKey: bindingTarget, accountId: "work" };
        followup =
          boundary === "queued-unbind"
            ? unbindAsync({ ...params, sendFarewell: false })
            : discordPlugin.conversationBindings!.setMaxAgeBySessionKeyAsync!({
                ...params,
                maxAgeMs: 1000,
              });
        followup = followup.catch(followupFailure);
      } else {
        const at = Date.now() + 1;
        getSessionBindingService().touch(saved.key, at, bindingScope);
        expectStoredField(store, manager, "lastActivityAt", at);
      }
      if (queuedOperation) {
        const stopped = vi.fn();
        stopping = manager.stop().then(stopped);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        expect(stopped).not.toHaveBeenCalled();
      }
      finish.resolve();
      await outcome;
      await stopping;
      if (followup) {
        const changed = await followup;
        expect(followupFailure).not.toHaveBeenCalled();
        expect(changed).toHaveLength(1);
        if (boundary === "queued-age") {
          expectStoredField(store, manager, "maxAgeMs", 1000);
        }
      }
      const expectedTarget = removes ? undefined : bindingTarget;
      expectStoredField(store, manager, "targetSessionKey", expectedTarget);
      expect(notify).toHaveBeenCalledTimes(removes ? 1 : 0);
      if (introOperation) {
        expect(webhookSend).toHaveBeenCalledTimes(boundary === "committed-intro-touch" ? 1 : 0);
        expect(botSend).not.toHaveBeenCalled();
      }
    } finally {
      finish.resolve();
      await Promise.allSettled([outcome, stopping]);
      await resetThreadBindingsForTests();
      resetPluginStateStoreForTests();
      webhookSend?.mockRestore();
      botSend?.mockRestore();
    }
  });
});

it.each([false, true])("preflights selected stopping owners (matching=%s)", async (matching) => {
  const saved = persistedBinding();
  const other = persistedBinding(
    matching ? saved.value.targetSessionKey : "agent:other:subagent:child",
    { accountId: "other", threadId: "thread-2" },
  );
  const blocker = persistedBinding("agent:main:subagent:blocker", { threadId: "thread-3" });
  const rows = installCanonicalRows([saved, other, blocker]);
  const manager = await persistentManager();
  const otherManager = await createTestManager({ accountId: "other" });
  const { entered, finish } = pauseNextWrite(rows);
  const touching = manager.touchThread({ threadId: "thread-3", at: 200 });
  await entered.promise;
  const stopping = otherManager.stop();
  const setting = discordPlugin.conversationBindings!.setIdleTimeoutBySessionKeyAsync!({
    targetSessionKey: saved.value.targetSessionKey,
    idleTimeoutMs: 500,
  });
  const outcome = matching
    ? expect(setting).rejects.toThrow("stopping")
    : expect(setting).resolves.toHaveLength(1);
  try {
    finish.resolve();
    await Promise.all([touching, stopping, outcome]);
    expect(rows.get(saved.key)?.idleTimeoutMs).toBe(matching ? undefined : 500);
    expect(manager.getByThreadId("thread-1")?.idleTimeoutMs).toBe(matching ? undefined : 500);
    expect(rows.get(other.key)?.idleTimeoutMs).toBeUndefined();
  } finally {
    finish.resolve();
    await Promise.allSettled([touching, stopping, setting]);
  }
});

it("keeps activity in memory after a real native read-only failure", async () => {
  await withOpenClawTestState({ label: "discord-binding-native-readonly" }, async () => {
    stores.openKeyedStoreV2.mockImplementation((options) =>
      createPluginStateKeyedStoreV2ForTests<ThreadBindingRecord>("discord", options, {
        assertCurrent() {},
      }),
    );
    stores.openSyncKeyedStore.mockImplementation(nativeStore);
    const saved = persistedBinding();
    const store = nativeStore();
    store.register(saved.key, saved.value);
    const manager = await persistentManager();
    const database = openOpenClawStateDatabase();
    try {
      database.db.exec("PRAGMA query_only = ON");
      getSessionBindingService().touch(saved.key, 200, bindingScope);
      expect(manager.getByThreadId("thread-1")?.lastActivityAt).toBe(200);
      expect(store.lookup(saved.key)?.lastActivityAt).toBe(100);
    } finally {
      database.db.exec("PRAGMA query_only = OFF");
      await manager.stop();
    }
    expectStoredField(store, manager, "targetSessionKey", saved.value.targetSessionKey);
    await resetThreadBindingsForTests();
    resetPluginStateStoreForTests();
  });
});

it("keeps generic synchronous lifecycle setters synchronous", async () => {
  const saved = persistedBinding();
  const rows = installCanonicalRows([saved]);
  await persistentManager();
  const support = discordPlugin.conversationBindings!;
  const target = { targetSessionKey: saved.value.targetSessionKey, accountId: "work" };
  expect(
    Array.isArray(support.setIdleTimeoutBySessionKey!({ ...target, idleTimeoutMs: 500 })),
  ).toBe(true);
  expect(rows.get(saved.key)?.idleTimeoutMs).toBe(500);
  expect(Array.isArray(support.setMaxAgeBySessionKey!({ ...target, maxAgeMs: 1000 }))).toBe(true);
  expect(rows.get(saved.key)).toMatchObject({ idleTimeoutMs: 500, maxAgeMs: 1000 });
  expect(stores.register).not.toHaveBeenCalled();
});
