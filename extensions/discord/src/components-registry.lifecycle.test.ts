import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import {
  openOpenClawStateDatabase,
  resetPluginStateStoreForTests,
} from "openclaw/plugin-sdk/plugin-state-test-runtime";
import {
  createPluginRecord,
  createPluginRegistry,
  createPluginRuntimeMock,
  disposePluginRegistryInstances,
  type PluginRuntime,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { createOpenClawTestState } from "openclaw/plugin-sdk/test-state";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import {
  discordComponentRegistryState as projection,
  getDiscordComponentRegistryPersistenceState,
  type PersistedDiscordRegistryEntry,
} from "./components-registry-state.js";
import {
  registerDiscordComponentEntries,
  resolveDiscordComponentEntryWithPersistence as resolveComponent,
  resolveDiscordModalEntryWithPersistence as resolveModal,
} from "./components-registry.js";
import { clearDiscordComponentEntriesForTest } from "./components-registry.test-support.js";
import type { DiscordComponentEntry, DiscordModalEntry } from "./components.js";
import { setDiscordRuntime } from "./runtime.js";

afterEach(clearDiscordComponentEntriesForTest);

const button = (
  id: string,
  options: Partial<DiscordComponentEntry> = {},
): DiscordComponentEntry => ({ id, kind: "button", label: id, ...options });
const modal = (id: string): DiscordModalEntry => ({ id, title: id, fields: [] });
const register = (id: string) =>
  registerDiscordComponentEntries({ entries: [button(id)], modals: [modal(id)] });
const readBoth = (id: string) =>
  Promise.all([resolveComponent({ id, consume: false }), resolveModal({ id, consume: false })]);
const unexpectedConversationBinding = (): never => {
  throw new Error("Unexpected conversation-binding request");
};

function writeLegacyProjection(id: string, expiresAt = Date.now() + 60_000) {
  projection.componentEntries.set(id, { ...button(id), expiresAt });
  projection.modalEntries.set(id, { ...modal(id), expiresAt });
}

function clearProjection() {
  projection.componentEntries.clear();
  projection.modalEntries.clear();
}

async function fixture() {
  clearDiscordComponentEntriesForTest();
  const state = await createOpenClawTestState({
    layout: "state-only",
    prefix: "discord-component-lifecycle-",
  });
  onTestFinished(() => state.cleanup());
  resetPluginStateStoreForTests();
  onTestFinished(() => resetPluginStateStoreForTests());
  const entered = createDeferred<void>();
  const release = createDeferred<void>();
  let gated = false;
  const errors: unknown[] = [];
  let staleStore: PluginStateKeyedStore<PersistedDiscordRegistryEntry<DiscordComponentEntry>>;

  function instance(gate = false) {
    const builder = createPluginRegistry({
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      runtime: createPluginRuntimeMock(),
      activateGlobalSideEffects: false,
    });
    const record = createPluginRecord({ id: "discord", origin: "bundled" });
    builder.registry.plugins.push(record);
    const api = builder.createApi(record, { config: {}, registrationMode: "full" });
    const runtimeState = api.runtime.state;
    const gatedState: PluginRuntime["state"] = {
      ...runtimeState,
      openKeyedStore: <T>(options: Parameters<PluginRuntime["state"]["openKeyedStore"]>[0]) => {
        const store = runtimeState.openKeyedStore<T>(options);
        if (gate && options.namespace === "discord.components") {
          staleStore = store as PluginStateKeyedStore<
            PersistedDiscordRegistryEntry<DiscordComponentEntry>
          >;
          const persist = store.register.bind(store);
          vi.spyOn(store, "register").mockImplementation(async (...args) => {
            if (gated) {
              gated = false;
              entered.resolve();
              await release.promise;
            }
            try {
              return await persist(...args);
            } catch (error) {
              errors.push(error);
              throw error;
            }
          });
        }
        return store;
      },
    };
    const runtime = new Proxy(api.runtime, {
      get: (target, key) => (key === "state" ? gatedState : Reflect.get(target, key, target)),
    });
    let operation: () => Promise<unknown> = async () => undefined;
    api.registerCommand({
      name: "registry-lifecycle-fixture",
      description: "Exercise the Discord registry owner",
      handler: async () => {
        setDiscordRuntime(runtime);
        await operation();
        return { text: "done" };
      },
    });
    const command = builder.registry.commands[0]?.command;
    if (!command) {
      throw new Error("Discord fixture command was not registered");
    }
    const dispose = () => disposePluginRegistryInstances(builder.registry);
    onTestFinished(async () => {
      await dispose();
    });
    return {
      dispose,
      async run<T>(run: () => Promise<T>): Promise<T> {
        let result: T | undefined;
        operation = async () => (result = await run());
        await command.handler({
          channel: "discord",
          isAuthorizedSender: true,
          commandBody: "registry-lifecycle-fixture",
          config: {},
          requestConversationBinding: unexpectedConversationBinding,
          detachConversationBinding: unexpectedConversationBinding,
          getCurrentConversationBinding: unexpectedConversationBinding,
        });
        return result as T;
      },
    };
  }
  return {
    state,
    instance,
    errors,
    entered: entered.promise,
    release: () => release.resolve(),
    arm: () => {
      gated = true;
    },
    staleWrite: () =>
      staleStore.register("stale-direct", { version: 1, entry: button("stale-direct") }),
  };
}

it("persists both registry families after the Discord instance is replaced", async () => {
  const f = await fixture();
  const a = f.instance(true);
  await a.run(() => register("before"));
  expect(f.errors).toEqual([]);
  clearProjection();
  expect(await a.run(() => resolveComponent({ id: "before", consume: false }))).toMatchObject({
    id: "before",
  });
  await a.dispose();
  const b = f.instance();
  await expect(f.staleWrite()).rejects.toThrow(/no longer active|reloaded or disabled/);
  await b.run(() => register("after"));
  clearProjection();
  expect(await b.run(() => readBoth("before"))).toMatchObject([{ id: "before" }, { id: "before" }]);
  expect(await b.run(() => readBoth("after"))).toMatchObject([{ id: "after" }, { id: "after" }]);
  expect(await b.run(() => readBoth("stale-direct"))).toEqual([null, null]);
});

it("preserves raw live-package entries through reads, pruning, and replacement", async () => {
  const f = await fixture();
  const a = f.instance();
  await a.run(() => register("legacy"));
  writeLegacyProjection("legacy");
  writeLegacyProjection("expired", 1);
  await a.dispose();
  const b = f.instance();
  expect(await b.run(() => readBoth("legacy"))).toMatchObject([{ id: "legacy" }, { id: "legacy" }]);
  await b.run(() => register("unrelated"));
  expect(projection.componentEntries.has("expired")).toBe(false);
  expect(projection.modalEntries.has("expired")).toBe(false);
  expect(await b.run(() => resolveComponent({ id: "legacy" }))).toMatchObject({ id: "legacy" });
  expect(await b.run(() => resolveModal({ id: "legacy" }))).toMatchObject({ id: "legacy" });
  await b.dispose();
  clearProjection();
  const c = f.instance();
  expect(await c.run(() => readBoth("legacy"))).toEqual([null, null]);
  expect(await c.run(() => readBoth("unrelated"))).toMatchObject([
    { id: "unrelated" },
    { id: "unrelated" },
  ]);
});

it("does not give an old writer's replacement a previous object's memory-only status", async () => {
  const f = await fixture();
  const a = f.instance();
  await a.run(async () => {
    getDiscordComponentRegistryPersistenceState().persistentRegistryDisabled = true;
    await register("reused");
  });
  await a.dispose();
  const b = f.instance();
  await b.run(async () => {
    await register("seed");
    const state = getDiscordComponentRegistryPersistenceState();
    await state.persistentComponentStore?.register("reused", {
      version: 1,
      entry: button("reused"),
    });
    await state.persistentModalStore?.register("reused", {
      version: 1,
      entry: modal("reused"),
    });
  });
  writeLegacyProjection("reused");
  expect(await b.run(() => resolveComponent({ id: "reused" }))).toMatchObject({ id: "reused" });
  expect(await b.run(() => resolveModal({ id: "reused" }))).toMatchObject({ id: "reused" });
  clearProjection();
  expect(await b.run(() => readBoth("reused"))).toEqual([null, null]);
});

it("keeps a late retired-owner failure from disabling its replacement", async () => {
  const f = await fixture();
  const a = f.instance(true);
  await a.run(() => register("before"));
  expect(f.errors).toEqual([]);
  f.arm();
  let pending: Promise<void> | undefined;
  onTestFinished(async () => {
    f.release();
    await pending;
  });
  await a.run(async () => {
    pending = registerDiscordComponentEntries({ entries: [button("late")], modals: [] });
  });
  await f.entered;
  await a.dispose();
  const b = f.instance();
  const replacement = await b.run(async () => getDiscordComponentRegistryPersistenceState());
  expect(replacement.persistentRegistryDisabled).toBe(false);
  f.release();
  await pending;
  expect(f.errors).toEqual([
    expect.objectContaining({
      message: expect.stringMatching(/no longer active|reloaded or disabled/),
    }),
  ]);
  expect(replacement.persistentRegistryDisabled).toBe(false);
  await b.run(() => register("after-late"));
  clearProjection();
  expect(await b.run(() => readBoth("after-late"))).toMatchObject([
    { id: "after-late" },
    { id: "after-late" },
  ]);
  expect(await b.run(() => readBoth("late"))).toEqual([null, null]);
});

it("delivers a persisted modal only once across a failed delete and replacement", async () => {
  const f = await fixture();
  const a = f.instance();
  await a.run(() =>
    registerDiscordComponentEntries({ entries: [], modals: [modal("once"), modal("other")] }),
  );
  const { db } = openOpenClawStateDatabase({ env: f.state.env });
  db.exec(`CREATE TRIGGER reject_discord_modal_delete
    BEFORE DELETE ON plugin_state_entries
    WHEN OLD.plugin_id = 'discord' AND OLD.namespace = 'discord.modals'
    BEGIN SELECT RAISE(ABORT, 'modal delete unavailable'); END`);
  let first: DiscordModalEntry | null;
  let other: DiscordModalEntry | null;
  try {
    first = await a.run(() => resolveModal({ id: "once" }));
    other = await a.run(() => resolveModal({ id: "other" }));
  } finally {
    db.exec("DROP TRIGGER reject_discord_modal_delete");
  }
  await a.dispose();
  const b = f.instance();
  const second = await b.run(() => resolveModal({ id: "once" }));
  expect([first, second].filter(Boolean)).toHaveLength(1);
  expect(first).toBeNull();
  expect(other).toBeNull();
  expect(second).toMatchObject({ id: "once" });
  expect(await b.run(() => resolveModal({ id: "once" }))).toBeNull();
  expect(await b.run(() => resolveModal({ id: "other" }))).toMatchObject({ id: "other" });
});

it.each([false, true])(
  "delivers a component group once after failed cleanup and replacement (memory=%s)",
  async (inMemory) => {
    const f = await fixture();
    const a = f.instance();
    const entries = [
      button("single"),
      ...["confirm", "cancel"].map((id) =>
        button(id, {
          consumptionGroupId: "choice",
          consumptionGroupEntryIds: ["confirm", "cancel"],
        }),
      ),
    ];
    await a.run(() => registerDiscordComponentEntries({ entries, modals: [] }));
    if (!inMemory) {
      clearProjection();
    }
    const { db } = openOpenClawStateDatabase({ env: f.state.env });
    db.exec(`CREATE TRIGGER reject_discord_component_delete
      BEFORE DELETE ON plugin_state_entries
      WHEN OLD.plugin_id = 'discord' AND OLD.namespace = 'discord.components'
        AND OLD.entry_key IN ('single', 'cancel')
      BEGIN SELECT RAISE(ABORT, 'component delete unavailable'); END`);
    let first: DiscordComponentEntry | null;
    let single: DiscordComponentEntry | null;
    try {
      first = await a.run(() => resolveComponent({ id: "confirm" }));
      single = await a.run(() => resolveComponent({ id: "single" }));
    } finally {
      db.exec("DROP TRIGGER reject_discord_component_delete");
    }
    expect(await a.run(() => resolveComponent({ id: "confirm", consume: false }))).toMatchObject({
      id: "confirm",
    });
    await a.dispose();
    const b = f.instance();
    const second = await b.run(() => resolveComponent({ id: "cancel" }));
    const nextSingle = await b.run(() => resolveComponent({ id: "single" }));
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect([single, nextSingle].filter(Boolean)).toHaveLength(1);
    expect(first).toBeNull();
    expect(single).toBeNull();
    expect(second).toMatchObject({ id: "cancel" });
    expect(nextSingle).toMatchObject({ id: "single" });
    expect(await b.run(() => resolveComponent({ id: "confirm" }))).toBeNull();
  },
);

it("keeps confirmed memory-only registrations usable after a durable write fails", async () => {
  const f = await fixture();
  const a = f.instance();
  await a.run(() => register("seed"));
  const original = {
    allowedUsers: ["original-user"],
    callbackData: "original-callback",
    sessionKey: "original-session",
  };
  const replacement = {
    allowedUsers: ["replacement-user"],
    callbackData: "replacement-callback",
    sessionKey: "replacement-session",
  };
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: [button("reused", original)],
      modals: [{ ...modal("reused"), ...original }],
    }),
  );
  const { db } = openOpenClawStateDatabase({ env: f.state.env });
  db.exec(`CREATE TRIGGER reject_discord_registry_insert
    BEFORE INSERT ON plugin_state_entries
    WHEN NEW.plugin_id = 'discord'
      AND NEW.namespace IN ('discord.components', 'discord.modals')
    BEGIN SELECT RAISE(ABORT, 'registry registration unavailable'); END`);
  try {
    await a.run(() =>
      registerDiscordComponentEntries({
        entries: [button("reused", replacement)],
        modals: [modal("failed"), { ...modal("reused"), ...replacement }],
      }),
    );
  } finally {
    db.exec("DROP TRIGGER reject_discord_registry_insert");
  }
  expect(await a.run(() => readBoth("reused"))).toMatchObject([original, original]);
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: [button("reused", replacement)],
      modals: [{ ...modal("reused"), ...replacement }],
    }),
  );
  expect(await a.run(() => readBoth("reused"))).toMatchObject([original, original]);
  const ids = ["memory-only", "memory-sibling"];
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: ids.map((id) =>
        button(id, {
          consumptionGroupId: "memory-choice",
          consumptionGroupEntryIds: ids,
        }),
      ),
      modals: [modal("memory-only")],
    }),
  );
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: [],
      modals: [{ ...modal("memory-only"), title: "updated-memory-only" }],
    }),
  );
  expect(
    await a.run(() =>
      Promise.all([resolveComponent({ id: "reused" }), resolveModal({ id: "reused" })]),
    ),
  ).toMatchObject([original, original]);
  expect(await a.run(() => readBoth("reused"))).toEqual([null, null]);
  expect(await a.run(() => resolveModal({ id: "failed" }))).toMatchObject({ id: "failed" });
  expect(await a.run(() => resolveModal({ id: "failed" }))).toBeNull();
  expect(await a.run(() => resolveModal({ id: "memory-only" }))).toMatchObject({
    id: "memory-only",
    title: "updated-memory-only",
  });
  expect(await a.run(() => resolveComponent({ id: "memory-only" }))).toMatchObject({
    id: "memory-only",
  });
  expect(await a.run(() => resolveComponent({ id: "memory-sibling" }))).toBeNull();
  await a.dispose();
  const b = f.instance();
  expect(await b.run(() => resolveModal({ id: "failed" }))).toBeNull();
  expect(await b.run(() => readBoth("memory-only"))).toEqual([null, null]);
  expect(await b.run(() => readBoth("reused"))).toEqual([null, null]);
});

