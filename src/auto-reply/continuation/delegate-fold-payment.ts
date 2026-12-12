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
  /** Deficit this payment moved into the entry, counting a charge whose answer was lost. */
  addedTokens: number;
};

const NO_PAYMENT: ContinuationFoldPayment = { charged: [], uncharged: [], addedTokens: 0 };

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

function readEntry(scope: ContinuationChainChargeScope): SessionEntry | undefined {
  return loadSessionEntry({
    hydrateSkillPromptRefs: false,
    readConsistency: "latest",
    sessionKey: scope.sessionKey,
    storePath: scope.storePath,
  });
}

/**
 * Add each cohort's deficit to the entry's chain tokens with its receipt, in one
 * entry commit. A cohort already receipted adds nothing, so a replay, a retry
 * after a lost answer and a second claimant all charge it once. The tokens are
 * a delta on the committed entry, never an absolute target.
 */
export async function chargeContinuationChainFold(
  scope: ContinuationChainChargeScope,
  cohorts: readonly Pick<ContinuationFoldCohort, "cohortId" | "amount">[],
): Promise<{ entry: SessionEntry | null; freshCohortIds: readonly string[] }> {
  let freshCohortIds: string[] = [];
  const entry = await updateSessionEntry(
    {
      sessionKey: scope.sessionKey,
      storePath: scope.storePath,
      ...(scope.agentId ? { agentId: scope.agentId } : {}),
    },
    (current) => {
      const receipts = current.continuationChainFoldReceipts ?? [];
      const fresh = cohorts.filter((cohort) => !receipts.includes(cohort.cohortId));
      freshCohortIds = fresh.map((cohort) => cohort.cohortId);
      if (fresh.length === 0) {
        return null;
      }
      return {
        continuationChainTokens: (current.continuationChainTokens ?? 0) + sumFoldCohorts(fresh),
        continuationChainFoldReceipts: [...receipts, ...freshCohortIds].slice(
          -CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT,
        ),
      };
    },
    { requireWriteSuccess: true },
  );
  return { entry, freshCohortIds: entry ? freshCohortIds : [] };
}

type ReceiptVerdict = "applied" | "not-applied" | "ambiguous";

function receiptVerdict(entry: SessionEntry | undefined, cohort: ContinuationFoldCohort) {
  if (!entry) {
    return "not-applied" satisfies ReceiptVerdict;
  }
  const receipts = entry.continuationChainFoldReceipts ?? [];
  if (receipts.includes(cohort.cohortId)) {
    return "applied" satisfies ReceiptVerdict;
  }
  // A replaced session or a full receipt list may have lost the receipt itself.
  return receipts.length < CONTINUATION_CHAIN_FOLD_RECEIPT_LIMIT &&
    (cohort.targetSessionId === undefined || cohort.targetSessionId === entry.sessionId)
    ? ("not-applied" satisfies ReceiptVerdict)
    : ("ambiguous" satisfies ReceiptVerdict);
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
 * scope's chain. A cohort another payer holds is skipped. A charge whose answer
 * was lost is decided from the entry it may have reached; one that cannot be
 * read stays in this payer's intent for startup reconciliation.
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
  try {
    targetSessionId = readEntry(scope)?.sessionId;
  } catch {
    // The intent records the target only when it could be read.
  }
  const payer = crypto.randomUUID();
  payersInFlight.add(payer);
  try {
    return await payClaimedCohorts({ ...params, payer, targetSessionId });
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
}): Promise<ContinuationFoldPayment> {
  const { scope, payer, targetSessionId } = params;
  const { claimed: cohorts } = await claimContinuationFoldPayment({
    ownerSessionKey: scope.sessionKey,
    recordIds: [...(params.recordIds ?? [])],
    cohortIds: [...(params.cohortIds ?? [])],
    excludeCohortIds: [...(params.excludeCohortIds ?? [])],
    payer,
    ...(targetSessionId ? { targetSessionId } : {}),
    now: Date.now(),
  });
  if (cohorts.length === 0) {
    return NO_PAYMENT;
  }
  logUncertainCharges(cohorts);
  let entry: SessionEntry | null | undefined;
  let freshCohortIds: readonly string[];
  try {
    ({ entry, freshCohortIds } = await chargeContinuationChainFold(scope, cohorts));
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
      return { charged: [], uncharged: cohorts, addedTokens: 0 };
    }
  }
  return await decideFromEntry({ cohorts, entry: entry ?? undefined, freshCohortIds, payer });
}

/**
 * Decide every intent a payer left behind, at startup and in custody upkeep. A
 * receipt on the owner's entry settles it; a provably absent one is charged now,
 * idempotently; an entry that can no longer tell holds it visibly; an unreadable
 * one waits for the next pass.
 */
export async function reconcileContinuationFoldPayments(params: {
  resolveScope: (ownerSessionKey: string) => ContinuationChainChargeScope;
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
  return totals;
}
