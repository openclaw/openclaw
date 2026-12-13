// Pays chain-cost fold cohorts across the two databases they span. The shared
// state database records a payer's intent; the child session's entry in its
// agent database takes the deficit and the cohort's receipt in one commit; the
// intent is then settled. Recovery decides a dead payer's intent only by that
// exact receipt, never by the token count.
import crypto from "node:crypto";
import { loadSessionEntry, updateSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  claimContinuationFoldPayment,
  listContinuationFoldCohorts,
  releaseContinuationFoldPayment,
  settleContinuationFoldPayment,
} from "./custody/custody-store.js";
import type {
  ContinuationFoldCohort,
  ContinuationFoldPaymentClaim,
} from "./custody/custody-store.types.js";

const log = createSubsystemLogger("continuation/fold-payment");

/** Receipts kept per session entry; an absent receipt proves nothing once this many exist. */
export const CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT = 64;

// Payers this process is running now; any other payer's intent belongs to a payer that died.
const payersInFlight = new Set<string>();

/** The child session whose chain a cohort is owed to, and the store its entry lives in. */
export type ContinuationChainChargeScope = {
  sessionKey: string;
  storePath: string;
  agentId?: string;
};

export type ContinuationFoldPayment = {
  /** Cohorts the entry now carries, charged here or by an earlier commit. */
  charged: readonly ContinuationFoldCohort[];
  /** Cohorts this payer claimed whose charge did not land; they stay owed. */
  uncharged: readonly ContinuationFoldCohort[];
  /**
   * Cohorts skipped because another payer holds them (`paying`) or they are `held`,
   * excluding any `paying` cohort whose exact bound receipt is already on the entry.
   */
  skippedOwed: readonly ContinuationFoldCohort[];
  /** Deficit this payment moved into the entry, counting a charge whose answer was lost. */
  addedTokens: number;
  /** Committed token count read from the matching target entry before charging, if readable. */
  committedEntryTokens?: number;
};

export type ContinuationFoldChargeTarget = {
  sessionId: string;
  chainId?: string;
};

export type ContinuationFoldChargeRefusalReason =
  | "target-mismatch"
  | "receipt-window-full"
  | "conflicting-receipt";

const NO_PAYMENT: ContinuationFoldPayment = {
  charged: [],
  uncharged: [],
  skippedOwed: [],
  addedTokens: 0,
};

export function sumFoldCohorts(cohorts: readonly Pick<ContinuationFoldCohort, "amount">[]) {
  return cohorts.reduce((sum, cohort) => sum + cohort.amount, 0);
}

/** The cohort of one completion's unwritten chain cost; a replay derives the same ID. */
export function continuationFoldEventCohortId(childSessionKey: string, runId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${childSessionKey}\0${runId}`)
    .digest("hex")
    .slice(0, 32);
  return `continuation-fold-${digest}`;
}

/**
 * Exact receipt token bound to session identity, chain identity, and debt identity
 * (`cohortId` + `amount`). Validated before accepting any receipt or applying a delta.
 */
export function continuationFoldReceiptId(params: {
  cohortId: string;
  sessionId: string;
  chainId?: string;
  amount: number;
}): string {
  const binding = crypto
    .createHash("sha256")
    .update(`${params.sessionId}\0${params.chainId ?? ""}\0${params.cohortId}\0${params.amount}`)
    .digest("hex")
    .slice(0, 24);
  return `${params.cohortId}#${binding}`;
}

function readEntry(scope: ContinuationChainChargeScope): SessionEntry | undefined {
  return loadSessionEntry({
    hydrateSkillPromptRefs: false,
    readConsistency: "latest",
    sessionKey: scope.sessionKey,
    storePath: scope.storePath,
  });
}

function targetMatchesEntry(
  entry: Pick<SessionEntry, "sessionId" | "continuationChainId">,
  expectedTarget: ContinuationFoldChargeTarget,
): boolean {
  return (
    entry.sessionId === expectedTarget.sessionId &&
    (expectedTarget.chainId === undefined || entry.continuationChainId === expectedTarget.chainId)
  );
}

type ReceiptMatch = "exact" | "conflicting" | "absent";

