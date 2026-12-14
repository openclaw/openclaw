import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, expect, it, vi } from "vitest";
import { trackPromiseFulfillment as track } from "../../test-support/async-gate.test-support.js";
import {
  discordComponentRegistryState as registry,
  getDiscordComponentRegistryPersistenceState as persistence,
  type DiscordRegistryStore,
} from "./components-registry-state.js";
import {
  registerDiscordComponentEntries,
  resolveDiscordComponentEntryWithPersistence as resolveComponent,
  resolveDiscordModalEntryWithPersistence as resolveModal,
} from "./components-registry.js";
import { clearDiscordComponentEntriesForTest } from "./components-registry.test-support.js";
import type { DiscordComponentEntry, DiscordModalEntry } from "./components.js";

afterEach(() => clearDiscordComponentEntriesForTest());

function button(id: string, options: Partial<DiscordComponentEntry> = {}): DiscordComponentEntry {
  return { id, kind: "button", label: id, ...options };
}
function modal(id: string, options: Partial<DiscordModalEntry> = {}): DiscordModalEntry {
  return { id, title: id, fields: [], ...options };
}

function gate<T = void>() {
  const started = createDeferred<void>();
  const done = createDeferred<T>();
  const wait = () => {
    started.resolve();
    return done.promise;
  };
  return { ...done, started: started.promise, wait };
}

function register(entries: DiscordComponentEntry[], modals: DiscordModalEntry[] = []) {
  return registerDiscordComponentEntries({ entries, modals });
}

it("retires unclicked expired component and modal entries during registration", async () => {
  const now = 1_700_000_000_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const lifetimes = [
      ["expired", now + 1],
      ["live", now + 1_000],
    ] as const;
    await register(
      lifetimes.map(([id, expiresAt]) => button(id, { expiresAt })),
      lifetimes.map(([id, expiresAt]) => modal(id, { expiresAt })),
    );
    clock.mockReturnValue(now + 2);
    await register([button("fresh")], [modal("fresh")]);
    expect([...registry.componentEntries.keys()]).toEqual(["live", "fresh"]);
    expect([...registry.modalEntries.keys()]).toEqual(["live", "fresh"]);
  } finally {
    clock.mockRestore();
  }
});

function store<T extends { id: string }>() {
  const rows = new Map<string, { version: 1; entry: T }>();
  return {
    register: async (id: string, row: { version: 1; entry: T }) => {
      rows.set(id, row);
    },
    lookup: async (id: string) => rows.get(id),
    consume: async (id: string) => {
      const row = rows.get(id);
      rows.delete(id);
      return row;
    },
    delete: async (id: string) => rows.delete(id),
  } satisfies DiscordRegistryStore<T>;
}

function persistentStores() {
  const components = (persistence().persistentComponentStore = store<DiscordComponentEntry>());
  const modals = (persistence().persistentModalStore = store<DiscordModalEntry>());
  return { components, modals };
}

it("waits for both component and modal registration before completing", async () => {
  const { components, modals } = persistentStores();
  const componentDone = gate();
  const modalDone = gate();
  vi.spyOn(components, "register").mockImplementation(componentDone.wait);
  vi.spyOn(modals, "register").mockImplementation(modalDone.wait);
  const registration = track(register([button("button")], [modal("modal")]));
  try {
    for (const pending of [componentDone, modalDone]) {
      await pending.started;
      await setImmediate();
      expect(registration.settled).toBe(false);
      pending.resolve();
    }
    await registration.promise;
    expect(registration.settled).toBe(true);
  } finally {
    componentDone.resolve();
    modalDone.resolve();
    await registration.promise;
  }
});

it.each([false, true])(
  "consumes a group once while its persistent cleanup waits (memory=%s)",
  async (inMemory) => {
    const components = store<DiscordComponentEntry>();
    persistence().persistentComponentStore = components;
    const entries = ["confirm", "cancel"].map((id) =>
      button(id, {
        consumptionGroupId: "choice",
        consumptionGroupEntryIds: ["confirm", "cancel"],
      }),
    );
    await register(entries);
    if (!inMemory) {
      registry.componentEntries.clear();
    }
    const deleted = gate();
    const remove = components.delete;
    vi.spyOn(components, "delete").mockImplementation(async (id) => {
      await deleted.wait();
      return remove(id);
    });
    const first = track(resolveComponent({ id: "confirm" }));
    let sibling: Promise<DiscordComponentEntry | null> | undefined;
    try {
      await deleted.started;
      sibling = resolveComponent({ id: "cancel" });
      await setImmediate();
      expect(first.settled).toBe(false);
      deleted.resolve();
      expect((await first.promise)?.id).toBe("confirm");
      expect(await sibling).toBeNull();
      expect(await components.lookup("cancel")).toBeUndefined();
    } finally {
      deleted.resolve();
      await Promise.allSettled([first.promise, sibling]);
    }
  },
);

