import {
  annotateContinuationFoldCohort,
  listContinuationFoldCohorts,
  releaseContinuationFoldPayment,
} from "../auto-reply/continuation/custody/custody-store.js";
import type { QueuedDelegateCutoff } from "../auto-reply/continuation/delegate-flow-store.js";
import {
  CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT,
  type ContinuationChainChargeScope,
  continuationFoldEventCohortId,
  continuationFoldReceiptId,
  continuationFoldRequesterCohortId,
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
  continuationChainFoldReceipts?: string[];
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
      const parentScope: ContinuationChainChargeScope = {
        agentId: parentAgentId,
        sessionKey: params.requesterSessionKey,
        storePath: parentStorePath,
      };
      const requesterEntry = await params.loadEntry(params.requesterSessionKey);
      const reqCohortId = continuationFoldRequesterCohortId(
        params.childSessionKey,
        params.childRunId,
      );
      const requesterTarget =
        requesterEntry?.sessionId && requesterEntry.continuationChainId
          ? {
              sessionId: requesterEntry.sessionId,
              chainId: requesterEntry.continuationChainId,
            }
          : undefined;
      const requesterCohort = requesterTarget
        ? {
            cohortId: reqCohortId,
            ownerSessionKey: params.requesterSessionKey,
            targetSessionId: requesterTarget.sessionId,
            targetChainId: requesterTarget.chainId,
          }
        : undefined;

      const payRequesterCohort = async () => {
        if (!requesterTarget) {
          return;
        }
        try {
          const reqPayment = await payContinuationFoldCohorts({
            scope: parentScope,
            cohortIds: [reqCohortId],
            expectedTarget: requesterTarget,
          });
          if (reqPayment.charged.some((charged) => charged.cohortId === reqCohortId)) {
            params.invalidateSessionEntry(params.requesterSessionKey);
          } else {
            parentChainTokensToFold = accumulatedChildTokens;
          }
        } catch (error) {
          parentChainTokensToFold = accumulatedChildTokens;
          defaultRuntime.log(
            `[subagent-chain-hop] Failed to persist token accumulation for ${params.requesterSessionKey}: ${String(error)}`,
          );
        }
      };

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
      let childPaidFreshAmount = 0;
      let lookupFailed = false;
      let existingCohort:
        | Awaited<ReturnType<typeof listContinuationFoldCohorts>>[number]
        | undefined;
      try {
        // 1. Witness lookup FIRST: errors are NEVER swallowed (unknown != no witness).
        existingCohort = (
          await listContinuationFoldCohorts({
            states: ["unpaid", "paying", "held", "paid"],
          })
        ).find((item) => item.cohortId === cohort.cohortId);
      } catch (lookupError) {
        lookupFailed = true;
        // Commit a crash-durable `held` obligation in ONE atomic SQLite transaction (works for
        // both new AND existing `unpaid` rows with zero intermediate `unpaid` window).
        let alreadyPaid =
          Boolean(expectedTarget?.sessionId && expectedTarget.chainId) &&
          (childEntry?.continuationChainFoldReceipts ?? []).includes(
            continuationFoldReceiptId({
              cohortId: cohort.cohortId,
              sessionId: expectedTarget!.sessionId,
              chainId: expectedTarget!.chainId,
              amount: accumulatedChildTokens,
            }),
          );
        try {
          const holdResult = await annotateContinuationFoldCohort({
            ownerSessionKey: params.childSessionKey,
            cohortId: cohort.cohortId,
            amount: accumulatedChildTokens,
            records: [],
            initialState: "held",
            initialPayer: "witness-lookup-failed",
            ...(expectedTarget?.sessionId ? { targetSessionId: expectedTarget.sessionId } : {}),
            ...(expectedTarget?.chainId ? { targetChainId: expectedTarget.chainId } : {}),
            now: Date.now(),
          });
          if (holdResult.outcome === "exists" && holdResult.existingState === "paid") {
            alreadyPaid = true;
          }
        } catch (holdError) {
          defaultRuntime.log(
            `[subagent-chain-hop] Failed to persist durable hold for ${cohort.cohortId}: ${String(holdError)}`,
          );
        }
        if (!alreadyPaid) {
          childChainTokensToFold = accumulatedChildTokens;
          childChainFold = {
            cohortId: cohort.cohortId,
            owed: () => accumulatedChildTokens,
            charge: async () => {},
          };
        }
        defaultRuntime.log(
          `[subagent-chain-hop] Held child chain cost ${cohort.cohortId} for ${params.childSessionKey}: witness lookup failed (${String(lookupError)})`,
        );
      }

      if (!lookupFailed) {
        try {
          if (existingCohort?.state === "paid") {
            // Child is already settled; complete any outstanding paired requester settlement once.
            await payRequesterCohort();
            defaultRuntime.log(
              `[subagent-chain-hop] Ignoring replayed child chain cost ${cohort.cohortId} for ${params.childSessionKey}: durable witness is paid`,
            );
          } else if (existingCohort?.state === "held") {
            defaultRuntime.log(
              `[subagent-chain-hop] Ignoring replayed child chain cost ${cohort.cohortId} for ${params.childSessionKey}: durable witness is held`,
            );
          } else if (existingCohort?.state === "paying") {
            defaultRuntime.log(
              `[subagent-chain-hop] Child chain cost ${cohort.cohortId} for ${params.childSessionKey} is already in-flight (paying); not charging again`,
            );
          } else if (
            existingCohort?.state === "unpaid" &&
            (existingCohort.amount !== accumulatedChildTokens ||
              !expectedTarget?.sessionId ||
              !expectedTarget.chainId ||
              existingCohort.targetSessionId !== expectedTarget.sessionId ||
              existingCohort.targetChainId !== expectedTarget.chainId)
          ) {
            // If the original target entry ALREADY carries the exact bound receipt for
            // `existingCohort`, settle it to `paid` (and settle paired requester if any).
            const sameOriginalTarget =
              Boolean(existingCohort.targetSessionId && existingCohort.targetChainId) &&
              expectedTarget?.sessionId === existingCohort.targetSessionId &&
              expectedTarget?.chainId === existingCohort.targetChainId;
            const hasOriginalReceipt =
              sameOriginalTarget &&
              (childEntry?.continuationChainFoldReceipts ?? []).includes(
                continuationFoldReceiptId({
                  cohortId: existingCohort.cohortId,
                  sessionId: existingCohort.targetSessionId!,
                  chainId: existingCohort.targetChainId!,
                  amount: existingCohort.amount,
                }),
              );
            if (hasOriginalReceipt) {
              await payContinuationFoldCohorts({
                scope: childScope,
                cohortIds: [cohort.cohortId],
                ...(expectedTarget ? { expectedTarget } : {}),
              });
              await payRequesterCohort();
              defaultRuntime.log(
                `[subagent-chain-hop] Settled already-receipted child chain cost ${cohort.cohortId} for ${params.childSessionKey} (stored amount=${existingCohort.amount}) without re-charging`,
              );
            } else {
              // Direct replay against a replacement target or changed amount without receipt:
              // HOLD the original durable intent (and paired requester intent) atomically.
              await releaseContinuationFoldPayment({
                cohortIds: requesterCohort ? [cohort.cohortId, reqCohortId] : [cohort.cohortId],
                from: "unpaid",
                to: "held",
                payer: "direct-replay-mismatch",
                now: Date.now(),
              });
              defaultRuntime.log(
                `[subagent-chain-hop] Held conflicting direct replay ${cohort.cohortId} for ${params.childSessionKey} (stored amount=${existingCohort.amount} vs ${accumulatedChildTokens}); not charging`,
              );
            }
          } else {
            // 2. ONE atomic custody decision: commit child intent AND paired requester settlement
            //    intent together BEFORE any agent-DB charge, then drive through payContinuationFoldCohorts.
            if (!existingCohort) {
              await annotateContinuationFoldCohort({
                ownerSessionKey: params.childSessionKey,
                cohortId: cohort.cohortId,
                amount: accumulatedChildTokens,
                records: [],
                ...(expectedTarget?.sessionId ? { targetSessionId: expectedTarget.sessionId } : {}),
                ...(expectedTarget?.chainId ? { targetChainId: expectedTarget.chainId } : {}),
                ...(requesterCohort ? { requesterCohort } : {}),
                now: Date.now(),
              });
            }
            const payment = await payContinuationFoldCohorts({
              scope: childScope,
              cohortIds: [cohort.cohortId],
              ...(expectedTarget ? { expectedTarget } : {}),
            });
            if (payment.charged.some((charged) => charged.cohortId === cohort.cohortId)) {
              // Use the exact amount settled for the child, never a recomputed interleaved amount.
              childPaidFreshAmount = payment.addedTokens;
              params.invalidateSessionEntry(params.childSessionKey);
              if (requesterCohort) {
                await payRequesterCohort();
              }
            } else {
              const after = (
                await listContinuationFoldCohorts({
                  states: ["unpaid", "paying", "held", "paid"],
                })
              ).find((item) => item.cohortId === cohort.cohortId);
              if (after?.state === "held") {
                const latestEntry = await params.loadEntry(params.childSessionKey, {
                  refresh: true,
                });
                const receiptCount = latestEntry?.continuationChainFoldReceipts?.length ?? 0;
                const sameTarget =
                  Boolean(expectedTarget?.sessionId) &&
                  Boolean(expectedTarget?.chainId) &&
                  latestEntry?.sessionId === expectedTarget?.sessionId &&
                  latestEntry?.continuationChainId === expectedTarget?.chainId;
                if (sameTarget && receiptCount >= CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT) {
                  childChainTokensToFold = accumulatedChildTokens;
                  childChainFold = {
                    cohortId: cohort.cohortId,
                    owed: () => accumulatedChildTokens,
                    charge: async () => {},
                  };
                  defaultRuntime.log(
                    `[subagent-chain-hop] Held child chain cost ${cohort.cohortId} for ${params.childSessionKey} (receipt-window-full); recorded durable held debt and counted in child budget`,
                  );
                } else {
                  // Child was refused/held (mismatch/conflicting); hold paired requester intent too.
                  if (requesterCohort) {
                    await releaseContinuationFoldPayment({
                      cohortIds: [reqCohortId],
                      from: "unpaid",
                      to: "held",
                      payer: "child-cohort-held",
                      now: Date.now(),
                    });
                  }
                  defaultRuntime.log(
                    `[subagent-chain-hop] Refused child chain cost ${cohort.cohortId} for ${params.childSessionKey}; held durably and not charging again`,
                  );
                }
              } else {
                throw new Error(`child chain cost write did not land: ${params.childSessionKey}`);
              }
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
          let annotated: readonly string[] = [];
          try {
            annotated = await annotateQueuedDelegatesChainTokensFold(
              params.childSessionKey,
              accumulatedChildTokens,
              params.queueCutoff,
              cohort.cohortId,
              expectedTarget,
            );
          } catch (annotateError) {
            defaultRuntime.log(
              `[subagent-chain-hop] Failed to annotate queued delegates for ${params.childSessionKey}: ${String(annotateError)}`,
            );
          }
          defaultRuntime.log(
            `[subagent-chain-hop] Failed to persist child chain cost for ${params.childSessionKey}; folding ${accumulatedChildTokens} into the live drain cost basis and annotating ${annotated.length} queued delegate(s) for restart recovery: ${String(error)}`,
          );
        }
      }

      // 3. Fallback for unnamed root requesters (without continuationChainId): increment ONLY
      //    after the child's applied receipt is durable, using the exact `childPaidFreshAmount`.
      if (!requesterCohort && childPaidFreshAmount > 0) {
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
                  : 0) + childPaidFreshAmount,
            }),
            { requireWriteSuccess: true },
          );
          if (!parentEntry) {
            throw new Error(`requester entry not found: ${params.requesterSessionKey}`);
          }
          params.invalidateSessionEntry(params.requesterSessionKey);
        } catch (error) {
          parentChainTokensToFold = childPaidFreshAmount;
          defaultRuntime.log(
            `[subagent-chain-hop] Failed to persist token accumulation for ${params.requesterSessionKey}: ${String(error)}`,
          );
        }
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
