// Pays chain-cost fold cohorts across the two databases they span. The shared
// state database records a payer's intent; the child session's entry in its
// agent database takes the deficit and the cohort's receipt in one commit; the
// intent is then settled. Recovery decides a dead payer's intent only by that
// exact receipt, never by the token count.
import crypto from "node:crypto";
import { SessionStoreAgentIdRequiredError } from "../../config/sessions/paths.js";
import { loadSessionEntry, updateSessionEntry } from "../../config/sessions/session-accessor.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { parseAgentSessionKey } from "../../sessions/session-key-utils.js";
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

type ContinuationFoldPayment = {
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
  /** True when caller-supplied expectedTarget did not match the live entry before claiming. */
  targetMismatch?: boolean;
};

type ContinuationFoldChargeTarget = {
  sessionId: string;
  chainId?: string;
  lifecycleRevision?: string;
};

type ContinuationFoldChargeRefusalReason =
  | "target-mismatch"
  | "receipt-window-full"
  | "conflicting-receipt";

const NO_PAYMENT: ContinuationFoldPayment = {
  charged: [],
  uncharged: [],
  skippedOwed: [],
  addedTokens: 0,
};

export function sumFoldCohorts(
  cohorts: readonly Pick<ContinuationFoldCohort, "amount" | "amountUnknown">[],
) {
  return cohorts.reduce((sum, cohort) => sum + (cohort.amountUnknown ? 0 : cohort.amount), 0);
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

/** Paired requester settlement cohort for one completion, committed atomically with the child cohort. */
export function continuationFoldRequesterCohortId(childSessionKey: string, runId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${childSessionKey}\0${runId}`)
    .digest("hex")
    .slice(0, 32);
  return `continuation-fold-req-${digest}`;
}

/**
 * Exact receipt token bound to session identity, chain identity, and debt identity
 * (`cohortId` + `amount`). Validated before accepting any receipt or applying a delta.
 */
export function continuationFoldReceiptId(params: {
  cohortId: string;
  sessionId: string;
  chainId?: string;
  lifecycleRevision?: string;
  amount: number;
}): string {
  const revSuffix = params.lifecycleRevision ? `\0${params.lifecycleRevision}` : "";
  const binding = crypto
    .createHash("sha256")
    .update(
      `${params.sessionId}\0${params.chainId ?? ""}${revSuffix}\0${params.cohortId}\0${params.amount}`,
    )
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

/**
 * Explicit chain-identity sentinel for an unnamed root requester session (a root session
 * with a non-empty `sessionId` and no `continuationChainId`). Only valid for paired
 * requester cohorts (`continuation-fold-req-*`); never weakens `absent != absent` on
 * child cohorts or named chains.
 */
export const UNNAMED_ROOT_REQUESTER_CHAIN_ID = "__unnamed_root_requester__";

/**
 * Resolves the durable requester continuation-chain binding at registration time:
 * - Named `continuationChainId` on the completion owner's entry -> that exact name.
 * - First-hop dispatch naming this requester (`plannedRequesterChainId`) -> that planned name.
 * - Older-shaped entry carrying chain history (`continuationChainCount` or `continuationChainStartedAt`)
 *   without a stored `continuationChainId` -> `undefined` (unknown; never infer unnamed root).
 * - Present entry with `sessionId` and no prior chain history -> `UNNAMED_ROOT_REQUESTER_CHAIN_ID`.
 * - Missing entry / missing `sessionId` -> `undefined` (missing historical evidence).
 */
export function resolveCompletionRequesterContinuationChainId(
  entry:
    | Pick<
        SessionEntry,
        | "sessionId"
        | "continuationChainId"
        | "continuationChainCount"
        | "continuationChainStartedAt"
      >
    | undefined,
  plannedRequesterChainId?: string,
): string | undefined {
  if (!entry?.sessionId) {
    return undefined;
  }
  if (entry.continuationChainId) {
    return entry.continuationChainId;
  }
  if (plannedRequesterChainId) {
    return plannedRequesterChainId;
  }
  if (
    entry.continuationChainCount !== undefined ||
    entry.continuationChainStartedAt !== undefined
  ) {
    return undefined;
  }
  return UNNAMED_ROOT_REQUESTER_CHAIN_ID;
}

const REQUESTER_COHORT_PREFIX = "continuation-fold-req-";

function isUnnamedRootRequesterTarget(
  chainId: string | undefined,
  cohortIds?: readonly string[],
): boolean {
  if (chainId !== UNNAMED_ROOT_REQUESTER_CHAIN_ID) {
    return false;
  }
  if (!cohortIds) {
    return true;
  }
  return cohortIds.length > 0 && cohortIds.every((id) => id.startsWith(REQUESTER_COHORT_PREFIX));
}

function effectiveReceiptChainId(
  entry: Pick<SessionEntry, "continuationChainId">,
  cohortId: string,
  targetChainId?: string,
): string | undefined {
  if (
    targetChainId === UNNAMED_ROOT_REQUESTER_CHAIN_ID &&
    cohortId.startsWith(REQUESTER_COHORT_PREFIX) &&
    !entry.continuationChainId
  ) {
    return UNNAMED_ROOT_REQUESTER_CHAIN_ID;
  }
  return entry.continuationChainId;
}

function targetMatchesEntry(
  entry: Pick<SessionEntry, "sessionId" | "continuationChainId" | "lifecycleRevision">,
  expectedTarget: ContinuationFoldChargeTarget,
  cohortIds?: readonly string[],
): boolean {
  if (!matchesContinuationRequesterSession(entry, expectedTarget)) {
    return false;
  }
  if (isUnnamedRootRequesterTarget(expectedTarget.chainId, cohortIds)) {
    return !entry.continuationChainId;
  }
  // Fail closed when either sessionId or chainId is unnamed/missing on either side.
  return (
    typeof expectedTarget.chainId === "string" &&
    expectedTarget.chainId.length > 0 &&
    entry.continuationChainId === expectedTarget.chainId
  );
}

/**
 * Whether a result may go back to this session: the one that started the run, not reset or
 * replaced since. An ordinary turn starts a new chain in the same session, so the chain id
 * decides what may be charged, never whether the answer is delivered.
 */
export function matchesContinuationRequesterSession(
  entry: Pick<SessionEntry, "sessionId" | "lifecycleRevision"> | undefined,
  requester: Pick<ContinuationFoldChargeTarget, "sessionId" | "lifecycleRevision">,
): boolean {
  return Boolean(
    entry?.sessionId &&
    entry.sessionId === requester.sessionId &&
    (entry.lifecycleRevision ?? undefined) === (requester.lifecycleRevision ?? undefined),
  );
}

/**
 * Exact current-incarnation check (sessionId + lifecycleRevision + chainId, including
 * observed unnamed-root) for continuation accounting.
 */
export function matchesContinuationRequesterIncarnation(
  entry: Pick<SessionEntry, "sessionId" | "continuationChainId" | "lifecycleRevision"> | undefined,
  expectedTarget: ContinuationFoldChargeTarget,
): boolean {
  return entry !== undefined && targetMatchesEntry(entry, expectedTarget);
}

type ReceiptMatch = "exact" | "conflicting" | "absent";

function classifyReceipt(
  receipts: readonly string[],
  entry: Pick<SessionEntry, "sessionId" | "continuationChainId" | "lifecycleRevision">,
  cohort: Pick<ContinuationFoldCohort, "cohortId" | "amount">,
  targetChainId?: string,
): ReceiptMatch {
  const exact = continuationFoldReceiptId({
    cohortId: cohort.cohortId,
    sessionId: entry.sessionId,
    chainId: effectiveReceiptChainId(entry, cohort.cohortId, targetChainId),
    ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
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
async function chargeContinuationChainFold(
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
      const batchCohortIds = cohorts.map((cohort) => cohort.cohortId);
      const unnamedRootRequester = isUnnamedRootRequesterTarget(
        options?.expectedTarget?.chainId,
        batchCohortIds,
      );
      if (
        !current.sessionId ||
        (!unnamedRootRequester &&
          (typeof current.continuationChainId !== "string" ||
            current.continuationChainId.length === 0)) ||
        (options?.expectedTarget &&
          !targetMatchesEntry(current, options.expectedTarget, batchCohortIds))
      ) {
        refusedCohortIds = batchCohortIds;
        refusalReason = "target-mismatch";
        return null;
      }
      const receipts = current.continuationChainFoldReceipts ?? [];
      const receiptFor = (cohort: Pick<ContinuationFoldCohort, "cohortId" | "amount">) =>
        continuationFoldReceiptId({
          cohortId: cohort.cohortId,
          sessionId: current.sessionId,
          chainId: effectiveReceiptChainId(
            current,
            cohort.cohortId,
            options?.expectedTarget?.chainId,
          ),
          ...(current.lifecycleRevision ? { lifecycleRevision: current.lifecycleRevision } : {}),
          amount: cohort.amount,
        });
      const conflicting: Pick<ContinuationFoldCohort, "cohortId" | "amount">[] = [];
      const absent: Pick<ContinuationFoldCohort, "cohortId" | "amount">[] = [];
      for (const cohort of cohorts) {
        const match = classifyReceipt(receipts, current, cohort, options?.expectedTarget?.chainId);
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
  // A missing entry or unbound/unnamed target identity can never prove a receipt belongs to this debt.
  if (
    !entry ||
    !entry.sessionId ||
    cohort.targetSessionId === undefined ||
    cohort.targetChainId === undefined
  ) {
    return "ambiguous";
  }
  // Validate exact session, chain, AND lifecycle incarnation BEFORE accepting any receipt.
  if (
    !targetMatchesEntry(
      entry,
      {
        sessionId: cohort.targetSessionId,
        chainId: cohort.targetChainId,
        ...(cohort.targetLifecycleRevision
          ? { lifecycleRevision: cohort.targetLifecycleRevision }
          : {}),
      },
      [cohort.cohortId],
    )
  ) {
    return "ambiguous";
  }
  const receipts = entry.continuationChainFoldReceipts ?? [];
  const match = classifyReceipt(receipts, entry, cohort, cohort.targetChainId);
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
  try {
    currentEntry = readEntry(scope);
  } catch (error) {
    if (!params.expectedTarget) {
      // Re-throw so callers (e.g. dispatchToolDelegates) run their distinct fallback instead of
      // treating an unreadable entry as 0 owed debt.
      throw error;
    }
    log.warn(
      `[continuation:fold-read-failed] session=${scope.sessionKey} error=${formatErrorMessage(error)}: proceeding with caller-supplied target identity`,
    );
  }
  if (
    params.expectedTarget &&
    params.recordIds?.length &&
    !params.cohortIds?.length &&
    (!currentEntry || !targetMatchesEntry(currentEntry, params.expectedTarget))
  ) {
    return { ...NO_PAYMENT, targetMismatch: true };
  }
  const targetSessionId = params.expectedTarget?.sessionId ?? currentEntry?.sessionId;
  const targetChainId = params.expectedTarget
    ? params.expectedTarget.chainId
    : currentEntry?.continuationChainId;
  const targetLifecycleRevision = params.expectedTarget
    ? params.expectedTarget.lifecycleRevision
    : currentEntry?.lifecycleRevision;
  const payer = crypto.randomUUID();
  payersInFlight.add(payer);
  try {
    return await payClaimedCohorts({
      ...params,
      payer,
      currentEntry,
      targetSessionId,
      targetChainId,
      targetLifecycleRevision,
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
  targetLifecycleRevision: string | undefined;
}): Promise<ContinuationFoldPayment> {
  const { scope, payer, targetSessionId, targetChainId, targetLifecycleRevision } = params;
  let sampledEntry = params.currentEntry;
  const { claimed: cohorts, skipped } = await claimContinuationFoldPayment({
    ownerSessionKey: scope.sessionKey,
    recordIds: [...(params.recordIds ?? [])],
    cohortIds: [...(params.cohortIds ?? [])],
    excludeCohortIds: [...(params.excludeCohortIds ?? [])],
    payer,
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(targetChainId ? { targetChainId } : {}),
    ...(targetLifecycleRevision ? { targetLifecycleRevision } : {}),
    now: Date.now(),
  });
  // If another payer committed AND settled a cohort between our entry read and claim, re-read
  // the entry so `committedEntryTokens` reflects the newly settled tokens.
  const settledAfterRead = skipped.filter(
    (cohort) =>
      cohort.state === "paid" &&
      !(
        sampledEntry?.sessionId &&
        cohort.targetSessionId &&
        cohort.targetChainId &&
        targetMatchesEntry(
          sampledEntry,
          {
            sessionId: cohort.targetSessionId,
            chainId: cohort.targetChainId,
            ...(cohort.targetLifecycleRevision
              ? { lifecycleRevision: cohort.targetLifecycleRevision }
              : {}),
          },
          [cohort.cohortId],
        ) &&
        classifyReceipt(
          sampledEntry.continuationChainFoldReceipts ?? [],
          sampledEntry,
          cohort,
          cohort.targetChainId,
        ) === "exact"
      ),
  );
  if (settledAfterRead.length > 0) {
    try {
      sampledEntry = readEntry(scope) ?? sampledEntry;
    } catch {
      // Keep prior sampledEntry; any still-unreceipted settled cohort is counted below.
    }
  }
  const entryMatchesTarget = (entry: SessionEntry | undefined) =>
    Boolean(
      entry &&
      targetSessionId &&
      targetChainId &&
      targetMatchesEntry(entry, {
        sessionId: targetSessionId,
        chainId: targetChainId,
        ...(targetLifecycleRevision ? { lifecycleRevision: targetLifecycleRevision } : {}),
      }),
    );
  const committedFrom = (entry: SessionEntry | undefined) =>
    entryMatchesTarget(entry) ? (entry?.continuationChainTokens ?? 0) : undefined;
  const isReceiptedOn = (entry: SessionEntry | undefined, cohort: ContinuationFoldCohort) =>
    Boolean(
      entry?.sessionId &&
      cohort.targetSessionId &&
      cohort.targetChainId &&
      targetMatchesEntry(
        entry,
        {
          sessionId: cohort.targetSessionId,
          chainId: cohort.targetChainId,
          ...(cohort.targetLifecycleRevision
            ? { lifecycleRevision: cohort.targetLifecycleRevision }
            : {}),
        },
        [cohort.cohortId],
      ) &&
      classifyReceipt(
        entry.continuationChainFoldReceipts ?? [],
        entry,
        cohort,
        cohort.targetChainId,
      ) === "exact",
    );
  // Compute `skippedOwed` from the same entry snapshot used for `committedEntryTokens` so a
  // concurrent payment that landed before our commit is never counted both in committed tokens
  // and in `skippedOwed`.
  const computeSkippedOwed = (snapshot: SessionEntry | undefined) =>
    skipped.filter((cohort) => {
      if (cohort.state === "held") {
        return true;
      }
      if (cohort.state === "paying") {
        return !isReceiptedOn(snapshot, cohort);
      }
      if (cohort.state === "paid") {
        return settledAfterRead.includes(cohort) && !isReceiptedOn(snapshot, cohort);
      }
      return false;
    });
  if (cohorts.length === 0) {
    const skippedOwed = computeSkippedOwed(sampledEntry);
    const committedEntryTokens = committedFrom(sampledEntry);
    return skippedOwed.length > 0 || committedEntryTokens !== undefined
      ? {
          ...NO_PAYMENT,
          skippedOwed,
          ...(committedEntryTokens !== undefined ? { committedEntryTokens } : {}),
        }
      : NO_PAYMENT;
  }
  logUncertainCharges(cohorts);
  // Group claimed cohorts by their bound `(targetSessionId, targetChainId, targetLifecycleRevision)`.
  // A cohort missing EITHER sessionId or chainId is NEVER charged (it goes straight to decideFromEntry -> held).
  const byTarget = new Map<
    string,
    { target?: ContinuationFoldChargeTarget; list: ContinuationFoldCohort[] }
  >();
  for (const cohort of cohorts) {
    const bound = Boolean(cohort.targetSessionId && cohort.targetChainId);
    const key = bound
      ? `${cohort.targetSessionId}\0${cohort.targetChainId}\0${cohort.targetLifecycleRevision ?? ""}`
      : "";
    const existing = byTarget.get(key);
    if (existing) {
      existing.list.push(cohort);
    } else {
      byTarget.set(key, {
        ...(bound && cohort.targetSessionId && cohort.targetChainId
          ? {
              target: {
                sessionId: cohort.targetSessionId,
                chainId: cohort.targetChainId,
                ...(cohort.targetLifecycleRevision
                  ? { lifecycleRevision: cohort.targetLifecycleRevision }
                  : {}),
              },
            }
          : {}),
        list: [cohort],
      });
    }
  }
  let entry: SessionEntry | null | undefined = sampledEntry;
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
      // Only count cohorts that were NOT already receipted on `sampledEntry` as freshly added.
      for (const cohort of list) {
        if (!isReceiptedOn(sampledEntry, cohort)) {
          allFresh.push(cohort.cohortId);
        }
      }
      log.warn(
        `[continuation:fold-charge-failed] session=${scope.sessionKey} cohorts=${list.length} error=${formatErrorMessage(error)}`,
      );
      try {
        entry = readEntry(scope);
      } catch (readError) {
        log.warn(
          `[continuation:fold-charge-unknown] session=${scope.sessionKey} cohorts=${list.map((cohort) => cohort.cohortId).join(",")} error=${formatErrorMessage(readError)}: kept for reconciliation`,
        );
        const committedEntryTokens = committedFrom(sampledEntry);
        const alreadyReceipted = cohorts.filter((cohort) => isReceiptedOn(sampledEntry, cohort));
        const stillUncharged = cohorts.filter((cohort) => !isReceiptedOn(sampledEntry, cohort));
        return {
          charged: alreadyReceipted,
          uncharged: stillUncharged,
          skippedOwed: computeSkippedOwed(sampledEntry),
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
  const finalSnapshot = entry ?? sampledEntry;
  const committedEntryTokens = committedFrom(finalSnapshot);
  return {
    ...decided,
    skippedOwed: computeSkippedOwed(finalSnapshot),
    ...(committedEntryTokens !== undefined ? { committedEntryTokens } : {}),
  };
}

/**
 * Decide every intent a payer left behind and every unbound unpaid event cohort
 * from an earlier process, at startup and in custody upkeep. A bound receipt on
 * the matching target entry settles it; a provably absent one is charged now,
 * idempotently; an entry belonging to another incarnation, absent, or filled holds it visibly;
 * an unreadable one waits for the next pass.
 */
export async function reconcileContinuationFoldPayments(params: {
  resolveScope: (ownerSessionKey: string, targetAgentId?: string) => ContinuationChainChargeScope;
  unpaidCreatedAtOrBefore?: number;
}): Promise<{ settled: number; charged: number; held: number; pending: number }> {
  const totals = { settled: 0, charged: 0, held: 0, pending: 0 };
  const stale = (await listContinuationFoldCohorts({ states: ["paying"] })).filter(
    (cohort) => cohort.payer === undefined || !payersInFlight.has(cohort.payer),
  );
  // Defense-in-depth: any interrupted `stale-carrier-hold*` paying row must finish transitioning
  // to `held` and NEVER be treated as an ordinary dead payment to re-drive.
  const interruptedStaleHolds = stale.filter((cohort) =>
    cohort.payer?.startsWith("stale-carrier-hold"),
  );
  if (interruptedStaleHolds.length > 0) {
    await releaseContinuationFoldPayment({
      cohortIds: interruptedStaleHolds.map((cohort) => cohort.cohortId),
      to: "held",
      now: Date.now(),
    });
    totals.held += interruptedStaleHolds.length;
    for (const cohort of interruptedStaleHolds) {
      log.warn(
        `[continuation:fold-cohort-held] cohort=${cohort.cohortId} session=${cohort.ownerSessionKey} amount=${cohort.amount}: finished interrupted stale-carrier hold without re-driving payment`,
      );
    }
  }
  const byOwner = new Map<
    string,
    { owner: string; targetAgentId?: string; cohorts: ContinuationFoldCohort[] }
  >();
  for (const cohort of stale) {
    if (cohort.payer?.startsWith("stale-carrier-hold")) {
      continue;
    }
    const groupKey = `${cohort.ownerSessionKey}\0${cohort.targetAgentId ?? ""}`;
    const existing = byOwner.get(groupKey);
    if (existing) {
      existing.cohorts.push(cohort);
    } else {
      byOwner.set(groupKey, {
        owner: cohort.ownerSessionKey,
        ...(cohort.targetAgentId !== undefined ? { targetAgentId: cohort.targetAgentId } : {}),
        cohorts: [cohort],
      });
    }
  }
  const hasProvenOwnerAgent = (owner: string, targetAgentId?: string): boolean =>
    (typeof targetAgentId === "string" && targetAgentId.length > 0) ||
    Boolean(parseAgentSessionKey(owner)?.agentId);

  for (const { owner, targetAgentId, cohorts } of byOwner.values()) {
    if (!hasProvenOwnerAgent(owner, targetAgentId)) {
      await releaseContinuationFoldPayment({
        cohortIds: cohorts.map((cohort) => cohort.cohortId),
        from: "paying",
        to: "held",
        now: Date.now(),
      });
      totals.held += cohorts.length;
      log.warn(
        `[continuation:fold-cohort-held] session=${owner} cohorts=${cohorts.length}: unaddressed unprefixed owner cannot be proven; held visibly`,
      );
      continue;
    }
    let scope: ContinuationChainChargeScope;
    let entry: SessionEntry | undefined;
    try {
      scope = params.resolveScope(owner, targetAgentId);
      entry = readEntry(scope);
    } catch (error) {
      if (error instanceof SessionStoreAgentIdRequiredError) {
        await releaseContinuationFoldPayment({
          cohortIds: cohorts.map((cohort) => cohort.cohortId),
          from: "paying",
          to: "held",
          now: Date.now(),
        });
        totals.held += cohorts.length;
        log.warn(
          `[continuation:fold-cohort-held] session=${owner} cohorts=${cohorts.length}: unaddressed unprefixed owner cannot be proven; held visibly`,
        );
        continue;
      }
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

  // Pass 1: reconcile unpaid event cohorts (child cohorts + any requester whose child is already `paid`).
  const reconcileUnpaidPass = async () => {
    const reconcilableUnpaid = (
      await listContinuationFoldCohorts({ states: ["unpaid"], reconcilableUnpaidOnly: true })
    ).filter(
      (cohort) =>
        cohort.origin === "event" &&
        (params.unpaidCreatedAtOrBefore === undefined ||
          cohort.createdAt <= params.unpaidCreatedAtOrBefore),
    );
    const unpaidByOwner = new Map<
      string,
      { owner: string; targetAgentId?: string; cohorts: ContinuationFoldCohort[] }
    >();
    for (const cohort of reconcilableUnpaid) {
      const groupKey = `${cohort.ownerSessionKey}\0${cohort.targetAgentId ?? ""}`;
      const existing = unpaidByOwner.get(groupKey);
      if (existing) {
        existing.cohorts.push(cohort);
      } else {
        unpaidByOwner.set(groupKey, {
          owner: cohort.ownerSessionKey,
          ...(cohort.targetAgentId !== undefined ? { targetAgentId: cohort.targetAgentId } : {}),
          cohorts: [cohort],
        });
      }
    }
    let settledAny = 0;
    for (const { owner, targetAgentId, cohorts } of unpaidByOwner.values()) {
      if (!hasProvenOwnerAgent(owner, targetAgentId)) {
        await releaseContinuationFoldPayment({
          cohortIds: cohorts.map((cohort) => cohort.cohortId),
          from: "unpaid",
          to: "held",
          now: Date.now(),
        });
        totals.held += cohorts.length;
        log.warn(
          `[continuation:fold-cohort-held] session=${owner} cohorts=${cohorts.length}: unaddressed unprefixed owner cannot be proven; held visibly`,
        );
        continue;
      }
      try {
        const scope = params.resolveScope(owner, targetAgentId);
        const payment = await payContinuationFoldCohorts({
          scope,
          cohortIds: cohorts.map((cohort) => cohort.cohortId),
        });
        totals.charged += payment.charged.length;
        settledAny += payment.charged.length;
        totals.pending += payment.uncharged.length;
      } catch (error) {
        if (error instanceof SessionStoreAgentIdRequiredError) {
          await releaseContinuationFoldPayment({
            cohortIds: cohorts.map((cohort) => cohort.cohortId),
            from: "unpaid",
            to: "held",
            now: Date.now(),
          });
          totals.held += cohorts.length;
          log.warn(
            `[continuation:fold-cohort-held] session=${owner} cohorts=${cohorts.length}: unaddressed unprefixed owner cannot be proven; held visibly`,
          );
          continue;
        }
        totals.pending += cohorts.length;
        log.warn(
          `[continuation:fold-reconcile-unreadable] session=${owner} cohorts=${cohorts.length} error=${formatErrorMessage(error)}: kept for the next pass`,
        );
      }
    }
    return settledAny;
  };

  const settledPass1 = await reconcileUnpaidPass();

  // Pass 2: if pass 1 settled any child cohort to `paid`, reconcile its newly eligible paired requester cohort.
  if (settledPass1 > 0) {
    await reconcileUnpaidPass();
  }

  // Unpaid cohorts whose carriers all went stale (or paired requester cohorts whose child ended `held`)
  // transition atomically `unpaid → held` in ONE commit — never pruned unpaid, never via `paying`.
  const staleUnpaid = (
    await listContinuationFoldCohorts({ states: ["unpaid"], staleUnpaidOnly: true })
  ).filter(
    (cohort) =>
      params.unpaidCreatedAtOrBefore === undefined ||
      cohort.createdAt <= params.unpaidCreatedAtOrBefore,
  );
  if (staleUnpaid.length > 0) {
    const { releasedCohortIds } = await releaseContinuationFoldPayment({
      cohortIds: staleUnpaid.map((cohort) => cohort.cohortId),
      from: "unpaid",
      to: "held",
      payer: "stale-carrier-hold",
      now: Date.now(),
    });
    const heldSet = new Set(releasedCohortIds);
    totals.held += releasedCohortIds.length;
    for (const cohort of staleUnpaid) {
      if (heldSet.has(cohort.cohortId)) {
        log.warn(
          `[continuation:fold-cohort-held] cohort=${cohort.cohortId} session=${cohort.ownerSessionKey} amount=${cohort.amount}: holding unpaid debt visibly instead of dropping or paying without a settled child`,
        );
      }
    }
  }
  return totals;
}
