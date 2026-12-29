import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { sameSessionTranscriptStorePath } from "../../../config/sessions/transcript-store-identity.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { keepsUndeliveredSubagentResult } from "./subagent-delivery-state.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { listSubagentRunsForRequester } from "./subagent-registry-read.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

/** Lets normal cleanup remove finished subagents whose parent chat was deleted. */
export async function releaseKeptSubagentResults(
  requesterSessionKey: string,
  requesterAgentId: string,
  requesterStorePath: string,
): Promise<void> {
  try {
    const storePath = resolvePhysicalSessionStorePath({
      agentId: requesterAgentId,
      sessionKey: requesterSessionKey,
      storePath: requesterStorePath,
    });
    const runIds = listSubagentRunsForRequester(requesterSessionKey, { requesterAgentId })
      .filter(
        (entry) =>
          keepsUndeliveredSubagentResult(entry) &&
          (!entry.requesterStorePath ||
            sameSessionTranscriptStorePath(entry.requesterStorePath, storePath)),
      )
      .map((entry) => entry.runId);
    if (runIds.length === 0) {
      return;
    }
    await mutateSubagentRuns(runIds, (rows) => {
      const postimages = new Map<string, SubagentRunRecord>();
      for (const current of rows.values()) {
        if (keepsUndeliveredSubagentResult(current)) {
          postimages.set(current.runId, {
            ...current,
            delivery: { ...current.delivery, status: "not_required", discardedAt: undefined },
            suppressCompletionDelivery: true,
            cleanupCompletedAt: undefined,
          });
        }
      }
      return { value: undefined, postimages };
    });
  } catch (error) {
    subagentRegistryLog.warn("could not release subagents kept for a deleted chat", {
      error: formatErrorMessage(error),
    });
  }
}
