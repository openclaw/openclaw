import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { getWorkshopRuntime, workshopLog } from "./runtime.js";

const BASELINE_NAMESPACE = "unused-archive-baseline";
const OBSERVED_HARNESSES = new Set(["openclaw", "codex"]);

function openBaselineStore() {
  return getWorkshopRuntime().state.openKeyedStoreV2<{ sinceMs: number }>({
    namespace: BASELINE_NAMESPACE,
    retention: "retained",
  });
}

export async function noteUnusedArchiveTurn(
  agentId: string,
  turn: Readonly<{ agentHarnessId?: string; sandboxed?: boolean }>,
  nowMs = Date.now(),
): Promise<void> {
  const store = openBaselineStore();
  const observed =
    OBSERVED_HARNESSES.has(turn.agentHarnessId ?? "") &&
    turn.sandboxed !== true &&
    (await getWorkshopRuntime().skills.readUsage({ skillFiles: [] })).tracked;
  if (observed) {
    await store.registerIfAbsent(agentId, { sinceMs: nowMs });
  } else {
    await store.register(agentId, { sinceMs: nowMs });
  }
}

export async function readCleanupBaselineMs(
  agentId: string,
  nowMs: number,
): Promise<number | undefined> {
  try {
    const store = openBaselineStore();
    await store.registerIfAbsent(agentId, { sinceMs: nowMs });
    return (await store.lookup(agentId))?.sinceMs;
  } catch (error) {
    workshopLog().warn(`unused skill archive baseline unavailable: ${formatErrorMessage(error)}`);
    return undefined;
  }
}
