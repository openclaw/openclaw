import { isPostgresSqlConnection } from "../infra/sql-connection.js";
import { writeStateSchemaContentVersion } from "../state/openclaw-state-schema-publication.js";
import {
  RETAINED_PLUGIN_STATE_NAMESPACE_PREFIX,
  type PluginStateDatabase,
} from "./plugin-state-store.kernel.js";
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
  if (input.hybridIdentityReaderFence) {
    if (
      input.pluginId !== "core:openclaw-id" ||
      input.namespace !== `${RETAINED_PLUGIN_STATE_NAMESPACE_PREFIX}claw` ||
      isPostgresSqlConnection(store.db)
    ) {
      throw new Error("hybrid identity reader fence requires the OpenClaw ID SQLite owner");
    }
    // Do not publish a cached admission before the surrounding transaction commits.
    writeStateSchemaContentVersion(store.db, 43);
  }
  clearPluginStateNamespace(store.db, input);
  if (input.entries.length === 0) {
    return;
  }
  const retention = readPluginStateRetention(store.db, { ...input, now: Date.now() });
  for (const entry of input.entries) {
    registerPluginStateEntry(store, { ...input, ...entry }, retention);
  }
}