it("recovers a mixed-persistence group on the same instance without replay", async () => {
  const f = await fixture();
  const a = f.instance();
  await a.run(() => register("unrelated"));
  const { db } = openOpenClawStateDatabase({ env: f.state.env });
  const ids: [string, string] = ["memory-choice", "durable-choice"];
  db.exec(`CREATE TRIGGER reject_discord_mixed_insert
    BEFORE INSERT ON plugin_state_entries
    WHEN NEW.plugin_id = 'discord' AND NEW.namespace = 'discord.components'
      AND NEW.entry_key = 'memory-choice'
    BEGIN SELECT RAISE(ABORT, 'choice registration unavailable'); END`);
  try {
    await a.run(() =>
      registerDiscordComponentEntries({
        entries: ids.map((id) =>
          button(id, { consumptionGroupId: "mixed-choice", consumptionGroupEntryIds: ids }),
        ),
        modals: [],
      }),
    );
  } finally {
    db.exec("DROP TRIGGER reject_discord_mixed_insert");
  }
  const rows = () =>
    db
      .prepare(
        "SELECT entry_key FROM plugin_state_entries WHERE plugin_id = 'discord' AND namespace = 'discord.components' AND entry_key IN ('memory-choice', 'durable-choice') ORDER BY entry_key",
      )
      .all();
  expect(rows()).toEqual([{ entry_key: "durable-choice" }]);
  expect(
    await a.run(
      async () => getDiscordComponentRegistryPersistenceState().persistentRegistryDisabled,
    ),
  ).toBe(true);
  db.exec(`CREATE TRIGGER reject_discord_mixed_delete
    BEFORE DELETE ON plugin_state_entries
    WHEN OLD.plugin_id = 'discord' AND OLD.namespace = 'discord.components'
      AND OLD.entry_key = 'durable-choice'
    BEGIN SELECT RAISE(ABORT, 'choice cleanup unavailable'); END`);
  try {
    expect(await a.run(() => resolveComponent({ id: ids[0] }))).toBeNull();
    expect(rows()).toEqual([{ entry_key: "durable-choice" }]);
    expect(await a.run(() => resolveComponent({ id: ids[0], consume: false }))).toMatchObject({
      id: ids[0],
    });
  } finally {
    db.exec("DROP TRIGGER reject_discord_mixed_delete");
  }
  expect(await a.run(() => Promise.all(ids.map((id) => resolveComponent({ id }))))).toMatchObject([
    { id: ids[0] },
    null,
  ]);
  expect(rows()).toEqual([]);
  expect(await a.run(() => resolveComponent({ id: ids[0] }))).toBeNull();
  await a.dispose();
  clearProjection();
  const b = f.instance();
  expect(await b.run(() => Promise.all(ids.map((id) => resolveComponent({ id }))))).toEqual([
    null,
    null,
  ]);
  expect(await b.run(() => readBoth("unrelated"))).toMatchObject([
    { id: "unrelated" },
    { id: "unrelated" },
  ]);
});

