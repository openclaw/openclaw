import { getRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { readSessionEntryReadOnlyInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { getAgentRunLifecycleGeneration } from "../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { runOutsidePluginRuntimeGenerationScope } from "../../plugins/runtime/generation-scope.js";
import { getCurrentSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { runOutsideAsyncWorkScope } from "../../shared/async-work-scope.js";
import type { EmbeddedRunAttemptParams } from "../embedded-agent-runner/run/types.js";
import { runOutsidePreparedModelRuntimePluginGenerationScope } from "../prepared-model-runtime-generation-scope.js";
import { owesIdleSummaryNotes, readOwedNotesSource } from "../prompt-cache-idle-summary-store.js";
import { readAgentRunAbortCause } from "../run-termination.js";
import {
  createSessionMaintenanceFollowup,
  prepareSessionMaintenanceRequest,
  scheduleSessionMaintenance,
} from "./run.js";

const log = createSubsystemLogger("agents/session-maintenance");
const scheduledTurns = new WeakSet<object>();

export function scheduleOwedNotes(
  { agentId, agentDir }: { agentId: string; agentDir: string },
  attempt: EmbeddedRunAttemptParams,
): Promise<void> | undefined {
  const { config, sessionKey, timeoutMs } = attempt;
  const fastMode = typeof attempt.fastMode === "function" ? attempt.fastMode() : attempt.fastMode;
  if (!config || !sessionKey || !owesIdleSummaryNotes(agentId, sessionKey)) {
    return undefined;
  }
  const turn = getCurrentSessionControllerOwner();
  if (turn) {
    if (scheduledTurns.has(turn)) {
      return undefined;
    }
    scheduledTurns.add(turn);
  }
  const storePath =
    attempt.sessionTarget?.storePath ??
    resolveSessionStorePathCore(config.session?.store, { agentId });
  const runtimePolicySessionKey = attempt.sandboxSessionKey;
  const lifecycleGeneration = getAgentRunLifecycleGeneration();
  const schedule = async () => {
    await turn?.ownerSettlement;
    if (readAgentRunAbortCause(turn?.abortSignal.reason) === "authority-revoked") {
      return;
    }
    const sessionEntry = await readSessionEntryReadOnlyInWorker({
      agentId,
      storePath,
      sessionKey,
      readConsistency: "latest",
    });
    if (!sessionEntry || !readOwedNotesSource(sessionEntry)) {
      return;
    }
    const cfg = getRuntimeConfigSnapshot() ?? config;
    const request = await prepareSessionMaintenanceRequest({
      prepared: { cfg, sessionKey, storePath, timeoutMs, runtimePolicySessionKey },
      followupRun: createSessionMaintenanceFollowup({
        run: {
          ...attempt,
          agentId,
          agentDir,
          fastMode,
          fastModeOverride: fastMode !== undefined,
          groupId: attempt.groupId ?? undefined,
          groupChannel: attempt.groupChannel ?? undefined,
          groupSpace: attempt.groupSpace ?? undefined,
        },
        sessionEntry,
        cfg,
        sessionKey,
        runtimePolicySessionKey,
        provider: attempt.provider,
        model: attempt.modelId,
        auth: attempt,
      }),
      sessionId: sessionEntry.sessionId,
      lifecycleRevision: sessionEntry.lifecycleRevision,
      lifecycleGeneration,
      startedAt: Date.now(),
      oneShotCliRun: attempt.oneShotCliRun,
      owedNotes: true,
    });
    if (request) {
      scheduleSessionMaintenance(request);
    }
  };
  return runOutsidePreparedModelRuntimePluginGenerationScope(() =>
    runOutsidePluginRuntimeGenerationScope(() => runOutsideAsyncWorkScope(schedule)),
  ).catch((error: unknown) => {
    log.warn(`Memory notes stay due: ${formatErrorMessage(error)}`);
  });
}
