import type { PluginStateDatabase } from "./plugin-state-store.kernel.js";
import { clearPluginStateNamespace } from "./plugin-state-store.mutations.js";
import {
  readPluginStateRetention,
  registerPluginStateEntry,
  type PluginStateNamespaceReplacement,
} from "./plugin-state-store.retention.js";

/** Replaces one prepared namespace inside its caller's shared-state transaction. */
export function replacePluginStateNamespace(
  store: PluginStateDatabase,
  input: PluginStateNamespaceReplacement,
): void {
  clearPluginStateNamespace(store.db, input);
  if (input.entries.length === 0) {
    return;
  }
  const retention = readPluginStateRetention(store.db, { ...input, now: Date.now() });
  for (const entry of input.entries) {
    registerPluginStateEntry(store, { ...input, ...entry }, retention);
  }
}
