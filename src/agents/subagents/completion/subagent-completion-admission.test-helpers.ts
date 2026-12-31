import { expectDefined } from "@openclaw/normalization-core";
import { loadPendingSessionDeliveries } from "../../../infra/session-delivery-queue-storage.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
  type OpenClawStateDatabaseOptions,
  type OpenClawStateDatabase,
} from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createSubagentRunRecord } from "../../subagent-test-fixtures.test-helpers.js";
import { subagentRuns } from "../registry/subagent-registry-memory.js";
import { bindSubagentRunRecord } from "../registry/subagent-registry.store.codec.js";
import { writeSubagentRunValuesInDatabase } from "../registry/subagent-registry.store.kernel.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";

export async function admitCompletionFixtureDatabase(): Promise<void> {
  await loadPendingSessionDeliveries(captureOpenClawStateWorkerContext());
}

export function seedSubagentCompletionDelivery(params: {
  subagent: SubagentRunRecord;
  databaseOptions?: OpenClawStateDatabaseOptions;
}): void {
  runOpenClawStateWriteTransaction((database) => {
    writeSubagentRunValuesInDatabase(database, [bindSubagentRunRecord(params.subagent)], []);
  }, params.databaseOptions);
}

export function seedSubagentCompletionOwner(
  params: Parameters<typeof seedSubagentCompletionDelivery>[0],
): void {
  seedSubagentCompletionDelivery(params);
  subagentRuns.set(params.subagent.runId, params.subagent);
}

export async function withSubagentCompletionWorkerState(
  run: (database: OpenClawStateDatabase) => Promise<void>,
): Promise<void> {
  await withOpenClawTestState({ scenario: "minimal" }, async () => {
    const database = openOpenClawStateDatabase();
    await admitCompletionFixtureDatabase();
    try {
      await run(database);
    } finally {
      subagentRuns.clear();
    }
  });
}

export function records() {
  const now = Date.now();
  const subagent = createSubagentRunRecord({
    runId: "completion-run",
    taskRunId: "original-run",
    childSessionIdentity: { sessionId: "session-id", lifecycleRevision: "session-revision" },
    requesterDisplayKey: "agent:main:main",
    requesterAgentId: "main",
    requesterOrigin: { channel: "discord", to: "channel:requester", accountId: "primary" },
    task: "finish the work",
    createdAt: now - 2_000,
    endedAt: now - 1_000,
    outcome: { status: "ok" },
    expectsCompletionMessage: true,
    completion: { required: true, resultText: "canonical result", capturedAt: now },
    delivery: { status: "pending" },
  });
  return { subagent };
}

export function currentCompletionRun(input: { subagent: SubagentRunRecord }): SubagentRunRecord {
  return expectDefined(subagentRuns.get(input.subagent.runId), "published completion run");
}
