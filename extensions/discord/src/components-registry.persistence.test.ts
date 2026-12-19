import { setImmediate } from "node:timers/promises";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import { afterEach, expect, it, vi } from "vitest";
import { trackPromiseFulfillment as track } from "../../test-support/async-gate.test-support.js";
import {
  discordComponentRegistryState as registry,
  getDiscordComponentRegistryPersistenceState as persistence,
} from "./components-registry-state.js";
import {
  registerDiscordComponentEntries,
  resolveDiscordComponentEntryWithPersistence as resolveComponent,
  resolveDiscordModalEntryWithPersistence as resolveModal,
} from "./components-registry.js";
import {
  clearDiscordComponentEntriesForTest,
  installDiscordRegistryStoresForTest,
} from "./components-registry.test-support.js";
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

it("waits for both component and modal registration before completing", async () => {
  const { components, modals } = installDiscordRegistryStoresForTest();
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
    const { components } = installDiscordRegistryStoresForTest();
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
    const remove = components.deleteKeys;
    vi.spyOn(components, "deleteKeys").mockImplementation(async (ids) => {
      await deleted.wait();
      await remove(ids);
    });
    const first = track(resolveComponent({ id: "confirm" }));
    let sibling: ReturnType<typeof resolveComponent> | undefined;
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

it("awaits modal consumption and withholds delivery when persistence rejects", async () => {
  const { modals } = installDiscordRegistryStoresForTest();
  await register([], [modal("modal")]);
  const deletion = gate<{ version: 1; entry: DiscordModalEntry } | undefined>();
  vi.spyOn(modals, "consume").mockImplementation(deletion.wait);
  const consumed = track(resolveModal({ id: "modal" }));
  try {
    await deletion.started;
    await setImmediate();
    expect(consumed.settled).toBe(false);
    deletion.reject(new Error("synthetic persistence failure"));
    expect(await consumed.promise).toBeUndefined();
    expect(await resolveModal({ id: "modal" })).toBeNull();
  } finally {
    deletion.resolve(undefined);
    await consumed.promise;
  }
});

it.each([false, true])(
  "withholds a failed registration while durable state may survive (unreadable=%s)",
  async (unreadable) => {
    const { modals } = installDiscordRegistryStoresForTest();
    await modals.register("modal", { version: 1, entry: modal("modal") });
    vi.spyOn(modals, "register").mockRejectedValue(new Error("registration unavailable"));
    const lookup = vi.spyOn(modals, "lookup");
    if (unreadable) {
      lookup.mockRejectedValue(new Error("lookup unavailable"));
    }
    await register([], [modal("modal", { title: "replacement" })]);
    expect(await resolveModal({ id: "modal", consume: false })).toEqual(
      unreadable ? null : expect.objectContaining({ title: "modal" }),
    );
    expect(await resolveModal({ id: "modal" })).toBeNull();
    lookup.mockRestore();
    persistence().persistentModalStore = modals;
    expect(await resolveModal({ id: "modal" })).toMatchObject({ title: "modal" });
    expect(await resolveModal({ id: "modal" })).toBeNull();
  },
);

it("recovers new controls after both registration and lookup fail", async () => {
  const { components, modals } = installDiscordRegistryStoresForTest();
  const outage = new Error("Storage unavailable");
  vi.spyOn(components, "register").mockRejectedValueOnce(outage);
  vi.spyOn(modals, "register").mockRejectedValueOnce(outage);
  vi.spyOn(components, "lookup").mockRejectedValueOnce(outage).mockRejectedValueOnce(outage);
  vi.spyOn(modals, "lookup").mockRejectedValueOnce(outage);
  await register([button("choice")], [modal("form")]);
  persistence().persistentComponentStore = components;
  expect(await resolveComponent({ id: "choice", consume: false })).toBeUndefined();
  persistence().persistentComponentStore = components;
  persistence().persistentModalStore = modals;
  expect(await resolveComponent({ id: "choice" })).toMatchObject({ id: "choice" });
  expect(await resolveModal({ id: "form" })).toMatchObject({ id: "form" });
  expect(await resolveComponent({ id: "choice" })).toBeNull();
  expect(await resolveModal({ id: "form" })).toBeNull();
});

it("captures registration entries and message id before waiting for earlier persistence", async () => {
  const { components, modals } = installDiscordRegistryStoresForTest();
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
