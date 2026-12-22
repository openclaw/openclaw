import {
  discordComponentRegistryState,
  type DiscordRegistryStore,
  getDiscordComponentRegistryPersistenceState,
} from "./components-registry-state.js";
import type { DiscordComponentEntry, DiscordModalEntry } from "./components.js";

export function clearDiscordComponentEntriesForTest(): void {
  discordComponentRegistryState.componentEntries.clear();
  discordComponentRegistryState.modalEntries.clear();
  discordComponentRegistryState.entryPersistence = new WeakMap();
  const persistence = getDiscordComponentRegistryPersistenceState();
  persistence.persistentComponentStore = undefined;
  persistence.persistentModalStore = undefined;
}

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
    deleteKeys: async (ids: readonly string[]) => {
      for (const id of ids) {
        rows.delete(id);
      }
    },
  } satisfies DiscordRegistryStore<T>;
}

export function installDiscordRegistryStoresForTest() {
  const persistence = getDiscordComponentRegistryPersistenceState();
  const components = (persistence.persistentComponentStore = store<DiscordComponentEntry>());
  const modals = (persistence.persistentModalStore = store<DiscordModalEntry>());
  return { components, modals };
}
