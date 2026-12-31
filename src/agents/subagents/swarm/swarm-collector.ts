import { withSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { resolveSubagentChildSessionOwner } from "../registry/subagent-child-session-owner.js";
import { ensureCompletionState } from "../registry/subagent-delivery-state.js";
import { subagentWorkerOutcomeStatus } from "../registry/subagent-lifecycle-events.js";
import { updateSubagentArchiveAtMs } from "../registry/subagent-registry-helpers.js";
import type { SwarmCollectorStatus } from "../registry/subagent-registry-read.types.js";
import type {
  SubagentRunRecord,
  SwarmStructuredOutputState,
} from "../registry/subagent-registry.types.js";

const structuredOutputs = new Map<string, SwarmStructuredOutputState>();

export function seedSwarmStructuredOutput(runId: string, state: SwarmStructuredOutputState): void {
  if (!structuredOutputs.has(runId)) {
    structuredOutputs.set(runId, state);
  }
}

export function setSwarmStructuredOutput(runId: string, state: SwarmStructuredOutputState): void {
  structuredOutputs.set(runId, state);
}

export function peekSwarmStructuredOutput(runId: string): SwarmStructuredOutputState | undefined {
  return structuredOutputs.get(runId);
}

export function consumeSwarmStructuredOutput(
  runId: string,
): SwarmStructuredOutputState | undefined {
  const state = peekSwarmStructuredOutput(runId);
  structuredOutputs.delete(runId);
  return state;
}

export function resolveSwarmCollectorOutput(
  entry: SubagentRunRecord,
): SwarmStructuredOutputState | undefined {
  return (
    entry.structuredOutput ??
    peekSwarmStructuredOutput(entry.runId) ??
    (entry.swarmRunId && entry.swarmRunId !== entry.runId
      ? peekSwarmStructuredOutput(entry.swarmRunId)
      : undefined)
  );
}

function resolveStatus(entry: SubagentRunRecord): SwarmCollectorStatus {
  const ended = subagentWorkerOutcomeStatus(entry.endedReason, entry.execution.outcome);
  if (ended === "interrupted" || ended === "killed" || ended === "timeout") {
    return ended;
  }
  return ended === "ok" ? "done" : "failed";
}

export function prepareTerminatedCollectorLaunch(
  entry: SubagentRunRecord,
  endedAt: number,
  error: string,
  getRuntimeConfig: () => OpenClawConfig,
  prepared: { entry: SessionEntry | undefined },
): void {
  entry.swarmLaunchPending = false;
  entry.collectorLaunchCleanupPending = true;
  entry.execution = { ...entry.execution, status: "terminal", endedAt };
  entry.completion = {
    required: false,
    resultText:
      entry.execution.outcome?.status === "error"
        ? (entry.execution.outcome.error ?? error)
        : error,
    capturedAt: endedAt,
  };
  updateSwarmCollectorCompletion(entry, getRuntimeConfig(), prepared);
}

export function updateSwarmCollectorCompletion(
  entry: SubagentRunRecord,
  cfg: OpenClawConfig,
  prepared: { entry: SessionEntry | undefined },
  reason?: NonNullable<SubagentRunRecord["collectorCompletion"]>["reason"],
): boolean {
  if (!entry.collect) {
    return false;
  }
  const clearedPendingLaunch = entry.swarmLaunchPending === true;
  entry.swarmLaunchPending = false;
  const completion = ensureCompletionState(entry);
  const capturedAtAdded = completion.capturedAt === undefined;
  completion.capturedAt ??= Date.now();
  const archiveDeadlineAdded = updateSubagentArchiveAtMs(entry, cfg);
  if (entry.collectorCompletion) {
    return clearedPendingLaunch || capturedAtAdded || archiveDeadlineAdded;
  }
  const captured = resolveSwarmCollectorOutput(entry);
  entry.structuredOutput = undefined;
  const schemaError = entry.outputSchema
    ? (captured?.schemaError ??
      (captured?.structured === undefined ? "structured_output was not called" : undefined))
    : undefined;
  const session = prepared.entry;
  const usage =
    typeof session?.inputTokens === "number" || typeof session?.outputTokens === "number"
      ? {
          inputTokens: session.inputTokens ?? 0,
          outputTokens: session.outputTokens ?? 0,
        }
      : undefined;
  const resolvedStatus = resolveStatus(entry);
  entry.collectorCompletion = {
    status: schemaError && resolvedStatus === "done" ? ("failed" as const) : resolvedStatus,
    ...(captured?.structured !== undefined ? { structured: captured.structured } : {}),
    ...(schemaError ? { schemaError } : {}),
    ...(usage ? { usage } : {}),
    ...(reason ? { reason } : {}),
  };
  return true;
}

export async function prepareSwarmCollectorCompletion(
  entry: SubagentRunRecord,
  cfg: OpenClawConfig,
  assertCurrent?: () => void,
): Promise<{ entry: SessionEntry | undefined }> {
  if (!entry.collect || entry.collectorCompletion) {
    return { entry: undefined };
  }
  const { agentId, storePath } = resolveSubagentChildSessionOwner(entry, cfg);
  return withSessionEntryReadOnlyInWorker(
    { agentId, storePath, sessionKey: entry.childSessionKey },
    () => assertCurrent?.(),
    async (read) => {
      if (!read.ok) {
        throw read.error;
      }
      return { entry: read.value };
    },
  );
}

export function clearPublishedSwarmCollectorOutput(entry: SubagentRunRecord): void {
  if (!entry.collectorCompletion) {
    return;
  }
  consumeSwarmStructuredOutput(entry.runId);
  if (entry.swarmRunId && entry.swarmRunId !== entry.runId) {
    consumeSwarmStructuredOutput(entry.swarmRunId);
  }
}
