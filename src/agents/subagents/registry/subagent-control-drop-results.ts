import { formatErrorMessage } from "../../../infra/errors.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { isDashboardSessionKey } from "../../../sessions/session-key-utils.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import { waitForSubagentHistorySaves } from "../completion/subagent-completion-admission.store.js";
import {
  captureSubagentControllerInputWithdrawal,
  cancelClaimedSubagentControllerInputs,
} from "./subagent-controller-inputs.js";
import {
  hasPendingRequesterDelivery,
  keepsUndeliveredSubagentResult,
  pendingLateExecRunId,
} from "./subagent-delivery-state.js";
import { getCurrentSubagentRunOwner, subagentRuns } from "./subagent-registry-memory.js";
import {
  createSubagentRetirementBatch,
  mutateSubagentRuns,
} from "./subagent-registry-persistence.js";
import { listSubagentRunsForRequester } from "./subagent-registry-read.js";
import { retireSubagentObligations } from "./subagent-registry.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";
import { isSubagentPausedByYield } from "./subagent-requester-turn-custody.js";

type Withdrawal = ReturnType<typeof captureSubagentControllerInputWithdrawal>;

function selectResults(
  kind: "waiting" | "waking",
  roots: readonly SubagentRunRecord[],
  ownsRoot: ((entry: SubagentRunRecord) => boolean) | undefined,
) {
  const waiting = new Map<string, { entry: SubagentRunRecord; root: boolean }>();
  const visited = new Set<string>();
  const select = (snapshot: SubagentRunRecord | undefined, root: boolean) => {
    const entry = snapshot && getCurrentSubagentRunOwner(subagentRuns, snapshot);
    if (!entry || visited.has(entry.runId) || (root && ownsRoot?.(entry) === false)) {
      return;
    }
    visited.add(entry.runId);
    if (
      entry.execution.status === "terminal" &&
      !isSubagentPausedByYield(entry) &&
      (kind === "waking") === Boolean(entry.requesterSettleWake) &&
      !pendingLateExecRunId(entry) &&
      hasPendingRequesterDelivery(entry)
    ) {
      waiting.set(entry.runId, { entry, root });
    }
    if (isDashboardSessionKey(entry.childSessionKey)) {
      return;
    }
    for (const id of subagentRuns.readLookup.selectControllers(new Set([entry.childSessionKey]))) {
      select(subagentRuns.get(id), false);
    }
  };
  for (const root of roots) {
    select(root, true);
  }
  return waiting;
}

export async function releaseKeptSubagentResults(
  requesterSessionKey: string,
  requesterAgentId: string,
): Promise<void> {
  const kept = listSubagentRunsForRequester(requesterSessionKey, { requesterAgentId }).filter(
    keepsUndeliveredSubagentResult,
  );
  if (kept.length === 0) {
    return;
  }
  await mutateSubagentRuns(
    kept.map((entry) => entry.runId),
    (rows) => ({
      value: undefined,
      postimages: new Map(
        kept.flatMap((entry) => {
          const current = rows.get(entry.runId);
          return current && keepsUndeliveredSubagentResult(current)
            ? [
                [
                  entry.runId,
                  {
                    ...current,
                    delivery: {
                      ...current.delivery,
                      status: "not_required" as const,
                      discardedAt: undefined,
                    },
                    cleanupCompletedAt: undefined,
                  },
                ] as const,
              ]
            : [];
        }),
      ),
    }),
  );
}

export function holdWaitingSubagentResults(params: {
  runs: readonly SubagentRunRecord[];
  ownsRoot?: (entry: SubagentRunRecord) => boolean;
  assertCurrent?: () => void;
}) {
  const select = (kind: "waiting" | "waking") => selectResults(kind, params.runs, params.ownsRoot);
  const withdrawals = new Map<string, NonNullable<Withdrawal>>();
  for (const [runId, { entry }] of select("waiting")) {
    const withdrawal = captureSubagentControllerInputWithdrawal(entry);
    if (withdrawal) {
      withdrawals.set(runId, withdrawal);
    }
  }
  const release = () => {
    for (const withdrawal of withdrawals.values()) {
      withdrawal.release();
    }
    withdrawals.clear();
  };
  const dropped = new Set<string>();
  const dropWaiting = async () => {
    const waiting = select("waiting");
    const retirementBatch = createSubagentRetirementBatch(captureOpenClawStateWorkerContext());
    const results = await Promise.allSettled(
      [...waiting].map(async ([runId, { entry, root }]) => {
        params.assertCurrent?.();
        const withdrawal = withdrawals.get(runId);
        withdrawals.delete(runId);
        const retired = await retireSubagentObligations(entry, () => params.assertCurrent?.(), {
          requesterNotified: true,
          retirePendingDelivery: true,
          retirementBatch,
          withdrawal,
        });
        if (retired && root) {
          dropped.add(runId);
        }
      }),
    );
    const failures = results.filter((result) => result.status === "rejected");
    const unknown = failures.find(({ reason }) => hasSqliteWorkerOutcomeUnknown(reason));
    if (unknown) {
      throw unknown.reason;
    }
    return { waiting, failures };
  };
  return {
    release,
    async drop() {
      const first = await dropWaiting();
      let failures = first.failures;
      await waitForSubagentHistorySaves([...first.waiting.keys(), ...select("waking").keys()]);
      const claimed = [...select("waiting").values()];
      if (claimed.length > 0) {
        await cancelClaimedSubagentControllerInputs(claimed.map(({ entry }) => entry));
        failures = (await dropWaiting()).failures;
      }
      const waking = new Set(
        [...select("waking")].flatMap(([runId, { root }]) => (root ? [runId] : [])),
      );
      const errors = failures.map(
        ({ reason }) => `Subagent result could not be dropped: ${formatErrorMessage(reason)}`,
      );
      return { dropped: dropped.size, waking, errors };
    },
  };
}