function classifyReceipt(
  receipts: readonly string[],
  entry: Pick<SessionEntry, "sessionId" | "continuationChainId">,
  cohort: Pick<ContinuationFoldCohort, "cohortId" | "amount">,
): ReceiptMatch {
  const exact = continuationFoldReceiptId({
    cohortId: cohort.cohortId,
    sessionId: entry.sessionId,
    chainId: entry.continuationChainId,
    amount: cohort.amount,
  });
  if (receipts.includes(exact)) {
    return "exact";
  }
  // A receipt for the same cohortId with a different binding (amount/chain/session) or a legacy
  // bare cohortId is conflicting evidence, never permission to charge again.
  const prefix = `${cohort.cohortId}#`;
  if (receipts.some((item) => item === cohort.cohortId || item.startsWith(prefix))) {
    return "conflicting";
  }
  return "absent";
}

/**
 * Add each cohort's deficit to the entry's chain tokens with its identity-bound
 * receipt, in one entry commit. Validates target session and chain identity before
 * accepting any receipt or applying any delta. Refuses conflicting receipts (same
 * cohortId with different binding or legacy bare ID) and never evicts receipts:
 * once the receipt window is full, any absent cohort is refused rather than fresh.
 */
export async function chargeContinuationChainFold(
  scope: ContinuationChainChargeScope,
  cohorts: readonly Pick<ContinuationFoldCohort, "cohortId" | "amount">[],
  options?: { expectedTarget?: ContinuationFoldChargeTarget },
): Promise<{
  entry: SessionEntry | null;
  freshCohortIds: readonly string[];
  refusedCohortIds: readonly string[];
  refusalReason?: ContinuationFoldChargeRefusalReason;
}> {
  let freshCohortIds: string[] = [];
  let refusedCohortIds: string[] = [];
  let refusalReason: ContinuationFoldChargeRefusalReason | undefined;
  const entry = await updateSessionEntry(
    {
      sessionKey: scope.sessionKey,
      storePath: scope.storePath,
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
    },
    (current) => {
      freshCohortIds = [];
      refusedCohortIds = [];
      refusalReason = undefined;
      if (
        !current.sessionId ||
        (options?.expectedTarget && !targetMatchesEntry(current, options.expectedTarget))
      ) {
        refusedCohortIds = cohorts.map((cohort) => cohort.cohortId);
        refusalReason = "target-mismatch";
        return null;
      }
      const receipts = current.continuationChainFoldReceipts ?? [];
      const receiptFor = (cohort: Pick<ContinuationFoldCohort, "cohortId" | "amount">) =>
        continuationFoldReceiptId({
          cohortId: cohort.cohortId,
          sessionId: current.sessionId,
          chainId: current.continuationChainId,
          amount: cohort.amount,
        });
      const conflicting: Pick<ContinuationFoldCohort, "cohortId" | "amount">[] = [];
      const absent: Pick<ContinuationFoldCohort, "cohortId" | "amount">[] = [];
      for (const cohort of cohorts) {
        const match = classifyReceipt(receipts, current, cohort);
        if (match === "conflicting") {
          conflicting.push(cohort);
        } else if (match === "absent") {
          absent.push(cohort);
        }
      }
      if (conflicting.length > 0) {
        refusedCohortIds = conflicting.map((cohort) => cohort.cohortId);
        refusalReason = "conflicting-receipt";
      }
      if (absent.length === 0) {
        return null;
      }
      // Never evict an existing receipt: when the window is full, absence cannot prove freshness.
      const remaining = Math.max(0, CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT - receipts.length);
      if (remaining === 0) {
        refusedCohortIds = [...refusedCohortIds, ...absent.map((cohort) => cohort.cohortId)];
        refusalReason ??= "receipt-window-full";
        return null;
      }
      const toCharge = absent.slice(0, remaining);
      const overflow = absent.slice(remaining);
      if (overflow.length > 0) {
        refusedCohortIds = [...refusedCohortIds, ...overflow.map((cohort) => cohort.cohortId)];
        refusalReason ??= "receipt-window-full";
      }
      freshCohortIds = toCharge.map((cohort) => cohort.cohortId);
      return {
        continuationChainTokens: (current.continuationChainTokens ?? 0) + sumFoldCohorts(toCharge),
        continuationChainFoldReceipts: [...receipts, ...toCharge.map(receiptFor)],
      };
    },
    { requireWriteSuccess: true },
  );
  return {
    entry,
    freshCohortIds: entry ? freshCohortIds : [],
    refusedCohortIds: entry ? refusedCohortIds : cohorts.map((cohort) => cohort.cohortId),
    ...(entry && refusalReason ? { refusalReason } : {}),
  };
}

type ReceiptVerdict = "applied" | "not-applied" | "ambiguous";

