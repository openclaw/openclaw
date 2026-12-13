import {
  annotateContinuationFoldCohort,
  listContinuationFoldCohorts,
} from "../auto-reply/continuation/custody/custody-store.js";
import type { QueuedDelegateCutoff } from "../auto-reply/continuation/delegate-flow-store.js";
import {
  chargeContinuationChainFold,
  type ContinuationChainChargeScope,
  continuationFoldEventCohortId,
  payContinuationFoldCohorts,
} from "../auto-reply/continuation/delegate-fold-payment.js";
import { annotateQueuedDelegatesChainTokensFold } from "../auto-reply/continuation/delegate-store.js";
import { resolveAgentIdFromSessionKey, resolveSessionStorePathCore } from "../config/sessions.js";
import { updateSessionEntry } from "../config/sessions/session-accessor.js";
import { generateChainId } from "../infra/secure-random.js";
import { defaultRuntime } from "../runtime.js";

const CONTINUATION_CHAIN_HOP_PATTERN = /\[continuation:chain-hop:(\d+)\]/;

export type ContinuationChainState = {
  currentChainCount: number;
  chainStartedAt: number;
  accumulatedChainTokens: number;
  chainId?: string;
};

export type ContinuationChainSource = {
  continuationChainCount?: number;
  continuationChainStartedAt?: number;
  continuationChainTokens?: number;
  continuationChainId?: string;
};

type ChainTokenEntry = ContinuationChainSource & {
  sessionId?: string;
  inputTokens?: number;
  outputTokens?: number;
};

/**
 * A completion's chain cost its child entry did not take. Until `charge` lands it, the
 * cost is owed: drains count it in memory, and its cohort stays claimable on the
 * queued delegates it was annotated on.
 */
export type SubagentChildChainFold = {
  cohortId: string;
  owed: () => number;
  charge: () => Promise<void>;
};

export function parseContinuationChainHop(task: string): number | undefined {
  const hopText = task.match(CONTINUATION_CHAIN_HOP_PATTERN)?.[1];
  if (!hopText) {
    return undefined;
  }
  const hop = Number.parseInt(hopText, 10);
  return Number.isFinite(hop) ? hop : undefined;
}

export function mergeContinuationChainStateFloor(
  current: ContinuationChainState,
  floor: ContinuationChainState,
): ContinuationChainState {
  return {
    currentChainCount: Math.max(current.currentChainCount, floor.currentChainCount),
    chainStartedAt:
      current.currentChainCount > 0 || current.accumulatedChainTokens > 0
        ? current.chainStartedAt
        : floor.chainStartedAt,
    accumulatedChainTokens: Math.max(current.accumulatedChainTokens, floor.accumulatedChainTokens),
    ...((current.chainId ?? floor.chainId) ? { chainId: current.chainId ?? floor.chainId } : {}),
  };
}

