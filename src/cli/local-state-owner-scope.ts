import { AsyncLocalStorage } from "node:async_hooks";

export const localOwnerScope = new AsyncLocalStorage<{
  assertCurrent: () => void;
  holdsOfflineTarget?: (databasePath: string, configPath: string) => boolean;
  offlineCommand: () => string | undefined;
}>();

/** The command with exclusive custody of this target, never a hosted/borrowed Gateway. */
export function getCurrentOfflineLocalCommand(): string | undefined {
  return localOwnerScope.getStore()?.offlineCommand();
}
