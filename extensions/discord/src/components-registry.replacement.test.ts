import { afterEach, expect, it, vi } from "vitest";
import {
  registerDiscordComponentEntries,
  resolveDiscordComponentEntryWithPersistence,
} from "./components-registry.js";
import { clearDiscordComponentEntriesForTest } from "./components-registry.test-support.js";

const runtimes = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("./runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./runtime.js")>()),
  getDiscordRuntime: () => runtimes.current,
  getOptionalDiscordRuntime: () => runtimes.current,
}));

afterEach(clearDiscordComponentEntriesForTest);

function runtime(rows: Map<string, unknown>, live = { current: true }) {
  const refuseWhenRetired = () => {
    if (!live.current) {
      throw new Error("retired");
    }
  };
  const store = {
    register: async (key: string, value: unknown) => void rows.set(key, value),
    lookup: async (key: string) => rows.get(key),
    consume: async (key: string) => {
      refuseWhenRetired();
      const value = rows.get(key);
      rows.delete(key);
      return value;
    },
    delete: async (key: string) => {
      refuseWhenRetired();
      return rows.delete(key);
    },
  };
  return {
    state: {
      openKeyedStore: () => {
        refuseWhenRetired();
        return store;
      },
    },
  };
}

it("refuses a retired owner's click and leaves the control for its replacement", async () => {
  const rows = new Map<string, unknown>();
  const live = { current: true };
  runtimes.current = runtime(rows, live);
  await registerDiscordComponentEntries({
    entries: [{ id: "once", kind: "button", label: "Once" }],
    modals: [],
  });
  live.current = false;
  await expect(resolveDiscordComponentEntryWithPersistence({ id: "once" })).resolves.toBeNull();
  runtimes.current = runtime(rows);
  await expect(resolveDiscordComponentEntryWithPersistence({ id: "once" })).resolves.toMatchObject({
    id: "once",
  });
  expect(rows.has("once")).toBe(false);
  await expect(resolveDiscordComponentEntryWithPersistence({ id: "once" })).resolves.toBeNull();
});

it("still hands out a control when only its delete fails", async () => {
  const rows = new Map<string, unknown>();
  const live = runtime(rows);
  live.state.openKeyedStore().delete = async () => {
    throw new Error("disk full");
  };
  runtimes.current = live;
  await registerDiscordComponentEntries({
    entries: [{ id: "once", kind: "button", label: "Once" }],
    modals: [],
  });
  await expect(resolveDiscordComponentEntryWithPersistence({ id: "once" })).resolves.toMatchObject({
    id: "once",
  });
});
