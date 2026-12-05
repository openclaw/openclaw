import { getRuntimeConfig } from "../../../config/config.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import { updateSwarmCollectorCompletion } from "../swarm/swarm-collector.js";
import {
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import {
  SUBAGENT_ENDED_REASON_ERROR,
  SUBAGENT_ENDED_REASON_KILLED,
} from "./subagent-lifecycle-events.js";
import { updateSubagentArchiveAtMs } from "./subagent-registry-helpers.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { copySubagentRunRuntimeOwner } from "./subagent-run-generation.js";

export async function restoreSubagentRunMetadata(
  runs: Map<string, SubagentRunRecord>,
  context: OpenClawStateWorkerContext,
  assertCurrent: () => void,
) {
  const cfg = getRuntimeConfig();
  const plan = (rows: ReadonlyMap<string, SubagentRunRecord>) => {
    const postimages = new Map<string, SubagentRunRecord>();
    for (const [runId, entry] of rows) {
      const authority = resolveSubagentChildAuthority(entry);
      if (authority.status === "mismatch") {
        continue;
      }
      const draft = copySubagentRunRuntimeOwner(entry, { ...entry });
      const requesterAgentId = resolveSubagentRequesterAgentId(cfg, draft);
      const ownerChanged =
        authority.status === "verified" &&
        !draft.requesterAgentId &&
        requesterAgentId !== undefined;
      if (ownerChanged) {
        draft.requesterAgentId = requesterAgentId;
      }
      // A self-owned wake (controller and requester both name the child session) whose key
      // carries no agent id — "global" under global scope — previously resolved its requester
      // from config and recorded the default agent's identity and store locators. That made
      // Stop in the waking agent miss its own wake while the default agent could select it.
      // Keep the row's validated child owner on both locators. A requester-bound run can
      // legitimately share one unqualified key with its child (main dispatching work under
      // global scope records both owners on "global"), and an inline acknowledged result
      // writes the requesterless completion flag false while preserving that requester. The
      // recorded requester turn and completion target are the durable bound evidence: rows
      // carrying either keep their lineage, as do pre-#211855 main-rooted rows.
      const childSessionKey = draft.childSessionKey.trim();
      const controllerSessionKey = draft.controllerSessionKey?.trim() || draft.requesterSessionKey;
      const selfOwned =
        Boolean(childSessionKey) &&
        draft.requesterSessionKey === childSessionKey &&
        draft.expectsCompletionMessage === false &&
        !draft.requesterTurnRunId &&
        !draft.completionTarget;
      const selfOwnedAgentId =
        selfOwned && controllerSessionKey === childSessionKey
          ? resolveSubagentChildAgentId({
              childSessionKey,
              childAgentId: draft.childAgentId,
            })
          : undefined;
      const ownerCorrection =
        selfOwnedAgentId !== undefined && draft.requesterAgentId !== selfOwnedAgentId;
      if (ownerCorrection) {
        draft.requesterAgentId = selfOwnedAgentId;
        const storePath = resolvePhysicalSessionStorePath(
          { sessionKey: childSessionKey, agentId: selfOwnedAgentId },
          cfg,
        );
        draft.requesterStorePath = storePath;
        draft.controllerStorePath = storePath;
      }
      const interruptedShutdown =
        draft.expectsCompletionMessage === true &&
        draft.delivery?.status === "pending" &&
        draft.endedReason === SUBAGENT_ENDED_REASON_KILLED &&
        draft.execution.outcome?.status === "error" &&
        draft.execution.outcome.error === "Gateway stopped" &&
        draft.killReconciliation?.suppressTaskDelivery === true &&
        draft.killReconciliation.taskCancellationAccepted !== true;
      if (interruptedShutdown) {
        // Older shutdowns recorded interruption as a quiet kill. Restore the owed outcome;
        // requester recovery still admits delivery under its current authority.
        draft.endedReason = SUBAGENT_ENDED_REASON_ERROR;
        draft.killReconciliation = undefined;
        draft.suppressAnnounceReason = undefined;
        draft.suppressCompletionDelivery = undefined;
        draft.cleanupHandled = false;
        draft.cleanupCompletedAt = undefined;
        draft.completion = {
          ...draft.completion,
          required: true,
          resultText: draft.completion?.resultText ?? null,
          capturedAt: draft.completion?.capturedAt ?? draft.execution.endedAt,
        };
      }
      const unfinishedCollector =
        draft.collect && draft.execution.status === "terminal" && !draft.collectorCompletion;
      if (unfinishedCollector) {
        // Shutdown can retire execution before its collector result publishes.
        draft.completion = draft.completion ? { ...draft.completion } : undefined;
        updateSwarmCollectorCompletion(draft, cfg, { entry: undefined });
      }
      if (
        interruptedShutdown ||
        unfinishedCollector ||
        updateSubagentArchiveAtMs(draft, cfg) ||
        ownerChanged ||
        ownerCorrection
      ) {
        postimages.set(runId, draft);
      }
    }
    return { value: undefined, postimages };
  };
  // Retained rows keep text in SQLite; only changed metadata needs a full write payload.
  const runIds = [...plan(runs).postimages.keys()];
  if (runIds.length > 0) {
    await mutateSubagentRuns(runIds, plan, { runs, context, assertCurrent });
  }
}
