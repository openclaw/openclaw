import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import type { Stores } from "./stores.js";

type BootstrapFile = { name: string; content?: string; missing?: boolean };

const normalize = (line: string) =>
  line
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/u, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.;]$/u, "")
    .toLowerCase();

/** Drops MEMORY.md lines whose exact statement Knowledge holds as a superseded claim. */
export function hideSupersededLines(content: string, superseded: readonly string[]): string {
  const hidden = new Set(superseded.map(normalize).filter(Boolean));
  if (!hidden.size) {
    return content;
  }
  return content
    .split("\n")
    .filter((line) => !hidden.has(normalize(line)))
    .join("\n");
}

/**
 * Shows the agent its MEMORY.md without the lines the fact reconciler superseded. The file is
 * never written: undoing the supersession in Knowledge brings the line back on the next prompt.
 * A supersession made mid-session changes the loaded file like an edit would (one prefix change).
 */
export function registerMemoryFileOverlay(api: OpenClawPluginApi, stores: Stores): void {
  api.registerHook(
    "agent:bootstrap",
    async (event) => {
      const context = event.context as { agentId?: unknown; bootstrapFiles?: unknown };
      const files = Array.isArray(context.bootstrapFiles)
        ? (context.bootstrapFiles as BootstrapFile[])
        : [];
      const memory = files.find((file) => file.name === "MEMORY.md" && !file.missing);
      if (!memory?.content || typeof context.agentId !== "string") {
        return;
      }
      try {
        await stores.ensure();
        const vaultId = stores.vaultFor(context.agentId);
        if (!vaultId) {
          return;
        }
        const { runtime, access } = stores.openMaintenance(vaultId, { visibility: "private" });
        const { texts } = await runtime.enqueue(access.assertCurrent, () =>
          runtime.client.call("supersededClaimTexts", access),
        );
        memory.content = hideSupersededLines(memory.content, texts);
      } catch (error) {
        api.logger?.debug?.(`knowledge memory file overlay omitted: ${String(error)}`);
      }
    },
    { name: "knowledge-memory-file-overlay" },
  );
}