it("recovers later live actions after a transient persistence failure", async () => {
  const f = await fixture();
  const a = f.instance();
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: [button("other-component")],
      modals: [modal("failed"), modal("other-modal")],
    }),
  );
  const { db } = openOpenClawStateDatabase({ env: f.state.env });
  db.exec(`CREATE TRIGGER reject_one_discord_modal_delete
    BEFORE DELETE ON plugin_state_entries
    WHEN OLD.plugin_id = 'discord' AND OLD.namespace = 'discord.modals'
      AND OLD.entry_key = 'failed'
    BEGIN SELECT RAISE(ABORT, 'modal delete unavailable'); END`);
  try {
    expect(await a.run(() => resolveModal({ id: "failed" }))).toBeNull();
  } finally {
    db.exec("DROP TRIGGER reject_one_discord_modal_delete");
  }
  expect(await a.run(() => resolveComponent({ id: "other-component" }))).toMatchObject({
    id: "other-component",
  });
  expect(await a.run(() => resolveModal({ id: "other-modal" }))).toMatchObject({
    id: "other-modal",
  });
  expect(await a.run(() => resolveModal({ id: "failed" }))).toMatchObject({ id: "failed" });
  expect(await a.run(() => resolveComponent({ id: "other-component" }))).toBeNull();
  expect(await a.run(() => resolveModal({ id: "other-modal" }))).toBeNull();
  expect(await a.run(() => resolveModal({ id: "failed" }))).toBeNull();
  await a.dispose();
  clearProjection();
  const b = f.instance();
  expect(await b.run(() => resolveComponent({ id: "other-component" }))).toBeNull();
  expect(await b.run(() => resolveModal({ id: "other-modal" }))).toBeNull();
  expect(await b.run(() => resolveModal({ id: "failed" }))).toBeNull();
});

