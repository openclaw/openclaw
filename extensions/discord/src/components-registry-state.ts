import { createAsyncLock } from "openclaw/plugin-sdk/async-lock-runtime";
import { resolveGlobalSingleton } from "openclaw/plugin-sdk/global-singleton";
import type { PluginStateKeyedStore } from "openclaw/plugin-sdk/plugin-state-runtime";
import { createPluginRuntimeStore } from "openclaw/plugin-sdk/runtime-store";
import type { DiscordComponentEntry, DiscordModalEntry } from "./components.js";

export type PersistedDiscordRegistryEntry<T extends { id: string }> = {
  version: 1;
  entry: T;
};

export type DiscordRegistryStore<T extends { id: string }> = Pick<
  PluginStateKeyedStore<PersistedDiscordRegistryEntry<T>>,
  "register" | "lookup" | "consume" | "deleteKeys"
>;

function createRegistryPersistenceState() {
  return {
    persistentComponentStore: undefined as DiscordRegistryStore<DiscordComponentEntry> | undefined,
    persistentModalStore: undefined as DiscordRegistryStore<DiscordModalEntry> | undefined,
    persistentRegistryDisabled: false,
  };
}

export type DiscordRegistryPersistenceState = ReturnType<typeof createRegistryPersistenceState>;

const persistence = createPluginRuntimeStore<DiscordRegistryPersistenceState>({
  key: "discord.componentRegistryPersistence",
  errorMessage: "Discord component registry persistence not initialized",
});

export function getDiscordComponentRegistryPersistenceState(): DiscordRegistryPersistenceState {
  const current = persistence.tryGetRuntime();
  if (current) {
    return current;
  }
  const state = createRegistryPersistenceState();
  persistence.setRuntime(state);
  return state;
}

export const discordComponentRegistryState = resolveGlobalSingleton(
  Symbol.for("openclaw.discord.componentRegistryState"),
  () => ({
    withRegistryLock: createAsyncLock(),
    componentEntries: new Map<string, DiscordComponentEntry>(),
    modalEntries: new Map<string, DiscordModalEntry>(),
    memoryOnlyEntries: new WeakSet<object>(),
  }),
  (state) =>
    state.withRegistryLock(async () => {
      state.componentEntries.clear();
      state.modalEntries.clear();
      state.memoryOnlyEntries = new WeakSet();
      persistence.clearRuntime();
    }),
);

discordComponentRegistryState.memoryOnlyEntries ??= new WeakSet();
