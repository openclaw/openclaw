import { AsyncLocalStorage } from "node:async_hooks";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";

// Process-wide: plugin runtime facades and agent tool wrappers may load separate module
// instances, and the receipt must come from the executing tool call, never caller input.
const toolReadOnlyScope = resolveGlobalSingleton(
  Symbol.for("openclaw.agentToolReadOnlyScope"),
  () => new AsyncLocalStorage<() => boolean>(),
);

/**
 * Collects one tool call's "this call only read" report. An ineligible call still
 * enters its own scope so a nested call cannot report for an outer eligible one.
 */
export function createToolReadOnlyScope(eligible: boolean) {
  let open = true;
  let reported = false;
  const report = () => {
    // Detached work can retain this scope after the call settles.
    if (!eligible || !open) {
      return false;
    }
    reported = true;
    return true;
  };
  return {
    run: <T>(run: () => T): T => toolReadOnlyScope.run(report, run),
    close: () => {
      open = false;
      return reported;
    },
  };
}

/** Reports that the executing tool call only read; false when no receipt can be issued. */
export function reportReadOnlyToolCall(): boolean {
  return toolReadOnlyScope.getStore()?.() ?? false;
}
