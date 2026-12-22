import { note } from "../../packages/terminal-core/src/note.js";
import { hasHistoricalMemoryQuarantine } from "../memory/memory-artifact-history.js";

export async function noteRemovedMemoryQuarantine(env?: NodeJS.ProcessEnv): Promise<void> {
  if (await hasHistoricalMemoryQuarantine(env).catch(() => false)) {
    note(
      "Workspace memory files are no longer automatically quarantined. Retained write history remains available to memory forget.",
      "Memory",
    );
  }
}