it("reopens sibling cleanup for a confirmed memory-only component", async () => {
  const components = store<DiscordComponentEntry>();
  persistence().persistentComponentStore = components;
  const ids: [string, string] = ["memory-only", "durable"];
  const persist = components.register;
  vi.spyOn(components, "register").mockImplementation(async (id, row) => {
    if (id === ids[0]) {
      throw new Error("registration unavailable");
    }
    await persist(id, row);
  });
  await register(
    ids.map((id) => button(id, { consumptionGroupId: "mixed", consumptionGroupEntryIds: ids })),
  );
  expect(await components.lookup(ids[0])).toBeUndefined();
  expect(await components.lookup(ids[1])).toMatchObject({ entry: { id: ids[1] } });
  expect(persistence().persistentRegistryDisabled).toBe(true);
  persistence().persistentComponentStore = components;
  const consume = vi.spyOn(components, "consume");
  expect(await resolveComponent({ id: ids[0] })).toMatchObject({ id: ids[0] });
  expect(consume).not.toHaveBeenCalled();
  expect(await components.lookup(ids[1])).toBeUndefined();
  expect(await resolveComponent({ id: ids[1] })).toBeNull();
});

it("awaits modal consumption and withholds delivery when persistence rejects", async () => {
  const modals = store<DiscordModalEntry>();
  persistence().persistentModalStore = modals;
  await register([], [modal("modal")]);
  const deletion = gate<{ version: 1; entry: DiscordModalEntry } | undefined>();
  vi.spyOn(modals, "consume").mockImplementation(deletion.wait);
  const consumed = track(resolveModal({ id: "modal" }));
  try {
    await deletion.started;
    await setImmediate();
    expect(consumed.settled).toBe(false);
    deletion.reject(new Error("synthetic persistence failure"));
    expect(await consumed.promise).toBeNull();
    expect(persistence().persistentRegistryDisabled).toBe(true);
    expect(await resolveModal({ id: "modal" })).toBeNull();
  } finally {
    deletion.resolve(undefined);
    await consumed.promise;
  }
});

it.each([false, true])(
  "withholds a failed registration while durable state may survive (unreadable=%s)",
  async (unreadable) => {
    const modals = store<DiscordModalEntry>();
    persistence().persistentModalStore = modals;
    await modals.register("modal", { version: 1, entry: modal("modal") });
    vi.spyOn(modals, "register").mockRejectedValue(new Error("registration unavailable"));
    const lookup = vi.spyOn(modals, "lookup");
    if (unreadable) {
      lookup.mockRejectedValue(new Error("lookup unavailable"));
    }
    await register([], [modal("modal", { title: "replacement" })]);
    expect(await resolveModal({ id: "modal" })).toBeNull();
    lookup.mockRestore();
    persistence().persistentRegistryDisabled = false;
    persistence().persistentModalStore = modals;
    expect(await resolveModal({ id: "modal" })).toMatchObject({ title: "modal" });
    expect(await resolveModal({ id: "modal" })).toBeNull();
  },
);

it("captures registration entries and message id before waiting for earlier persistence", async () => {
  const { components, modals } = persistentStores();
  const release = gate();
  vi.spyOn(components, "register").mockImplementationOnce(release.wait);
  const earlier = register([button("earlier")]);
  let queued: Promise<void> | undefined;
  try {
    await release.started;
    const entry = button("captured", { label: "Captured" });
    const form = modal("captured-modal", { title: "Captured modal" });
    const params = { entries: [entry], modals: [form], messageId: "captured-message" };
    queued = registerDiscordComponentEntries(params);
    entry.label = "Changed";
    form.title = "Changed";
    params.entries.push(button("late"));
    params.modals = [];
    params.messageId = "changed-message";
    release.resolve();
    await Promise.all([earlier, queued]);
    const expectedButton = { label: "Captured", messageId: "captured-message" };
    const expectedModal = { title: "Captured modal", messageId: "captured-message" };
    for (const [id, resolve, persisted, expected] of [
      ["captured", resolveComponent, components, expectedButton],
      ["captured-modal", resolveModal, modals, expectedModal],
    ] as const) {
      expect(await resolve({ id, consume: false })).toMatchObject(expected);
      expect(await persisted.lookup(id)).toMatchObject({ entry: expected });
    }
    expect(await resolveComponent({ id: "late", consume: false })).toBeNull();
  } finally {
    release.resolve();
    await Promise.allSettled([earlier, queued]);
  }
});