function receiptVerdict(
  entry: SessionEntry | undefined,
  cohort: ContinuationFoldCohort,
): ReceiptVerdict {
  // A missing entry or unbound intent can never prove a receipt belongs to this debt.
  if (!entry || !entry.sessionId || cohort.targetSessionId === undefined) {
    return "ambiguous";
  }
  // Validate session AND chain identity BEFORE accepting any receipt.
  if (
    !targetMatchesEntry(entry, {
      sessionId: cohort.targetSessionId,
      chainId: cohort.targetChainId,
    })
  ) {
    return "ambiguous";
  }
  const receipts = entry.continuationChainFoldReceipts ?? [];
  const match = classifyReceipt(receipts, entry, cohort);
  if (match === "exact") {
    return "applied";
  }
  if (match === "conflicting") {
    return "ambiguous";
  }
  // Absent receipt proves not-applied only while the receipt window has never filled.
  return receipts.length < CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT ? "not-applied" : "ambiguous";
}

/** Settle receipted cohorts; release or hold the rest of one payer's intent from the entry. */
async function decideFromEntry(params: {
  cohorts: readonly ContinuationFoldCohort[];
  entry: SessionEntry | undefined;
  freshCohortIds: readonly string[];
  payer?: string;
}): Promise<ContinuationFoldPayment> {
  const verdicts = params.cohorts.map((cohort) => ({
    cohort,
    verdict: receiptVerdict(params.entry, cohort),
  }));
  const pick = (verdict: ReceiptVerdict) =>
    verdicts.filter((entry) => entry.verdict === verdict).map((entry) => entry.cohort);
  const applied = pick("applied");
  const notApplied = pick("not-applied");
  const ambiguous = pick("ambiguous");
  const now = Date.now();
  if (notApplied.length > 0) {
    await releaseContinuationFoldPayment({
      cohortIds: notApplied.map((cohort) => cohort.cohortId),
      ...(params.payer ? { payer: params.payer } : {}),
      to: "unpaid",
      now,
    });
  }
  if (ambiguous.length > 0) {
    await releaseContinuationFoldPayment({
      cohortIds: ambiguous.map((cohort) => cohort.cohortId),
      ...(params.payer ? { payer: params.payer } : {}),
      to: "held",
      now,
    });
    for (const cohort of ambiguous) {
      log.warn(
        `[continuation:fold-cohort-held] cohort=${cohort.cohortId} session=${cohort.ownerSessionKey} amount=${cohort.amount}: the session entry can no longer show whether this chain cost was charged; it stays recorded and is not charged again`,
      );
    }
  }
  if (applied.length > 0) {
    await settleContinuationFoldPayment({
      cohortIds: applied.map((cohort) => cohort.cohortId),
      ...(params.payer ? { payer: params.payer } : {}),
      now,
    });
  }
  return {
    charged: applied,
    uncharged: [...notApplied, ...ambiguous],
    skippedOwed: [],
    addedTokens: sumFoldCohorts(
      applied.filter((cohort) => params.freshCohortIds.includes(cohort.cohortId)),
    ),
  };
}

function logUncertainCharges(cohorts: ContinuationFoldPaymentClaim["claimed"]): void {
  for (const cohort of cohorts) {
    if (cohort.origin === "unidentified") {
      log.warn(
        `[continuation:fold-unidentified] cohort=${cohort.cohortId} session=${cohort.ownerSessionKey} amount=${cohort.amount}: charged as its own deficit because no annotation identity names it; the chain cost may count a copy twice`,
      );
    }
    if (cohort.olderBuildCopies > 0) {
      log.warn(
        `[continuation:fold-older-build-copy] cohort=${cohort.cohortId} session=${cohort.ownerSessionKey} amount=${cohort.amount} copies=${cohort.olderBuildCopies}: an older build rewrote a copy of this chain cost and may have charged it too`,
      );
    }
  }
}

/**
 * Pay the unpaid cohorts the claimed rows carry, and any named cohort, into the
 * scope's chain. A cohort another payer holds is skipped for charging but still
 * reported in `skippedOwed` for budget accounting. A charge whose answer was lost
 * is decided from the entry it may have reached; one that cannot be read stays in
 * this payer's intent for startup reconciliation.
 */
