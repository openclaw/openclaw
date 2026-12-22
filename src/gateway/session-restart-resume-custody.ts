import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { mutateRequesterCompletionBatch } from "../agents/subagents/completion/subagent-completion-admission.store.js";
import { hasConsumedRequesterInput } from "../agents/subagents/registry/subagent-delivery-state.js";
import {
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import { resumeSubagentRun } from "../agents/subagents/registry/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import {
  isRequesterSettleWakeForRun,
  owesRequesterCompletion,
} from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import {
  isRequesterSettleMemberReady,
  isYieldedSubagentRun,
} from "../agents/subagents/registry/subagent-run-liveness.js";
import {
  hasCommittedRequesterSettleInput,
  readSessionSubmittedInput,
} from "../config/sessions/session-pending-input-source.js";
import type { PendingInputScope } from "../config/sessions/session-pending-input-store.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { GatewayOperatorRecoveryAuthorizationError } from "../infra/restart-recovery-errors.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  GatewayDrainingError,
  isGatewayRestartDraining,
} from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
import { WRITE_SCOPE } from "./operator-scopes.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  captureOperatorToolGatewayContinuationContext,
  withOperatorToolGatewayAuthority,
} from "./server-plugin-in-process-dispatch.js";
import type {
  PreparedRestartStore,
  RestartResumeParams,
} from "./session-restart-resume-discovery.js";
import { prepareSessionSystemTurnAuthority } from "./session-system-turn-authority.js";

/** A consumed settle input transfers interrupted-turn recovery to the Gateway. */
export async function hasInterruptedCommittedRequesterSettleInput(
  scope: PendingInputScope,
  entry: Pick<InternalSessionEntry, "lifecycleRunId" | "lastRunId" | "status" | "endedAt">,
): Promise<boolean> {
  // An ended execution without a terminal status retains its deliberately yielded wait.
  if (entry.status === undefined && Number.isFinite(entry.endedAt)) {
    return false;
  }
  const runId = entry.lifecycleRunId ?? entry.lastRunId;
  if (!runId?.startsWith("announce:requester-settle:")) {
    return false;
  }
  if (entry.status === "done" && !entry.lifecycleRunId) {
    return hasCommittedRequesterSettleInput(scope, `${runId}:user`);
  }
  const input = await readSessionSubmittedInput(scope, `${runId}:user`, { includeSource: true });
  return (
    input?.source === "transcript" && input.message.provenance?.sourceTool === "subagent_settle"
  );
}

/** Admit retained obligations before classifying nested waits in this store. */
export async function prepareRestartCompletionCustody(
  { context, signal, log }: RestartResumeParams,
  { target, entries }: Pick<PreparedRestartStore, "target" | "entries">,
): Promise<{ assertCurrent: () => void; resume: () => void }> {
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (isGatewayRestartDraining()) {
      throw new GatewayDrainingError();
    }
  };
  assertCurrent();
  const recovered: string[] = [];
  for (const { sessionKey, entry } of entries) {
    try {
      recovered.push(
        ...(await recoverRequesterCompletionCustody({
          context,
          ...target,
          sessionKey,
          entry,
          agentId: parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
          assertCurrent,
          log,
        })),
      );
    } catch (error) {
      signal.throwIfAborted();
      log.warn(`Restart completion recovery failed for ${sessionKey}: ${String(error)}`);
    }
  }
  return {
    assertCurrent,
    resume: () => {
      signal.throwIfAborted();
      if (!isGatewayRestartDraining()) {
        for (const runId of recovered) {
          resumeSubagentRun(runId);
        }
      }
    },
  };
}