it("delivers live callbacks once after their SQLite backups are evicted", async () => {
  const f = await fixture();
  const a = f.instance();
  const ids = ["evicted", "sibling"];
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: [
        button("evicted", {
          consumptionGroupId: "choice",
          consumptionGroupEntryIds: ids,
        }),
      ],
      modals: [modal("evicted")],
    }),
  );
  await a.run(() =>
    registerDiscordComponentEntries({
      entries: [
        button("sibling", {
          consumptionGroupId: "choice",
          consumptionGroupEntryIds: ids,
        }),
        ...Array.from({ length: 499 }, (_, i) => button(`filler-${i}`)),
      ],
      modals: Array.from({ length: 500 }, (_, i) => modal(`filler-${i}`)),
    }),
  );
  const { db } = openOpenClawStateDatabase({ env: f.state.env });
  expect(
    db
      .prepare(
        "SELECT namespace, COUNT(*) AS count FROM plugin_state_entries WHERE plugin_id = 'discord' GROUP BY namespace ORDER BY namespace",
      )
      .all(),
  ).toEqual([
    { namespace: "discord.components", count: 500 },
    { namespace: "discord.modals", count: 500 },
  ]);
  const durable = await a.run(async () => getDiscordComponentRegistryPersistenceState());
  expect(await durable.persistentComponentStore?.lookup("evicted")).toBeUndefined();
  expect(await durable.persistentModalStore?.lookup("evicted")).toBeUndefined();
  expect(await durable.persistentComponentStore?.lookup("sibling")).toMatchObject({
    entry: { id: "sibling" },
  });
  expect(await a.run(() => readBoth("evicted"))).toMatchObject([
    { id: "evicted" },
    { id: "evicted" },
  ]);
  db.exec(`CREATE TRIGGER reject_discord_evicted_sibling_delete
    BEFORE DELETE ON plugin_state_entries
    WHEN OLD.plugin_id = 'discord' AND OLD.namespace = 'discord.components'
      AND OLD.entry_key = 'sibling'
    BEGIN SELECT RAISE(ABORT, 'sibling delete unavailable'); END`);
  try {
    expect(await a.run(() => resolveComponent({ id: "evicted" }))).toBeNull();
    expect(await a.run(() => resolveComponent({ id: "evicted", consume: false }))).toMatchObject({
      id: "evicted",
    });
  } finally {
    db.exec("DROP TRIGGER reject_discord_evicted_sibling_delete");
  }
  const results = await a.run(() =>
    Promise.all([
      resolveComponent({ id: "evicted" }),
      resolveComponent({ id: "sibling" }),
      resolveModal({ id: "evicted" }),
      resolveModal({ id: "evicted" }),
    ]),
  );
  expect(results).toMatchObject([{ id: "evicted" }, null, { id: "evicted" }, null]);
  expect(await durable.persistentComponentStore?.lookup("sibling")).toBeUndefined();
  await a.dispose();
  clearProjection();
  const b = f.instance();
  expect(await b.run(() => readBoth("evicted"))).toEqual([null, null]);
  expect(await b.run(() => resolveComponent({ id: "sibling" }))).toBeNull();
  expect(await b.run(() => readBoth("filler-498"))).toMatchObject([
    { id: "filler-498" },
    { id: "filler-498" },
  ]);
});
