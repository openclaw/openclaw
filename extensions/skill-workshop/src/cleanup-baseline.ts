import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { getWorkshopRuntime, workshopLog } from "./runtime.js";

const BASELINE_NAMESPACE = "unused-archive-baseline";
const OBSERVED_HARNESSES = new Set(["openclaw", "codex"]);

const pendingInvalidations = new Map<string, symbol>();

function openBaselineStore() {
  return getWorkshopRuntime().state.openKeyedStoreV2<{ sinceMs: number }>({
    namespace: BASELINE_NAMESPACE,
    retention: "retained",
  });
}

async function invalidateBaseline(agentId: string): Promise<void> {
  const token = Symbol("pending baseline invalidation");
  pendingInvalidations.set(agentId, token);
  await openBaselineStore().delete(agentId);
  if (pendingInvalidations.get(agentId) === token) {
    pendingInvalidations.delete(agentId);
  }
}

async function ensureBaseline(agentId: string, nowMs: number) {
  if (pendingInvalidations.has(agentId)) {
    await invalidateBaseline(agentId);
  }
  const store = openBaselineStore();
  await store.registerIfAbsent(agentId, { sinceMs: nowMs });
  return store;
}

async function isUsageTracked(): Promise<boolean> {
  try {
    return (await getWorkshopRuntime().skills.readUsage({ skillFiles: [] })).tracked;
  } catch (error) {
    workshopLog().warn(`unused skill archive tracking unavailable: ${formatErrorMessage(error)}`);
    return false;
  }
}

export async function noteUnusedArchiveTurn(
  agentId: string,
  turn: Readonly<{ agentHarnessId?: string; sandboxed?: boolean }>,
  nowMs = Date.now(),
): Promise<void> {
  const observed =
    OBSERVED_HARNESSES.has(turn.agentHarnessId ?? "") &&
    turn.sandboxed !== true &&
    (await isUsageTracked());
  if (observed) {
    await ensureBaseline(agentId, nowMs);
  } else {
    await invalidateBaseline(agentId);
  }
}

export async function readCleanupBaselineMs(
  agentId: string,
  nowMs: number,
): Promise<number | undefined> {
  try {
    const store = await ensureBaseline(agentId, nowMs);
    const baseline = await store.lookup(agentId);
    return pendingInvalidations.has(agentId) ? undefined : baseline?.sinceMs;
  } catch (error) {
    workshopLog().warn(`unused skill archive baseline unavailable: ${formatErrorMessage(error)}`);
    return undefined;
  }
}