/** Recover the obligation under a fresh exact requester admission, never its stored bearer. */
async function recoverRequesterCompletionCustody(params: {
  context: GatewayRequestContext;
  agentId: string;
  sessionKey: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
  entry: Pick<InternalSessionEntry, "sessionId" | "lifecycleRevision" | "archivedAt">;
  assertCurrent: () => void;
  log: RestartResumeParams["log"];
}): Promise<string[]> {
  const { context, entry, agentId, sessionKey, storePath, assertCurrent, log } = params;
  if (entry.archivedAt !== undefined) {
    return [];
  }
  const pending = [...getSubagentRunsForRequesterSession(sessionKey)].filter(
    (child) =>
      child.requesterAgentId === agentId &&
      subagentRuns.isCompletionAuthorityRetired(child) &&
      ((isYieldedSubagentRun(child) && owesRequesterCompletion(child)) ||
        child.requesterSettleWake !== undefined ||
        child.delivery?.status === "pending" ||
        child.delivery?.status === "in_progress" ||
        child.delivery?.status === "failed"),
  );
  if (!pending.length) {
    return [];
  }
  const recovered: string[] = [];
  let target: TranscriptLease | undefined;
  try {
    target = await acquireTranscriptLease(
      chatRef({ agentId, sessionKey, storePath }),
      { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
      { env: params.env },
    );
    const requester = target;
    const assertRequesterCurrent = () => {
      assertCurrent();
      requester.assertCurrent();
    };
    const runsById = new Map(pending.map((child) => [child.runId, child]));
    const recoverConsumption = async (child: SubagentRunRecord) => {
      if (hasConsumedRequesterInput(child)) {
        return true;
      }
      const wake = child.requesterSettleWake;
      const runId = child.delivery?.requesterDelivery?.runId ?? wake?.privateInput?.runId;
      if (
        !runId ||
        !wake?.batchRunIds?.length ||
        !isRequesterSettleWakeForRun({
          entry: child,
          requesterSessionKey: sessionKey,
          requesterAgentId: agentId,
          runId,
          runsById,
        })
      ) {
        return false;
      }
      const batch: SubagentRunRecord[] = [];
      for (const id of wake.batchRunIds) {
        const member = runsById.get(id);
        const receipt =
          member?.delivery?.requesterDelivery?.runId ??
          member?.requesterSettleWake?.privateInput?.runId;
        if (
          !member ||
          !isRequesterSettleMemberReady(member) ||
          !receipt ||
          !matchesPersistedClientRunId(receipt, runId)
        ) {
          return false;
        }
        batch.push(member);
      }
      const input = await readSessionSubmittedInput(
        { agentId, sessionKey, sessionId: entry.sessionId, storePath, env: params.env },
        `${runId}:user`,
        { includeSource: true },
      );
      const source = input?.message.provenance;
      if (
        input?.source !== "transcript" ||
        source?.kind !== "inter_session" ||
        source.sourceTool !== "subagent_settle" ||
        !batch.some((member) => member.childSessionKey === source.sourceSessionKey)
      ) {
        return false;
      }
      const result = await mutateRequesterCompletionBatch({
        entries: batch,
        operation: { kind: "requesterDelivery", fact: { state: "consumed", runId } },
        assertCurrent: assertRequesterCurrent,
      });
      return result.applied === true;
    };
    for (const child of pending) {
      let authority: { authority: AdmittedRunOperatorAuthority; release: () => void } | undefined;
      try {
        // Re-admit the spawning requester's saved source; the woken turn checks session access
        // when it starts. Older rows use the session principal, else the System write baseline.
        const source = child.requesterOperatorSource;
        authority = source
          ? await restoreGatewayQueuedOperatorRecovery({ source, context, assertCurrent })
          : await prepareSessionSystemTurnAuthority({
              context,
              agentId,
              sessionKey,
              storePath,
              sessionId: entry.sessionId,
              preserveRecordedSource: true,
              assertCurrent,
            });
        await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
          withOperatorToolGatewayAuthority(
            {
              operatorRunAuthority: authority?.authority,
              operatorRoleActor: { kind: "system" },
              scopes: authority?.authority.scopes ?? [WRITE_SCOPE],
              assertCurrent,
            },
            async () => {
              const custody = await captureOperatorToolGatewayContinuationContext({
                agentId,
                sessionKey,
              });
              if (!custody) {
                throw new Error("Restart completion has no current Gateway authority");
              }
              try {
                assertCurrent();
                requester.assertCurrent();
                bindGatewayContextResolver(child, context.resolveGatewayContext);
                subagentRuns.bindCompletionAuthority(child, custody);
              } catch (error) {
                custody.release();
                throw error;
              }
            },
          ),
        );
        recovered.push(child.runId);
      } catch (error) {
        // Shutdown or a changed requester chat stops every child; one refused source stops one.
        assertRequesterCurrent();
        const refusedRecovery =
          child.requesterOperatorSource?.kind === "unavailable" ||
          error instanceof GatewayOperatorRecoveryAuthorizationError;
        if (
          refusedRecovery &&
          child.requesterSettleWake &&
          isRequesterSettleMemberReady(child) &&
          (await recoverConsumption(child))
        ) {
          await mutateRequesterCompletionBatch({
            entries: [child],
            operation: { kind: "settle", outcome: { delivered: true, path: "direct" } },
            assertCurrent: assertRequesterCurrent,
          });
          continue;
        }
        log.warn(
          `Restart completion recovery failed for ${child.runId} in ${sessionKey}: ${String(error)}`,
        );
      } finally {
        authority?.release();
      }
    }
  } finally {
    target?.release();
  }
  return recovered;
}