export async function payContinuationFoldCohorts(params: {
  scope: ContinuationChainChargeScope;
  recordIds?: readonly string[];
  cohortIds?: readonly string[];
  /** Cohorts the caller's chain basis already counts; never claimed here. */
  excludeCohortIds?: readonly string[];
  /** Explicit target identity when the caller already loaded the target session entry. */
  expectedTarget?: ContinuationFoldChargeTarget;
}): Promise<ContinuationFoldPayment> {
  const { scope } = params;
  if (!params.recordIds?.length && !params.cohortIds?.length) {
    return NO_PAYMENT;
  }
  let currentEntry: SessionEntry | undefined;
  let readFailed = false;
  try {
    currentEntry = readEntry(scope);
  } catch (error) {
    readFailed = true;
    log.warn(
      `[continuation:fold-read-failed] session=${scope.sessionKey} error=${formatErrorMessage(error)}: leaving cohorts unpaid for reconciliation`,
    );
  }
  if (readFailed && !params.expectedTarget) {
    return NO_PAYMENT;
  }
  const targetSessionId = params.expectedTarget?.sessionId ?? currentEntry?.sessionId;
  const targetChainId = params.expectedTarget
    ? params.expectedTarget.chainId
    : currentEntry?.continuationChainId;
  const payer = crypto.randomUUID();
  payersInFlight.add(payer);
  try {
    return await payClaimedCohorts({
      ...params,
      payer,
      currentEntry,
      targetSessionId,
      targetChainId,
    });
  } finally {
    payersInFlight.delete(payer);
  }
}

async function payClaimedCohorts(params: {
  scope: ContinuationChainChargeScope;
  recordIds?: readonly string[];
  cohortIds?: readonly string[];
  excludeCohortIds?: readonly string[];
  payer: string;
  currentEntry: SessionEntry | undefined;
  targetSessionId: string | undefined;
  targetChainId: string | undefined;
}): Promise<ContinuationFoldPayment> {
  const { scope, payer, currentEntry, targetSessionId, targetChainId } = params;
  const { claimed: cohorts, skipped } = await claimContinuationFoldPayment({
    ownerSessionKey: scope.sessionKey,
    recordIds: [...(params.recordIds ?? [])],
    cohortIds: [...(params.cohortIds ?? [])],
    excludeCohortIds: [...(params.excludeCohortIds ?? [])],
    payer,
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(targetChainId ? { targetChainId } : {}),
    now: Date.now(),
  });
  const committedEntryTokens =
    currentEntry &&
    (targetSessionId === undefined ||
      targetMatchesEntry(currentEntry, { sessionId: targetSessionId, chainId: targetChainId }))
      ? (currentEntry.continuationChainTokens ?? 0)
      : undefined;
  // A skipped `paying` cohort whose exact bound receipt is ALREADY on `currentEntry` is already
  // reflected in `committedEntryTokens` — do not add its amount a second time in budget checks.
  const skippedOwed = skipped.filter((cohort) => {
    if (cohort.state !== "paying" && cohort.state !== "held") {
      return false;
    }
    if (
      cohort.state === "paying" &&
      currentEntry?.sessionId &&
      cohort.targetSessionId === currentEntry.sessionId &&
      cohort.targetChainId === (currentEntry.continuationChainId ?? undefined) &&
      classifyReceipt(currentEntry.continuationChainFoldReceipts ?? [], currentEntry, cohort) ===
        "exact"
    ) {
      return false;
    }
    return true;
  });
  if (cohorts.length === 0) {
    return skippedOwed.length > 0 || committedEntryTokens !== undefined
      ? {
          ...NO_PAYMENT,
          skippedOwed,
          ...(committedEntryTokens !== undefined ? { committedEntryTokens } : {}),
        }
      : NO_PAYMENT;
  }
  logUncertainCharges(cohorts);
  // Group claimed cohorts by their bound `(targetSessionId, targetChainId)`. A cohort without a
  // bound target session is NEVER charged (it goes straight to decideFromEntry -> held).
  const byTarget = new Map<
    string,
    { target?: ContinuationFoldChargeTarget; list: ContinuationFoldCohort[] }
  >();
  for (const cohort of cohorts) {
    const key = cohort.targetSessionId
      ? `${cohort.targetSessionId}\0${cohort.targetChainId ?? ""}`
      : "";
    const existing = byTarget.get(key);
    if (existing) {
      existing.list.push(cohort);
    } else {
      byTarget.set(key, {
        ...(cohort.targetSessionId
          ? {
              target: {
                sessionId: cohort.targetSessionId,
                chainId: cohort.targetChainId,
              },
            }
          : {}),
        list: [cohort],
      });
    }
  }
  let entry: SessionEntry | null | undefined = currentEntry;
  const allFresh: string[] = [];
  for (const { target, list } of byTarget.values()) {
    if (!target) {
      continue;
    }
    try {
      const result = await chargeContinuationChainFold(scope, list, { expectedTarget: target });
      entry = result.entry;
      allFresh.push(...result.freshCohortIds);
    } catch (error) {
      // The commit may have landed: whatever the entry now shows is counted as this charge.
      allFresh.push(...list.map((cohort) => cohort.cohortId));
      log.warn(
        `[continuation:fold-charge-failed] session=${scope.sessionKey} cohorts=${list.length} error=${formatErrorMessage(error)}`,
      );
      try {
        entry = readEntry(scope);
      } catch (readError) {
        log.warn(
          `[continuation:fold-charge-unknown] session=${scope.sessionKey} cohorts=${list.map((cohort) => cohort.cohortId).join(",")} error=${formatErrorMessage(readError)}: kept for reconciliation`,
        );
        return {
          charged: [],
          uncharged: cohorts,
          skippedOwed,
          addedTokens: 0,
          ...(committedEntryTokens !== undefined ? { committedEntryTokens } : {}),
        };
      }
    }
  }
  const decided = await decideFromEntry({
    cohorts,
    entry: entry ?? undefined,
    freshCohortIds: allFresh,
    payer,
  });
  return {
    ...decided,
    skippedOwed,
    ...(committedEntryTokens !== undefined ? { committedEntryTokens } : {}),
  };
}

