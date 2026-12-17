import { isDeepStrictEqual } from "node:util";
import {
  getSubagentRunsForChildSession,
  getSubagentRunsForRequesterSession,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import { settleSessionEntryExactReplacements } from "../config/sessions/session-accessor.sqlite-replacement-projection.js";
import { restartResumeSkipReason } from "../config/sessions/session-run-lifecycle-projection.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import {
  GatewayDrainingError,
  isGatewayRestartDraining,
} from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import {
  resolveStartupRestartMarker,
  type PreparedRestartStore,
  type RestartResumeParams,
} from "./session-restart-resume-discovery.js";

const SETTLEMENT_PAGE_SIZE = 64;

function settlementFacts(entry: InternalSessionEntry) {
  return [
    entry.sessionId,
    entry.lifecycleRevision,
    entry.lifecycleRunId,
    entry.lifecycleRestartScope,
    entry.activeWriterRunId,
    entry.lastRunId,
    entry.endedAt,
    entry.status,
    entry.archivedAt,
    Boolean(entry.acp),
    entry.modelSelectionLocked,
    entry.createdVia,
    entry.incognito,
    entry.resumeAfterRestart,
    entry.mainRestartRecovery,
  ];
}

function hasSubagentCustody(sessionKey: string) {
  return (
    !getSubagentRunsForChildSession(sessionKey)[Symbol.iterator]().next().done ||
    !getSubagentRunsForRequesterSession(sessionKey)[Symbol.iterator]().next().done
  );
}

function metadataSkip(sessionKey: string, entry: InternalSessionEntry): string | undefined {
  if (
    (!entry.resumeAfterRestart && !entry.mainRestartRecovery) ||
    (entry.status === undefined && entry.lifecycleRunId) ||
    (entry.status === "interrupted" && entry.mainRestartRecovery) ||
    entry.pendingFinalDelivery ||
    hasSubagentCustody(sessionKey)
  ) {
    return undefined;
  }
  const skip = restartResumeSkipReason(sessionKey, entry);
  const { marker, reason } = resolveStartupRestartMarker(entry, true, {
    parked: undefined,
    skip,
    windows: undefined,
  });
  if (!marker) {
    return reason;
  }
  return skip === "subagent" ? undefined : skip;
}

export async function settleRestartStoreMetadata(
  { signal, log }: Pick<RestartResumeParams, "signal" | "log">,
  store: PreparedRestartStore,
  predecessors: ReadonlyMap<string, unknown>,
  record: (agentId: string, sessionKey: string, reason: string) => void,
): Promise<ReadonlySet<string>> {
  const settled = new Set<string>();
  if (!store.queuedInputDiscoveryComplete) {
    return settled;
  }
  const { target, entries, orphaned, sessions } = store;
  const queued = new Set(orphaned.map(({ sessionKey }) => sessionKey));
  const candidates = entries.flatMap(({ sessionKey, entry }) => {
    const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId;
    if (queued.has(sessionKey) || predecessors.has(sessionKey) || agentId !== target.agentId) {
      return [];
    }
    const reason = metadataSkip(sessionKey, entry);
    return reason ? [[sessionKey, { entry, reason }] as const] : [];
  });
  for (let index = 0; index < candidates.length; index += SETTLEMENT_PAGE_SIZE) {
    const page = new Map(candidates.slice(index, index + SETTLEMENT_PAGE_SIZE));
    try {
      const selected = new Set<string>();
      const assertCommitAllowed = () => {
        signal.throwIfAborted();
        if (isGatewayRestartDraining()) {
          throw new GatewayDrainingError();
        }
        for (const key of selected) {
          if (hasSubagentCustody(key)) {
            throw new Error("Subagent custody changed during restart settlement");
          }
        }
      };
      assertCommitAllowed();
      const committed = await settleSessionEntryExactReplacements({
        ...target,
        sessionKeys: [...page.keys()],
        assertCommitAllowed,
        update: (current) =>
          current.flatMap(({ sessionKey, entry }) => {
            const observed = page.get(sessionKey);
            if (
              !observed ||
              !isDeepStrictEqual(settlementFacts(entry), settlementFacts(observed.entry)) ||
              metadataSkip(sessionKey, entry) !== observed.reason
            ) {
              return [];
            }
            selected.add(sessionKey);
            return [
              {
                sessionKey,
                entry: { ...entry, resumeAfterRestart: undefined, mainRestartRecovery: undefined },
              },
            ];
          }),
      });
      for (const key of committed) {
        const outcome = page.get(key);
        if (outcome) {
          settled.add(key);
          record(target.agentId, key, outcome.reason);
          sessions.get(key)?.ready.resolve();
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      log.warn(
        `Deferred restart metadata settlement for agent ${target.agentId}: ${String(error)}`,
      );
    }
  }
  return settled;
}
