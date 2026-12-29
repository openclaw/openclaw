import assert from "node:assert/strict";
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
import { withOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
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

function installSQLiteStore(when: "before" | "after", pause: () => Promise<void>) {
  stores.openKeyedStoreV2.mockImplementation((options) => {
    const store = createPluginStateKeyedStoreV2ForTests<ThreadBindingRecord>("discord", options, {
      assertCurrent() {},
    });
    return {
      ...store,
      register: async (...args: Parameters<typeof store.register>) => {
        if (when === "before") {
          await pause();
        }
        await store.register(...args);
        if (when === "after") {
          await pause();
        }
      },
    };
  });
  stores.openSyncKeyedStore.mockImplementation(nativeStore);
}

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

it.each(["startup", "write"])("keeps an in-memory fallback after failed %s", async (phase) => {
  if (phase === "startup") {
    stores.entries.mockRejectedValueOnce(new Error("state unavailable"));
  } else {
    stores.entries.mockResolvedValue([persistedBinding()]);
    stores.register.mockRejectedValueOnce(new Error("persistence failed"));
  }
  const manager = await persistentManager();
  if (phase === "startup") {
    expect(manager.listBindings()).toEqual([]);
  }
  const targetSessionKey =
    phase === "startup"
      ? persistedBinding().value.targetSessionKey
      : replacementTarget.targetSessionKey;
  await manager.bindTarget({ ...replacementTarget, targetSessionKey });
  expect(manager.getByThreadId("thread-1")).toMatchObject({ targetSessionKey });
  expect(stores.openSyncKeyedStore).not.toHaveBeenCalled();
});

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

it.each([false, true])(
  "keeps inherited SQLite expiry through replacement and reload (auxiliary first=%s)",
  async (auxiliaryFirst) => {
    await withOpenClawTestState({ label: "discord-binding-expiry" }, async () => {
      try {
        installSQLiteStore("after", async () => {});
        const store = nativeStore();
        const old = { idleTimeoutMs: 86_400_000, maxAgeMs: 0 };
        const next = { idleTimeoutMs: 0, maxAgeMs: 3_600_000 };
        const at = Date.now() - 7_200_000;
        const original = persistedBinding(undefined, { boundAt: at, lastActivityAt: at });
        const partial = persistedBinding(undefined, {
          threadId: "partial",
          idleTimeoutMs: 0,
          boundAt: at,
          lastActivityAt: at,
        });
        const sibling = persistedBinding(undefined, { accountId: "personal" });
        for (const row of [original, partial, sibling]) {
          store.register(row.key, row.value);
        }
        const options = { cfg: EMPTY_DISCORD_TEST_CONFIG, accountId: "work", enableSweeper: false };
        const createAuxiliary = () =>
          createThreadBindingManager({ ...options, ...old, persist: false });
        const first = auxiliaryFirst ? await createAuxiliary() : undefined;
        const provider = await createThreadBindingManager(
          { ...options, ...old, persist: true },
          {},
        );
        assert(provider);
        const auxiliary = first ?? (await createAuxiliary());
        const lookup = (conversationId: string) =>
          getSessionBindingService().resolveByConversationAsync({
            ...bindingScope,
            conversationId,
          });
        await expect(lookup("thread-1")).resolves.toMatchObject({
          expiresAt: at + old.idleTimeoutMs,
        });
        await provider.stop();
        const replacement = await createThreadBindingManager(
          { ...options, ...next, persist: true },
          {},
        );
        assert(replacement);
        await expect(lookup("thread-1")).resolves.toMatchObject({
          expiresAt: at + old.idleTimeoutMs,
        });
        expect(store.lookup(original.key)).toEqual({ ...original.value, ...old });
        expect(store.lookup(partial.key)).toEqual({ ...partial.value, maxAgeMs: 0 });
        expect(store.lookup(sibling.key)).toEqual(sibling.value);
        const created = await replacement.bindTarget({
          ...replacementTarget,
          threadId: "thread-2",
        });
        assert(created);
        expect(store.lookup("work:thread-2")).toMatchObject(next);
        await auxiliary.stop();
        await replacement.stop();
        await resetThreadBindingsForTests();
        const reopened = await createThreadBindingManager(
          { ...options, ...next, persist: true },
          {},
        );
        assert(reopened);
        await expect(lookup("thread-1")).resolves.toMatchObject({
          expiresAt: at + old.idleTimeoutMs,
        });
        await expect(lookup("thread-2")).resolves.toMatchObject({
          expiresAt: created.boundAt + next.maxAgeMs,
        });
        await reopened.stop();
      } finally {
        await resetThreadBindingsForTests();
        resetPluginStateStoreForTests();
      }
    });
  },
);

it.each([
  ["before", "touch"],
  ["after", "touch"],
  ["before", "delete"],
  ["after", "delete"],
  ["before", "abort"],
  ["after", "abort"],
] as const)("checks expiry ownership %s SQLite commit during %s", async (when, action) => {
  await withOpenClawTestState({ label: "discord-binding-recheck" }, async () => {
    try {
      const row = persistedBinding();
      const store = nativeStore();
      store.register(row.key, row.value);
      const controller = new AbortController();
      let changed = false;
      installSQLiteStore(when, async () => {
        if (changed) {
          return;
        }
        changed = true;
        if (action === "abort") {
          controller.abort();
        } else if (action === "touch") {
          auxiliary.touchThreadSync({ threadId: "thread-1", at: 300 });
        } else {
          unbind({ targetSessionKey: row.value.targetSessionKey, sendFarewell: false });
        }
      });
      const auxiliary = await persistentManager();
      const current = await createThreadBindingManager(
        {
          cfg: EMPTY_DISCORD_TEST_CONFIG,
          accountId: "work",
          persist: true,
          enableSweeper: false,
          maxAgeMs: 3_600_000,
        },
        { abortSignal: controller.signal },
      );
      expect(changed).toBe(true);
      if (action === "abort") {
        expect(current).toBeUndefined();
        expect(auxiliary.getMaxAgeMs()).toBe(0);
        expect(store.lookup(row.key)?.maxAgeMs).toBe(when === "after" ? 0 : undefined);
      } else {
        assert(current);
        expect(current.getMaxAgeMs()).toBe(3_600_000);
        if (action === "touch") {
          expect(store.lookup(row.key)).toMatchObject({ lastActivityAt: 300, maxAgeMs: 0 });
        } else {
          expect(store.lookup(row.key)).toBeUndefined();
        }
        await current.stop();
      }
      expect(auxiliary.getByThreadId("thread-1")).toEqual(store.lookup(row.key));
      await auxiliary.stop();
    } finally {
      await resetThreadBindingsForTests();
      resetPluginStateStoreForTests();
    }
  });
});

it("keeps routing while an inherited expiry save is deferred across provider stops", async () => {
  await withOpenClawTestState({ label: "discord-expiry-deferred" }, async () => {
    try {
      let writes = 0;
      installSQLiteStore("before", async () => {
        writes++;
        if (writes === 2 || writes === 3) {
          throw new Error("expiry write unavailable");
        }
      });
      const store = nativeStore();
      const at = Date.now() - 7_200_000;
      const ids = ["thread-1", "thread-2"];
      for (const threadId of ids) {
        const row = persistedBinding(undefined, { threadId, boundAt: at, lastActivityAt: at });
        store.register(row.key, row.value);
      }
      const start = (maxAgeMs: number) =>
        createThreadBindingManager(
          {
            cfg: EMPTY_DISCORD_TEST_CONFIG,
            accountId: "work",
            persist: true,
            enableSweeper: false,
            idleTimeoutMs: 0,
            maxAgeMs,
          },
          {},
        );
      const expectBoth = async () => {
        for (const conversationId of ids) {
          await expect(
            getSessionBindingService().resolveByConversationAsync({
              ...bindingScope,
              conversationId,
            }),
          ).resolves.toMatchObject({ targetSessionKey: "agent:main:subagent:child" });
        }
      };
      const original = await start(0);
      assert(original);
      expect(writes).toBe(2);
      expect(ids.filter((id) => store.lookup("work:" + id)?.maxAgeMs === 0)).toHaveLength(1);
      await expectBoth();
      await original.stop();

      const deferred = await start(3_600_000);
      assert(deferred);
      expect(writes).toBe(3);
      expect(deferred.getMaxAgeMs()).toBe(0);
      await expectBoth();
      await expect(
        deferred.bindTarget({ ...replacementTarget, threadId: "during" }),
      ).resolves.toMatchObject({ idleTimeoutMs: 0, maxAgeMs: 0 });
      await deferred.stop();

      const beforeRecovery = writes;
      const recovered = await start(3_600_000);
      assert(recovered);
      expect(writes).toBe(beforeRecovery + 1);
      expect(recovered.getMaxAgeMs()).toBe(3_600_000);
      await expect(
        recovered.bindTarget({ ...replacementTarget, threadId: "after" }),
      ).resolves.toMatchObject({ idleTimeoutMs: 0, maxAgeMs: 3_600_000 });
      for (const id of ids) {
        expect(store.lookup("work:" + id)).toMatchObject({ idleTimeoutMs: 0, maxAgeMs: 0 });
      }
      await recovered.stop();
      await resetThreadBindingsForTests();
      const reopened = await start(3_600_000);
      assert(reopened);
      await expectBoth();
      expect(reopened.getByThreadId("during")?.maxAgeMs).toBe(0);
      expect(reopened.getByThreadId("after")?.maxAgeMs).toBe(3_600_000);
      await reopened.stop();
    } finally {
      await resetThreadBindingsForTests();
      resetPluginStateStoreForTests();
    }
  });
});

it("defers new expiry limits even after a failed best-effort touch", async () => {
  const row = persistedBinding();
  const rows = installCanonicalRows([row]);
  const current = await persistentManager();
  stores.register
    .mockRejectedValueOnce(new Error("touch failed"))
    .mockRejectedValueOnce(new Error("window save failed"));
  await current.touchThread({ threadId: "thread-1", at: 300 });
  const replace = () =>
    createThreadBindingManager(
      {
        cfg: EMPTY_DISCORD_TEST_CONFIG,
        accountId: "work",
        persist: true,
        enableSweeper: false,
        maxAgeMs: 3_600_000,
      },
      {},
    );
  const deferred = await replace();
  assert(deferred);
  expect(deferred.getMaxAgeMs()).toBe(0);
  await deferred.stop();
  expect(current.getMaxAgeMs()).toBe(0);
  expect(current.getByThreadId("thread-1")?.maxAgeMs).toBeUndefined();
  expect(rows.get(row.key)).toEqual(row.value);
  const provider = await replace();
  assert(provider);
  expect(rows.get(row.key)).toMatchObject({ lastActivityAt: 300, maxAgeMs: 0 });
  expect(provider.getMaxAgeMs()).toBe(3_600_000);
  await provider.stop();
  await current.stop();
});

it.each([true, false])(
  "returns the acknowledged touch outcome on retirement (target first=%s)",
  async (targetFirst) => {
    await withOpenClawTestState({ label: "discord-provider-touch" }, async () => {
      const entered = createDeferred<void>();
      const finish = createDeferred<void>();
      let outcome: Promise<void> | undefined;
      try {
        installSQLiteStore("after", async () => {
          entered.resolve();
          await finish.promise;
        });
        const store = nativeStore();
        for (const threadId of ["thread-a", "thread-b"]) {
          const row = persistedBinding(undefined, { threadId, idleTimeoutMs: 0, maxAgeMs: 0 });
          store.register(row.key, row.value);
        }
        const provider = await createThreadBindingManager(
          {
            accountId: "work",
            cfg: EMPTY_DISCORD_TEST_CONFIG,
            persist: true,
            enableSweeper: false,
          },
          {},
        );
        assert(provider);
        const auxiliary = await createTestManager();
        // Use snapshot order. SQLite does not promise insertion order when restoring bindings.
        const selected = provider.listBindings()[targetFirst ? 0 : 1];
        assert(selected);
        const { threadId } = selected;
        const bindingId = "work:" + threadId;
        const touch = getSessionBindingService().touchAsync(bindingId, 200, bindingScope);
        outcome = targetFirst
          ? expect(touch).resolves.toBeUndefined()
          : expect(touch).rejects.toThrow("changed during persistence after 1 acknowledged writes");
        await Promise.race([
          entered.promise,
          outcome.then(() => {
            throw new Error("touch settled before any write was acknowledged");
          }),
        ]);
        await provider.stop();
        finish.resolve();
        await outcome;
        const expected = targetFirst ? 200 : 100;
        expect(store.lookup(bindingId)?.lastActivityAt).toBe(expected);
        expect(auxiliary.getByThreadId(threadId)?.lastActivityAt).toBe(expected);
        await auxiliary.stop();
      } finally {
        finish.resolve();
        await Promise.allSettled([outcome]);
        await resetThreadBindingsForTests();
        resetPluginStateStoreForTests();
      }
    });
  },
);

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
    installSQLiteStore(boundary === "stopping-unbind" ? "before" : "after", pause);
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
