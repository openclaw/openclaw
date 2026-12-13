import {
  discordComponentRegistryState,
  getDiscordComponentRegistryPersistenceState,
} from "./components-registry-state.js";

export function clearDiscordComponentEntriesForTest(): void {
  discordComponentRegistryState.componentEntries.clear();
  discordComponentRegistryState.modalEntries.clear();
  discordComponentRegistryState.memoryOnlyEntries = new WeakSet();
  const persistence = getDiscordComponentRegistryPersistenceState();
  persistence.persistentComponentStore = undefined;
  persistence.persistentModalStore = undefined;
  persistence.persistentRegistryDisabled = false;
}
