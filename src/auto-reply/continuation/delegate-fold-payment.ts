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
  /** Cohorts skipped because another payer holds them (`paying`) or they are `held`; still owed for budget. */
  skippedOwed: readonly ContinuationFoldCohort[];
  /** Deficit this payment moved into the entry, counting a charge whose answer was lost. */
  addedTokens: number;
};

export type ContinuationFoldChargeTarget = {
  sessionId: string;
  chainId?: string;
};

export type ContinuationFoldChargeRefusalReason = "target-mismatch" | "receipt-window-full";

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
    (entry.continuationChainId ?? undefined) === expectedTarget.chainId
  );
}

function hasBoundReceipt(
  receipts: readonly string[],
  entry: Pick<SessionEntry, "sessionId" | "continuationChainId">,
  cohort: Pick<ContinuationFoldCohort, "cohortId" | "amount">,
): boolean {
  const exact = continuationFoldReceiptId({
    cohortId: cohort.cohortId,
    sessionId: entry.sessionId,
    chainId: entry.continuationChainId,
    amount: cohort.amount,
  });
  if (receipts.includes(exact)) {
    return true;
  }
  // A first hop may pay its cohort before persistContinuationChainState mints continuationChainId
  // on the same session entry; recognize that exact (sessionId, "", cohortId, amount) receipt.
  if (entry.continuationChainId !== undefined) {
    const beforeChainInit = continuationFoldReceiptId({
      cohortId: cohort.cohortId,
      sessionId: entry.sessionId,
      chainId: undefined,
      amount: cohort.amount,
    });
    return receipts.includes(beforeChainInit);
  }
  return false;
}

/**
 * Add each cohort's deficit to the entry's chain tokens with its identity-bound
 * receipt, in one entry commit. Validates target session and chain identity before
 * accepting any receipt or applying any delta. Never evicts receipts: once the
 * receipt window is full, any cohort absent from it is refused rather than treated
 * as fresh.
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
      const absent = cohorts.filter((cohort) => !hasBoundReceipt(receipts, current, cohort));
      if (absent.length === 0) {
        return null;
      }
      // Never evict an existing receipt: when the window is full, absence cannot prove freshness.
      const remaining = Math.max(0, CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT - receipts.length);
      if (remaining === 0) {
        refusedCohortIds = absent.map((cohort) => cohort.cohortId);
        refusalReason = "receipt-window-full";
        return null;
      }
      const toCharge = absent.slice(0, remaining);
      const overflow = absent.slice(remaining);
      if (overflow.length > 0) {
        refusedCohortIds = overflow.map((cohort) => cohort.cohortId);
        refusalReason = "receipt-window-full";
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
  // A missing entry after an intent cannot prove the charge did not land.
  if (!entry || !entry.sessionId) {
    return "ambiguous";
  }
  // Validate session AND chain identity BEFORE accepting any receipt.
  if (
    cohort.targetSessionId !== undefined &&
    (cohort.targetSessionId !== entry.sessionId ||
      cohort.targetChainId !== (entry.continuationChainId ?? undefined))
  ) {
    return "ambiguous";
  }
  const receipts = entry.continuationChainFoldReceipts ?? [];
  if (hasBoundReceipt(receipts, entry, cohort)) {
    return "applied";
  }
  // Absent receipt proves not-applied only when target identity was bound and window never filled.
  return cohort.targetSessionId !== undefined &&
    receipts.length < CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT
    ? "not-applied"
    : "ambiguous";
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
}): Promise<ContinuationFoldPayment> {
  const { scope } = params;
  if (!params.recordIds?.length && !params.cohortIds?.length) {
    return NO_PAYMENT;
  }
  let targetSessionId: string | undefined;
  let targetChainId: string | undefined;
  try {
    const currentEntry = readEntry(scope);
    targetSessionId = currentEntry?.sessionId;
    targetChainId = currentEntry?.continuationChainId;
  } catch {
    // The intent records the target only when it could be read.
  }
  const payer = crypto.randomUUID();
  payersInFlight.add(payer);
  try {
    return await payClaimedCohorts({ ...params, payer, targetSessionId, targetChainId });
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
  targetSessionId: string | undefined;
  targetChainId: string | undefined;
}): Promise<ContinuationFoldPayment> {
  const { scope, payer, targetSessionId, targetChainId } = params;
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
  const skippedOwed = skipped.filter(
    (cohort) => cohort.state === "paying" || cohort.state === "held",
  );
  if (cohorts.length === 0) {
    return skippedOwed.length > 0 ? { ...NO_PAYMENT, skippedOwed } : NO_PAYMENT;
  }
  logUncertainCharges(cohorts);
  let entry: SessionEntry | null | undefined;
  let freshCohortIds: readonly string[];
  try {
    ({ entry, freshCohortIds } = await chargeContinuationChainFold(
      scope,
      cohorts,
      targetSessionId
        ? { expectedTarget: { sessionId: targetSessionId, chainId: targetChainId } }
        : undefined,
    ));
  } catch (error) {
    // The commit may have landed: whatever the entry now shows is counted as this charge.
    freshCohortIds = cohorts.map((cohort) => cohort.cohortId);
    log.warn(
      `[continuation:fold-charge-failed] session=${scope.sessionKey} cohorts=${cohorts.length} error=${formatErrorMessage(error)}`,
    );
    try {
      entry = readEntry(scope);
    } catch (readError) {
      log.warn(
        `[continuation:fold-charge-unknown] session=${scope.sessionKey} cohorts=${cohorts.map((cohort) => cohort.cohortId).join(",")} error=${formatErrorMessage(readError)}: kept for reconciliation`,
      );
      return { charged: [], uncharged: cohorts, skippedOwed, addedTokens: 0 };
    }
  }
  const decided = await decideFromEntry({
    cohorts,
    entry: entry ?? undefined,
    freshCohortIds,
    payer,
  });
  return { ...decided, skippedOwed };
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

  // Unpaid event cohorts with no member rows (e.g. stopped after annotation before the
  // drain claimed them) must be paid or held on restart rather than silently pruned.
  const unboundUnpaid = (
    await listContinuationFoldCohorts({ states: ["unpaid"], unboundOnly: true })
  ).filter(
    (cohort) =>
      cohort.origin === "event" &&
      (params.unpaidCreatedAtOrBefore === undefined ||
        cohort.createdAt <= params.unpaidCreatedAtOrBefore),
  );
  const unpaidByOwner = new Map<string, ContinuationFoldCohort[]>();
  for (const cohort of unboundUnpaid) {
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