/**
 * Decide every intent a payer left behind and every unbound unpaid event cohort
 * from an earlier process, at startup and in custody upkeep. A bound receipt on
 * the matching target entry settles it; a provably absent one is charged now,
 * idempotently; an entry that was replaced, deleted, or filled holds it visibly;
 * an unreadable one waits for the next pass.
 */
export async function reconcileContinuationFoldPayments(params: {
  resolveScope: (ownerSessionKey: string) => ContinuationChainChargeScope;
  unpaidCreatedAtOrBefore?: number;
}): Promise<{ settled: number; charged: number; held: number; pending: number }> {
  const totals = { settled: 0, charged: 0, held: 0, pending: 0 };
  const stale = (await listContinuationFoldCohorts({ states: ["paying"] })).filter(
    (cohort) => cohort.payer === undefined || !payersInFlight.has(cohort.payer),
  );
  const byOwner = new Map<string, ContinuationFoldCohort[]>();
  for (const cohort of stale) {
    byOwner.set(cohort.ownerSessionKey, [...(byOwner.get(cohort.ownerSessionKey) ?? []), cohort]);
  }
  for (const [owner, cohorts] of byOwner) {
    const scope = params.resolveScope(owner);
    let entry: SessionEntry | undefined;
    try {
      entry = readEntry(scope);
    } catch (error) {
      totals.pending += cohorts.length;
      log.warn(
        `[continuation:fold-reconcile-unreadable] session=${owner} cohorts=${cohorts.length} error=${formatErrorMessage(error)}: kept for the next pass`,
      );
      continue;
    }
    const decided = await decideFromEntry({ cohorts, entry, freshCohortIds: [] });
    totals.settled += decided.charged.length;
    const released = decided.uncharged.filter(
      (cohort) => receiptVerdict(entry, cohort) === "not-applied",
    );
    totals.held += decided.uncharged.length - released.length;
    if (released.length === 0 || !entry) {
      continue;
    }
    const redrive = await payContinuationFoldCohorts({
      scope,
      cohortIds: released.map((cohort) => cohort.cohortId),
    });
    totals.charged += redrive.charged.length;
    totals.pending += redrive.uncharged.length;
  }

  // Unpaid event cohorts with no live carrier and no stale (older-build rewritten) membership —
  // e.g. stopped after annotation with 0 members or carriers terminalized by exception fallback —
  // must be paid or held on restart rather than silently pruned.
  const reconcilableUnpaid = (
    await listContinuationFoldCohorts({ states: ["unpaid"], reconcilableUnpaidOnly: true })
  ).filter(
    (cohort) =>
      cohort.origin === "event" &&
      (params.unpaidCreatedAtOrBefore === undefined ||
        cohort.createdAt <= params.unpaidCreatedAtOrBefore),
  );
  const unpaidByOwner = new Map<string, ContinuationFoldCohort[]>();
  for (const cohort of reconcilableUnpaid) {
    unpaidByOwner.set(cohort.ownerSessionKey, [
      ...(unpaidByOwner.get(cohort.ownerSessionKey) ?? []),
      cohort,
    ]);
  }
  for (const [owner, cohorts] of unpaidByOwner) {
    const scope = params.resolveScope(owner);
    const payment = await payContinuationFoldCohorts({
      scope,
      cohortIds: cohorts.map((cohort) => cohort.cohortId),
    });
    totals.charged += payment.charged.length;
    totals.pending += payment.uncharged.length;
  }
  return totals;
}