export async function prepareSubagentContinuationAccounting(params: {
  enabled: boolean;
  childSessionKey: string;
  childRunId: string;
  requesterSessionKey: string;
  task: string;
  queueCutoff: QueuedDelegateCutoff;
  cfg: { session?: { store?: unknown } };
  loadEntry: (
    sessionKey: string,
    options?: { refresh?: boolean },
  ) => ChainTokenEntry | undefined | Promise<ChainTokenEntry | undefined>;
  invalidateSessionEntry: (sessionKey: string) => void;
}): Promise<{
  isContinuationChainDelegate: boolean;
  childChainTokensToFold: number;
  childChainFold?: SubagentChildChainFold;
  parentChainTokensToFold: number;
  buildChildContinuationSpawnState: (count: number) => Promise<{
    count: number;
    startedAt: number;
    tokens: number;
    chainId: string;
  }>;
}> {
  const isContinuationChainDelegate = CONTINUATION_CHAIN_HOP_PATTERN.test(params.task);
  let childChainTokensToFold = 0;
  let childChainFold: SubagentChildChainFold | undefined;
  let parentChainTokensToFold = 0;

  if (params.enabled && isContinuationChainDelegate) {
    let childEntry = await params.loadEntry(params.childSessionKey);
    const hasTokenData =
      typeof childEntry?.inputTokens === "number" || typeof childEntry?.outputTokens === "number";
    if (!hasTokenData) {
      await new Promise((resolve) => {
        setTimeout(resolve, 150);
      });
      childEntry = await params.loadEntry(params.childSessionKey, { refresh: true });
      if (
        typeof childEntry?.inputTokens !== "number" &&
        typeof childEntry?.outputTokens !== "number"
      ) {
        defaultRuntime.log(
          `[subagent-chain-hop] Token data unavailable for ${params.childSessionKey} after retry, proceeding with zero token accumulation`,
        );
      }
    }
    const accumulatedChildTokens =
      (typeof childEntry?.inputTokens === "number" ? childEntry.inputTokens : 0) +
      (typeof childEntry?.outputTokens === "number" ? childEntry.outputTokens : 0);
    if (accumulatedChildTokens > 0) {
      const configuredSessionStore =
        typeof params.cfg.session?.store === "string" ? params.cfg.session.store : undefined;
      const parentAgentId = resolveAgentIdFromSessionKey(params.requesterSessionKey);
      const parentStorePath = resolveSessionStorePathCore(configuredSessionStore, {
        agentId: parentAgentId,
      });
      try {
        const parentEntry = await updateSessionEntry(
          {
            agentId: parentAgentId,
            sessionKey: params.requesterSessionKey,
            storePath: parentStorePath,
          },
          (entry) => ({
            continuationChainTokens:
              (typeof entry.continuationChainTokens === "number"
                ? entry.continuationChainTokens
                : 0) + accumulatedChildTokens,
          }),
          { requireWriteSuccess: true },
        );
        if (!parentEntry) {
          throw new Error(`requester entry not found: ${params.requesterSessionKey}`);
        }
        params.invalidateSessionEntry(params.requesterSessionKey);
      } catch (error) {
        parentChainTokensToFold = accumulatedChildTokens;
        defaultRuntime.log(
          `[subagent-chain-hop] Failed to persist token accumulation for ${params.requesterSessionKey}: ${String(error)}`,
        );
      }

      const childAgentId = resolveAgentIdFromSessionKey(params.childSessionKey);
      const childScope: ContinuationChainChargeScope = {
        agentId: childAgentId,
        sessionKey: params.childSessionKey,
        storePath: resolveSessionStorePathCore(configuredSessionStore, { agentId: childAgentId }),
      };
      // The child's cost is this completion's event: its receipt rides the same entry
      // commit, so a replayed completion charges nothing a second time.
      const cohort = {
        cohortId: continuationFoldEventCohortId(params.childSessionKey, params.childRunId),
        amount: accumulatedChildTokens,
      };
      const expectedTarget = childEntry?.sessionId
        ? {
            sessionId: childEntry.sessionId,
            chainId: childEntry.continuationChainId,
          }
        : undefined;
      try {
        // Consult custody BEFORE charging so a replay after session/chain replacement sees
        // the durable paid/held witness and never charges the replacement entry, while leaving
        // the cohort unminted if the direct write throws so the catch block binds queued delegates.
        let existingCohort:
          | Awaited<ReturnType<typeof listContinuationFoldCohorts>>[number]
          | undefined;
        try {
          existingCohort = (
            await listContinuationFoldCohorts({
              states: ["unpaid", "paying", "held", "paid"],
            })
          ).find((item) => item.cohortId === cohort.cohortId);
        } catch {
          // Custody unavailable: fall back to direct agent-DB receipted charge.
        }

        if (existingCohort?.state === "paid" || existingCohort?.state === "held") {
          defaultRuntime.log(
            `[subagent-chain-hop] Ignoring replayed child chain cost ${cohort.cohortId} for ${params.childSessionKey}: durable witness is ${existingCohort.state}`,
          );
        } else if (existingCohort?.state === "unpaid") {
          await payContinuationFoldCohorts({
            scope: childScope,
            cohortIds: [cohort.cohortId],
            ...(expectedTarget ? { expectedTarget } : {}),
          });
          params.invalidateSessionEntry(params.childSessionKey);
        } else if (!existingCohort) {
          const chargeResult = await chargeContinuationChainFold(
            childScope,
            [cohort],
            expectedTarget ? { expectedTarget } : undefined,
          );
          if (!chargeResult.entry) {
            throw new Error(`child entry not found: ${params.childSessionKey}`);
          }
          const recordWitness = async () => {
            try {
              await annotateContinuationFoldCohort({
                ownerSessionKey: params.childSessionKey,
                cohortId: cohort.cohortId,
                amount: accumulatedChildTokens,
                records: [],
                ...(expectedTarget?.sessionId ? { targetSessionId: expectedTarget.sessionId } : {}),
                ...(expectedTarget?.chainId ? { targetChainId: expectedTarget.chainId } : {}),
                now: Date.now(),
              });
              await payContinuationFoldCohorts({
                scope: childScope,
                cohortIds: [cohort.cohortId],
                ...(expectedTarget ? { expectedTarget } : {}),
              });
            } catch {
              // Best-effort witness when custody is unavailable.
            }
          };
          if (chargeResult.refusalReason === "receipt-window-full") {
            await recordWitness();
            childChainTokensToFold = accumulatedChildTokens;
            childChainFold = {
              cohortId: cohort.cohortId,
              owed: () => accumulatedChildTokens,
              charge: async () => {},
            };
            defaultRuntime.log(
              `[subagent-chain-hop] Held child chain cost ${cohort.cohortId} for ${params.childSessionKey} (${chargeResult.refusalReason}); recorded durable held debt and counted in child budget`,
            );
          } else if (chargeResult.refusalReason) {
            await recordWitness();
            defaultRuntime.log(
              `[subagent-chain-hop] Refused child chain cost ${cohort.cohortId} for ${params.childSessionKey} (${chargeResult.refusalReason}); held durably and not charging again`,
            );
          } else {
            await recordWitness();
            params.invalidateSessionEntry(params.childSessionKey);
          }
        }
      } catch (error) {
        childChainTokensToFold = accumulatedChildTokens;
        let owed = accumulatedChildTokens;
        childChainFold = {
          cohortId: cohort.cohortId,
          owed: () => owed,
          charge: async () => {
            if (owed === 0) {
              return;
            }
            try {
              const payment = await payContinuationFoldCohorts({
                scope: childScope,
                cohortIds: [cohort.cohortId],
                ...(expectedTarget ? { expectedTarget } : {}),
              });
              if (payment.charged.some((charged) => charged.cohortId === cohort.cohortId)) {
                owed = 0;
              }
            } catch (chargeError) {
              defaultRuntime.log(
                `[subagent-chain-hop] Chain cost ${cohort.cohortId} for ${params.childSessionKey} stays owed: ${String(chargeError)}`,
              );
            }
          },
        };
        const annotated = await annotateQueuedDelegatesChainTokensFold(
          params.childSessionKey,
          accumulatedChildTokens,
          params.queueCutoff,
          cohort.cohortId,
          expectedTarget,
        );
        defaultRuntime.log(
          `[subagent-chain-hop] Failed to persist child chain cost for ${params.childSessionKey}; folding ${accumulatedChildTokens} into the live drain cost basis and annotating ${annotated.length} queued delegate(s) for restart recovery: ${String(error)}`,
        );
      }
    }
  }

  let fallbackChildContinuationChainId: string | undefined;
  const buildChildContinuationSpawnState = async (count: number) => {
    // Read what is owed before the entry: a charge landing in between is then counted twice,
    // never missed.
    const owed = childChainFold?.owed() ?? 0;
    const childEntry = await params.loadEntry(params.childSessionKey);
    return {
      count,
      startedAt: childEntry?.continuationChainStartedAt ?? Date.now(),
      tokens: (childEntry?.continuationChainTokens ?? 0) + owed,
      chainId:
        childEntry?.continuationChainId ?? (fallbackChildContinuationChainId ??= generateChainId()),
    };
  };

  return {
    isContinuationChainDelegate,
    childChainTokensToFold,
    ...(childChainFold ? { childChainFold } : {}),
    parentChainTokensToFold,
    buildChildContinuationSpawnState,
  };
}
