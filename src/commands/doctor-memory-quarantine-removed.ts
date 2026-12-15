import { note } from "../../packages/terminal-core/src/note.js";
import { createCorePluginStateKeyedStore } from "../plugin-state/plugin-state-store.js";

/** Reads, never changes, the per-file trust rows that older versions wrote. */
export async function noteRemovedMemoryQuarantine(env?: NodeJS.ProcessEnv): Promise<void> {
  // Informational only: when the state database is unavailable (for example, held by a
  // running Gateway), skip the note rather than fail Doctor.
  const entries = await createCorePluginStateKeyedStore<{ originClass?: unknown }>({
    ownerId: "core:memory-artifact-provenance",
    namespace: "workspace-files",
    maxEntries: 50_000,
    overflowPolicy: "reject-new",
    env,
  })
    .entries()
    .catch(() => []);
  const count = entries.filter((entry) => entry.value?.originClass === "untrusted").length;
  if (count > 0) {
    note(
      `${count} memory ${count === 1 ? "file was" : "files were"} previously quarantined; quarantine was removed and ${count === 1 ? "it loads" : "they load"} normally now.`,
      "Memory",
    );
  }
}
