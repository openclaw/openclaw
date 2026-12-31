import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getAsyncWorkSignal } from "../../../shared/async-work-scope.js";
import { executeExistingOpenClawStateRead } from "../../../state/openclaw-state-db-readonly.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { compactSubagentRunForMemory, immutableSubagentRun } from "./subagent-registry-memory.js";
import { isCanonicalSubagentRunRecord } from "./subagent-registry.store.codec.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentRegistryPayloadMode = "full" | "resident";

export async function readAllSubagentRunsInWorker(
  context: OpenClawStateWorkerContext,
  mode: SubagentRegistryPayloadMode = "full",
): Promise<Map<string, SubagentRunRecord>> {
  const retain = mode === "resident" ? compactSubagentRunForMemory : immutableSubagentRun;
  const runs = new Map<string, SubagentRunRecord>();
  const order: Array<readonly [string, number]> = [];
  const reply = await executeExistingOpenClawStateRead(
    { path: context.admission.databasePath, env: context.environment },
    { type: "subagents.restore" },
    {
      context,
      current: true,
      signal: getAsyncWorkSignal(),
      onChunk(value) {
        if (!Array.isArray(value)) {
          throw new Error("Subagent restore omitted its registry batch");
        }
        for (const item of value) {
          if (
            !isRecord(item) ||
            !isCanonicalSubagentRunRecord(item.entry) ||
            typeof item.createdAt !== "number"
          ) {
            throw new Error("Subagent restore returned an invalid registry row");
          }
          const entry = item.entry;
          runs.set(entry.runId, retain(entry));
          order.push([entry.runId, item.createdAt]);
        }
      },
    },
  );
  if (reply && (!reply.ok || reply.type !== "subagents.restore" || reply.count !== runs.size)) {
    throw new Error("Subagent restore did not settle its complete registry snapshot");
  }
  order.sort((a, b) => a[1] - b[1] || Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])));
  const restored = new Map(order.map(([runId]) => [runId, runs.get(runId)!]));
  await yieldToEventLoop();
  return restored;
}
