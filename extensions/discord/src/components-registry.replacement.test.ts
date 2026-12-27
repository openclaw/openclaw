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

function runtime(rows: Map<string, unknown>, deleteRow: (key: string) => Promise<boolean>) {
  const store = {
    register: async (key: string, value: unknown) => void rows.set(key, value),
    lookup: async (key: string) => rows.get(key),
    consume: async (key: string) => {
      const value = rows.get(key);
      rows.delete(key);
      return value;
    },
    delete: deleteRow,
  };
  return { state: { openKeyedStore: () => store } };
}

it("keeps a consumed control used after its replaced owner could not delete it", async () => {
  const rows = new Map<string, unknown>();
  runtimes.current = runtime(rows, async () => {
    throw new Error('Plugin "discord" runtime is no longer active.');
  });
  await registerDiscordComponentEntries({
    entries: [{ id: "once", kind: "button", label: "Once" }],
    modals: [],
  });
  await expect(resolveDiscordComponentEntryWithPersistence({ id: "once" })).resolves.toMatchObject({
    id: "once",
  });
  runtimes.current = runtime(rows, async (key) => rows.delete(key));
  await expect(resolveDiscordComponentEntryWithPersistence({ id: "once" })).resolves.toBeNull();
});
