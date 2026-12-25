import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { waitForSubagentHistorySaves } from "../completion/subagent-completion-admission.store.js";
import {
  resolveSubagentChildAgentId,
  resolveSubagentChildAuthority,
} from "./subagent-child-owner-match.js";
import { canTraverseToChildRun, type KillSelection } from "./subagent-control-kill-scope.js";
import { ensureSubagentControllerOwnsRun } from "./subagent-control-scope.js";
import {
  captureSubagentControllerInputWithdrawal,
  cancelClaimedSubagentControllerInputs,
  hasSubagentControllerInput,
  subagentResultHolds,
} from "./subagent-controller-inputs.js";
import { hasPendingRequesterDelivery, pendingLateExecRunId } from "./subagent-delivery-state.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import { createSubagentRetirementBatch } from "./subagent-registry-persistence.js";
import { listRunsForControllerFromRuns } from "./subagent-registry-queries.js";
import { retireSubagentObligations } from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";

type ResultSelection = Pick<
  KillSelection,
  "cfg" | "exactRunSelection" | "ownsRoot" | "assertCurrent"
> & { runs: readonly SubagentRunRecord[] };
type Withdrawal = ReturnType<typeof captureSubagentControllerInputWithdrawal>;

function selectResults(selection: ResultSelection) {
  const waiting = new Map<string, { entry: SubagentRunRecord; root: boolean }>();
  const waking = new Map<string, { root: boolean }>();
  const visited = new Set<string>();
  const select = (snapshot: SubagentRunRecord | undefined, root: boolean) => {
    const entry = snapshot && getCurrentSubagentRunOwner(subagentRuns, snapshot);
    if (!entry || visited.has(entry.runId) || (root && selection.ownsRoot?.(entry) === false)) {
      return;
    }
    visited.add(entry.runId);
    const owned = resolveSubagentChildAuthority(entry).status !== "mismatch";
    if (!root && !owned) {
      return;
    }
    if (
      entry.execution.status === "terminal" &&
      entry.cleanupCompletedAt === undefined &&
      !isSubagentPausedByYield(entry) &&
      !pendingLateExecRunId(entry) &&
      hasPendingRequesterDelivery(entry)
    ) {
      if (entry.requesterSettleWake) {
        waking.set(entry.runId, { root });
      } else {
        waiting.set(entry.runId, { entry, root });
      }
    }
    const childAgentId = resolveSubagentChildAgentId(entry);
    if (!owned || !childAgentId || isDashboardSessionKey(entry.childSessionKey)) {
      return;
    }
    const controller = {
      controllerSessionKey: entry.childSessionKey,
      controllerAgentId: childAgentId,
    };
    for (const child of listRunsForControllerFromRuns(
      subagentRuns,
      entry.childSessionKey,
      childAgentId,
    )) {
      if (
        canTraverseToChildRun(entry, child, selection) &&
        !ensureSubagentControllerOwnsRun({ cfg: selection.cfg, controller, entry: child })
      ) {
        select(child, false);
      }
    }
  };
  for (const root of selection.runs) {
    select(root, true);
  }
  return { waiting, waking };
}

export function holdWaitingSubagentResults(params: ResultSelection) {
  const withdrawals = new Map<string, NonNullable<Withdrawal>>();
  const decided = createDeferredCore();
  for (const [runId, { entry }] of selectResults(params).waiting) {
    void subagentResultHolds.track(runId, decided.promise);
    const withdrawal = captureSubagentControllerInputWithdrawal(entry);
    if (withdrawal) {
      withdrawals.set(runId, withdrawal);
    }
  }
  const release = () => {
    decided.resolve();
    for (const withdrawal of withdrawals.values()) {
      withdrawal.release();
    }
    withdrawals.clear();
  };
  const dropped = new Set<string>();
  const dropWaiting = async (waiting: ReturnType<typeof selectResults>["waiting"]) => {
    const retirementBatch = createSubagentRetirementBatch(captureOpenClawStateWorkerContext());
    const results = await Promise.allSettled(
      [...waiting].map(async ([runId, { entry, root }]) => {
        params.assertCurrent?.();
        const withdrawal = withdrawals.get(runId);
        withdrawals.delete(runId);
        const retired = await retireSubagentObligations(entry, () => params.assertCurrent?.(), {
          requesterNotified: true,
          retirePendingDelivery: true,
          keepUndeliveredResult: true,
          retirementBatch,
          withdrawal,
        });
        if (retired && root) {
          dropped.add(runId);
        }
      }),
    );
    decided.resolve();
    const failures = results.flatMap((result) =>
      result.status === "rejected" ? [result.reason] : [],
    );
    const unknown = failures.find(hasSqliteWorkerOutcomeUnknown);
    if (unknown) {
      throw unknown;
    }
    return failures;
  };
  return {
    release,
    async drop(onSaveWait?: (save: Promise<unknown>) => void) {
      const first = selectResults(params);
      let failures = await dropWaiting(first.waiting);
      await waitForSubagentHistorySaves(
        [...first.waiting.keys(), ...first.waking.keys()],
        onSaveWait,
      );
      let remaining = selectResults(params);
      const claimed = remaining.waiting;
      if (claimed.size > 0) {
        await cancelClaimedSubagentControllerInputs(
          [...claimed.values()].map(({ entry }) => entry),
        );
        failures = await dropWaiting(claimed);
        remaining = selectResults(params);
        const stuck = [...remaining.waiting].filter(
          ([runId, { entry }]) => claimed.has(runId) && hasSubagentControllerInput(entry),
        );
        if (failures.length === 0) {
          failures = stuck.map(() => new Error("it is still being added to the chat"));
        }
      }
      const waking = new Set(
        [...remaining.waking].flatMap(([runId, { root }]) => (root ? [runId] : [])),
      );
      const errors = failures.map(
        (reason) => `Subagent result could not be dropped: ${formatErrorMessage(reason)}`,
      );
      return { dropped: dropped.size, waking, errors };
    },
  };
}
