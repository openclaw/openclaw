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
  UNNAMED_ROOT_REQUESTER_CHAIN_ID,
} from "../auto-reply/continuation/delegate-fold-payment.js";
import { annotateQueuedDelegatesChainTokensFold } from "../auto-reply/continuation/delegate-store.js";
import { resolveAgentIdFromSessionKey, resolveSessionStorePathCore } from "../config/sessions.js";
import { generateChainId } from "../infra/secure-random.js";
import { defaultRuntime } from "../runtime.js";

const CONTINUATION_CHAIN_HOP_PATTERN = /\[continuation:chain-hop:(\d+)\]/;

export class ContinuationFoldHoldPersistenceError extends Error {
  readonly cohortId: string;
  readonly holdReason: string;
  constructor(cohortId: string, holdReason: string, cause: unknown) {
    super(
      `Failed to persist durable continuation fold hold ${cohortId} (${holdReason}): ${String(cause)}`,
      { cause },
    );
    this.name = "ContinuationFoldHoldPersistenceError";
    this.cohortId = cohortId;
    this.holdReason = holdReason;
  }
}

export function isContinuationFoldHoldPersistenceError(
  error: unknown,
): error is ContinuationFoldHoldPersistenceError {
  return error instanceof ContinuationFoldHoldPersistenceError;
}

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
  lifecycleRevision?: string;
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
  /** Durable original child identity from the run's own completion record; never derived from the current occupant. */
  childSessionIdentity?: {
    sessionId?: string;
    lifecycleRevision?: string;
    continuationChainId?: string;
  };
  /** Durable original child run usage (input + output tokens) from the run's own completion record. */
  childUsageTokens?: number;
  /** Durable marker that usage counters were absent at terminal completion; never fill from later live counters. */
  childUsageAbsentAtTerminal?: boolean;
  requesterSessionKey: string;
  requesterAgentId?: string;
  /** Pinned requester incarnation (from a leased recovery admission) so accounting never debits a replacement. */
  expectedRequesterTarget?: {
    sessionId?: string;
    chainId?: string;
    lifecycleRevision?: string;
  };
  /** When true, the requester incarnation could not be proven; commit the requester cohort visibly held and never debit. */
  requesterIdentityUnproven?: boolean;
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
  childChainFoldHeld?: {
    cohortId: string;
    reason: string;
    amountUnknown: boolean;
  };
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
  let childChainFoldHeld:
    | {
        cohortId: string;
        reason: string;
        amountUnknown: boolean;
      }
    | undefined;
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
    const expectedTarget =
      params.childSessionIdentity?.sessionId && params.childSessionIdentity.continuationChainId
        ? {
            sessionId: params.childSessionIdentity.sessionId,
            chainId: params.childSessionIdentity.continuationChainId,
            ...(params.childSessionIdentity.lifecycleRevision
              ? { lifecycleRevision: params.childSessionIdentity.lifecycleRevision }
              : {}),
          }
        : undefined;
    const childEntryMatchesExpected =
      Boolean(expectedTarget) &&
      Boolean(childEntry?.sessionId) &&
      childEntry?.sessionId === expectedTarget!.sessionId &&
      childEntry?.continuationChainId === expectedTarget!.chainId &&
      (childEntry?.lifecycleRevision ?? undefined) ===
        (expectedTarget!.lifecycleRevision ?? undefined);
    const durableUsageTokens =
      typeof params.childUsageTokens === "number" &&
      Number.isSafeInteger(params.childUsageTokens) &&
      params.childUsageTokens >= 0
        ? params.childUsageTokens
        : undefined;
    // A recorded durable zero (`childUsageTokens === 0`) is authoritative evidence of zero
    // obligation: settle with no charge and never consult live counters or mint a hold.
    const recordedZeroObligation = durableUsageTokens === 0;
    // Original obligation amount comes ONLY from durable terminal usage (`childUsageTokens`).
    // Absent durable usage (whether flagged `usageAbsentAtTerminal` or legacy/R14/fleet unflagged)
    // is NEVER filled from live counters -> durable `amountUnknown` HOLD.
    const accumulatedChildTokens = durableUsageTokens ?? 0;
    const occupantMismatched =
      !recordedZeroObligation && Boolean(expectedTarget) && !childEntryMatchesExpected;
    const missingUsageOnMatchingIncarnation =
      !recordedZeroObligation &&
      durableUsageTokens === undefined &&
      (params.childUsageAbsentAtTerminal === true || childEntryMatchesExpected);
    // Missing durable chain binding (e.g. R7 / fleet record without continuationChainId):
    // NEVER infer a chain binding from the current session; persist a durable discoverable HOLD.
    const missingBinding = !recordedZeroObligation && !expectedTarget;
    if (
      accumulatedChildTokens > 0 ||
      occupantMismatched ||
      missingUsageOnMatchingIncarnation ||
      missingBinding
    ) {
      const amountUnknown = accumulatedChildTokens === 0;
      const recordedAmount = accumulatedChildTokens > 0 ? accumulatedChildTokens : 1;
      const configuredSessionStore =
        typeof params.cfg.session?.store === "string" ? params.cfg.session.store : undefined;
      const parentAgentId =
        params.requesterAgentId ?? resolveAgentIdFromSessionKey(params.requesterSessionKey);
      const parentStorePath = resolveSessionStorePathCore(configuredSessionStore, {
        agentId: parentAgentId,
      });
      const parentScope: ContinuationChainChargeScope = {
        agentId: parentAgentId,
        sessionKey: params.requesterSessionKey,
        storePath: parentStorePath,
      };
      const requesterEntry =
        params.requesterIdentityUnproven || params.expectedRequesterTarget
          ? undefined
          : await params.loadEntry(params.requesterSessionKey);
      const reqCohortId = continuationFoldRequesterCohortId(
        params.childSessionKey,
        params.childRunId,
      );
      // Both named requesters AND unnamed root requesters (sessionId present, no continuationChainId)
      // get a durable paired requester settlement record committed atomically with the child cohort.
      const requesterTarget = params.requesterIdentityUnproven
        ? undefined
        : params.expectedRequesterTarget?.sessionId
          ? {
              sessionId: params.expectedRequesterTarget.sessionId,
              chainId: params.expectedRequesterTarget.chainId || UNNAMED_ROOT_REQUESTER_CHAIN_ID,
              ...(params.expectedRequesterTarget.lifecycleRevision
                ? { lifecycleRevision: params.expectedRequesterTarget.lifecycleRevision }
                : {}),
            }
          : requesterEntry?.sessionId
            ? {
                sessionId: requesterEntry.sessionId,
                chainId: requesterEntry.continuationChainId || UNNAMED_ROOT_REQUESTER_CHAIN_ID,
                ...(requesterEntry.lifecycleRevision
                  ? { lifecycleRevision: requesterEntry.lifecycleRevision }
                  : {}),
              }
            : undefined;
      const requesterCohort = params.requesterIdentityUnproven
        ? {
            cohortId: reqCohortId,
            ownerSessionKey: params.requesterSessionKey,
            ...(params.expectedRequesterTarget?.sessionId
              ? { targetSessionId: params.expectedRequesterTarget.sessionId }
              : {}),
            ...(params.expectedRequesterTarget?.chainId
              ? { targetChainId: params.expectedRequesterTarget.chainId }
              : {}),
            ...(params.expectedRequesterTarget?.lifecycleRevision
              ? { targetLifecycleRevision: params.expectedRequesterTarget.lifecycleRevision }
              : {}),
            targetAgentId: parentAgentId,
            initialState: "held" as const,
            initialPayer: "requester-incarnation-unproven",
          }
        : requesterTarget
          ? {
              cohortId: reqCohortId,
              ownerSessionKey: params.requesterSessionKey,
              targetSessionId: requesterTarget.sessionId,
              targetChainId: requesterTarget.chainId,
              ...(requesterTarget.lifecycleRevision
                ? { targetLifecycleRevision: requesterTarget.lifecycleRevision }
                : {}),
              targetAgentId: parentAgentId,
            }
          : undefined;

      const payRequesterCohort = async () => {
        if (params.requesterIdentityUnproven || !requesterTarget) {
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
          } else if (reqPayment.uncharged.some((uncharged) => uncharged.cohortId === reqCohortId)) {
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
        amount: recordedAmount,
      };
      let lookupFailed = false;
      let existingCohort:
        | Awaited<ReturnType<typeof listContinuationFoldCohorts>>[number]
        | undefined;
      if (!expectedTarget || occupantMismatched || missingUsageOnMatchingIncarnation) {
        // Missing durable original binding, replacement/rewound occupant, OR genuinely absent usage
        // on a matching incarnation: HOLD atomically (preserving any existing unpaid row's original
        // amount, or recording the durable original amount / explicit `amountUnknown` when absent).
        lookupFailed = true;
        const holdPayer = !expectedTarget
          ? "missing-child-identity"
          : occupantMismatched
            ? "target-incarnation-mismatch"
            : "usage-unavailable";
        let alreadyPaid = false;
        try {
          const holdResult = await annotateContinuationFoldCohort({
            ownerSessionKey: params.childSessionKey,
            cohortId: cohort.cohortId,
            amount: recordedAmount,
            ...(amountUnknown ? { amountUnknown: true } : {}),
            records: [],
            initialState: "held",
            initialPayer: holdPayer,
            ...(expectedTarget
              ? {
                  targetSessionId: expectedTarget.sessionId,
                  targetChainId: expectedTarget.chainId,
                  ...(expectedTarget.lifecycleRevision
                    ? { targetLifecycleRevision: expectedTarget.lifecycleRevision }
                    : {}),
                }
              : {
                  ...(params.childSessionIdentity?.sessionId
                    ? { targetSessionId: params.childSessionIdentity.sessionId }
                    : {}),
                  ...(params.childSessionIdentity?.lifecycleRevision
                    ? { targetLifecycleRevision: params.childSessionIdentity.lifecycleRevision }
                    : {}),
                }),
            ...(requesterCohort ? { requesterCohort } : {}),
            now: Date.now(),
          });
          if (holdResult.outcome === "exists" && holdResult.existingState === "paid") {
            alreadyPaid = true;
            await payRequesterCohort();
          }
        } catch (holdError) {
          defaultRuntime.log(
            `[subagent-chain-hop] Failed to persist ${holdPayer} hold for ${cohort.cohortId}: ${String(holdError)}`,
          );
          throw new ContinuationFoldHoldPersistenceError(cohort.cohortId, holdPayer, holdError);
        }
        if (!alreadyPaid) {
          childChainTokensToFold = accumulatedChildTokens;
          childChainFold = {
            cohortId: cohort.cohortId,
            owed: () => accumulatedChildTokens,
            charge: async () => {},
          };
          childChainFoldHeld = {
            cohortId: cohort.cohortId,
            reason: holdPayer,
            amountUnknown,
          };
          defaultRuntime.log(
            `[subagent-chain-hop] Held child chain cost ${cohort.cohortId} for ${params.childSessionKey}: ${holdPayer}${amountUnknown ? " (amount unknown)" : ""}`,
          );
        }
      } else {
        try {
          // 1. ONE atomic lookup + paired (child, requester) intent decision in a single SQLite
          //    transaction: there is ZERO crash window between an empty lookup and annotation.
          const decision = await annotateContinuationFoldCohort({
            ownerSessionKey: params.childSessionKey,
            cohortId: cohort.cohortId,
            amount: accumulatedChildTokens,
            records: [],
            targetSessionId: expectedTarget.sessionId,
            targetChainId: expectedTarget.chainId,
            ...(expectedTarget.lifecycleRevision
              ? { targetLifecycleRevision: expectedTarget.lifecycleRevision }
              : {}),
            ...(requesterCohort ? { requesterCohort } : {}),
            now: Date.now(),
          });
          if (decision.outcome === "exists") {
            existingCohort = decision.existingCohort;
          }
        } catch (lookupError) {
          lookupFailed = true;
          // Commit a crash-durable `held` obligation in ONE atomic SQLite transaction (works for
          // both new AND existing `unpaid` rows + paired requester with zero `unpaid` window).
          let alreadyPaid = (childEntry?.continuationChainFoldReceipts ?? []).includes(
            continuationFoldReceiptId({
              cohortId: cohort.cohortId,
              sessionId: expectedTarget.sessionId,
              chainId: expectedTarget.chainId,
              ...(expectedTarget.lifecycleRevision
                ? { lifecycleRevision: expectedTarget.lifecycleRevision }
                : {}),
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
              targetSessionId: expectedTarget.sessionId,
              targetChainId: expectedTarget.chainId,
              ...(expectedTarget.lifecycleRevision
                ? { targetLifecycleRevision: expectedTarget.lifecycleRevision }
                : {}),
              now: Date.now(),
            });
            if (holdResult.outcome === "exists" && holdResult.existingState === "paid") {
              alreadyPaid = true;
            }
          } catch (holdError) {
            defaultRuntime.log(
              `[subagent-chain-hop] Failed to persist durable hold for ${cohort.cohortId}: ${String(holdError)}`,
            );
            if (!alreadyPaid) {
              throw new ContinuationFoldHoldPersistenceError(
                cohort.cohortId,
                "witness-lookup-failed",
                holdError,
              );
            }
          }
          if (!alreadyPaid) {
            childChainFoldHeld = {
              cohortId: cohort.cohortId,
              reason: "witness-lookup-failed",
              amountUnknown: false,
            };
            childChainTokensToFold = accumulatedChildTokens;
            childChainFold = {
              cohortId: cohort.cohortId,
              owed: () => accumulatedChildTokens,
              charge: async () => {},
            };
          }
          defaultRuntime.log(
            `[subagent-chain-hop] Held child chain cost ${cohort.cohortId} for ${params.childSessionKey}: witness lookup/annotate failed (${String(lookupError)})`,
          );
        }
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
              existingCohort.targetChainId !== expectedTarget.chainId ||
              (existingCohort.targetLifecycleRevision ?? undefined) !==
                (expectedTarget.lifecycleRevision ?? undefined))
          ) {
            // If the original target entry ALREADY carries the exact bound receipt for
            // `existingCohort`, settle it to `paid` (and settle paired requester if any).
            const sameOriginalTarget =
              Boolean(existingCohort.targetSessionId && existingCohort.targetChainId) &&
              expectedTarget?.sessionId === existingCohort.targetSessionId &&
              expectedTarget?.chainId === existingCohort.targetChainId &&
              (expectedTarget?.lifecycleRevision ?? undefined) ===
                (existingCohort.targetLifecycleRevision ?? undefined);
            const hasOriginalReceipt =
              sameOriginalTarget &&
              (childEntry?.continuationChainFoldReceipts ?? []).includes(
                continuationFoldReceiptId({
                  cohortId: existingCohort.cohortId,
                  sessionId: existingCohort.targetSessionId!,
                  chainId: existingCohort.targetChainId!,
                  ...(existingCohort.targetLifecycleRevision
                    ? { lifecycleRevision: existingCohort.targetLifecycleRevision }
                    : {}),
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
            // 2. Child + paired requester intents are already durably committed by step 1's
            //    atomic decision; drive child settlement through payContinuationFoldCohorts.
            const payment = await payContinuationFoldCohorts({
              scope: childScope,
              cohortIds: [cohort.cohortId],
              ...(expectedTarget ? { expectedTarget } : {}),
            });
            if (payment.charged.some((charged) => charged.cohortId === cohort.cohortId)) {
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
          if (requesterCohort) {
            await payRequesterCohort();
          }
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
    ...(childChainFoldHeld ? { childChainFoldHeld } : {}),
    parentChainTokensToFold,
    buildChildContinuationSpawnState,
  };
}
