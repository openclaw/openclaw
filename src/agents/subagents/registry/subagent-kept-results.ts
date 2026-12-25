import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { resolvePhysicalSessionStorePath } from "../../../config/sessions/session-store-path.js";
import { sameSessionTranscriptStorePath } from "../../../config/sessions/transcript-store-identity.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { isIncognitoSessionKey, parseAgentSessionKey } from "../../../routing/session-key.js";
import { keepsUndeliveredSubagentResult } from "./subagent-delivery-state.js";
import { subagentRegistryLog } from "./subagent-registry-lifecycle-log.js";
import { subagentRuns } from "./subagent-registry-memory.js";
import { mutateSubagentRuns } from "./subagent-registry-persistence.js";
import { listSubagentRunsForRequester } from "./subagent-registry-read.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

async function releaseRuns(runs: readonly SubagentRunRecord[]): Promise<void> {
  if (runs.length === 0) {
    return;
  }
  await mutateSubagentRuns(
    runs.map((entry) => entry.runId),
    (rows) => {
      const postimages = new Map<string, SubagentRunRecord>();
      for (const { runId } of runs) {
        const current = rows.get(runId);
        if (current && keepsUndeliveredSubagentResult(current)) {
          postimages.set(runId, {
            ...current,
            delivery: { ...current.delivery, status: "not_required", discardedAt: undefined },
            suppressCompletionDelivery: true,
            cleanupCompletedAt: undefined,
          });
        }
      }
      return { value: undefined, postimages };
    },
  );
}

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
    await releaseRuns(
      listSubagentRunsForRequester(requesterSessionKey, { requesterAgentId }).filter(
        (entry) =>
          keepsUndeliveredSubagentResult(entry) &&
          (!entry.requesterStorePath ||
            sameSessionTranscriptStorePath(entry.requesterStorePath, storePath)),
      ),
    );
  } catch (error) {
    subagentRegistryLog.warn("could not release subagents kept for a deleted chat", {
      error: formatErrorMessage(error),
    });
  }
}

/** Finishes that release after a restart when the deletion could not. */
export async function releaseOrphanedSubagentResults(): Promise<void> {
  const byRequester = new Map<string, SubagentRunRecord[]>();
  for (const entry of subagentRuns.values()) {
    if (keepsUndeliveredSubagentResult(entry)) {
      const key = JSON.stringify([
        entry.requesterStorePath,
        entry.requesterSessionKey,
        entry.requesterAgentId,
      ]);
      byRequester.set(key, [...(byRequester.get(key) ?? []), entry]);
    }
  }
  for (const runs of byRequester.values()) {
    const requesterSessionKey = runs[0]?.requesterSessionKey;
    const requesterStorePath = runs[0]?.requesterStorePath;
    const agentId = runs[0]?.requesterAgentId ?? parseAgentSessionKey(requesterSessionKey)?.agentId;
    if (
      !requesterSessionKey ||
      !agentId ||
      !requesterStorePath ||
      isIncognitoSessionKey(requesterSessionKey)
    ) {
      continue;
    }
    try {
      const requester = await readSessionEntryReadOnlyInWorker({
        agentId,
        sessionKey: requesterSessionKey,
        storePath: requesterStorePath,
      });
      if (!requester) {
        await releaseRuns(runs);
      }
    } catch (error) {
      subagentRegistryLog.warn("could not check the chat of a kept subagent", {
        error: formatErrorMessage(error),
      });
    }
  }
}
