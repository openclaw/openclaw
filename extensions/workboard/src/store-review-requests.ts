// Workboard review-request family: documents a human must review, each with its own deep
// link and open/done status. Own field family (`metadata.reviewRequests` ->
// `review_requests_json`), own file and own bounds, so the review case (`metadata.review`,
// which annotates a document) and the neighbouring card lists stay untouched. Entries are
// upserted and resolved through this module's pure helpers; the store methods and tools
// are only the persistence around them.
import { isDeepStrictEqual } from "node:util";
import {
  WORKBOARD_REVIEW_REQUEST_STATUSES,
  type WorkboardMetadata,
  type WorkboardReviewRequest,
  type WorkboardReviewRequestStatus,
} from "@openclaw/workboard-contract";
import { resolveOptionalIntegerOption } from "openclaw/plugin-sdk/number-runtime";
import { isRecord, normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { definedFields } from "../record-fields.js";
import { isSafeWorkboardReviewRequestLink } from "./review-request-link.js";
import type {
  WorkboardReviewRequestResolveInput,
  WorkboardReviewRequestUpsertInput,
} from "./store-inputs.js";

export const MAX_WORKBOARD_REVIEW_REQUESTS = 20;
export const MAX_WORKBOARD_REVIEW_REQUEST_BYTES = 16 * 1024;

const MAX_REVIEW_REQUEST_ID = 160;
const MAX_REVIEW_REQUEST_LABEL = 200;
const MAX_REVIEW_REQUEST_REASON = 500;
const MAX_REVIEW_REQUEST_LINK = 512;
const MAX_REVIEW_REQUEST_ACTOR = 160;

/**
 * A present string member over its bound refuses the write instead of being truncated:
 * silently shortening a document name or a reason would be a silent data change, and a
 * truncated link would point somewhere the reviewer never asked for. An absent member
 * returns undefined for the caller to treat as "missing".
 */
function strictText(value: unknown, max: number, field: string): string | undefined {
  const text = normalizeOptionalString(value);
  if (!text) {
    return undefined;
  }
  if (text.length > max) {
    throw new Error(`review request ${field} exceeds its bound: at most ${max} characters.`);
  }
  return text;
}

function timestamp(value: unknown): number | undefined {
  return resolveOptionalIntegerOption(value, { min: 0 }) || undefined;
}

function normalizeStatus(value: unknown): WorkboardReviewRequestStatus {
  // No coercion and no default: a value outside open/done is refused, and so is an
  // absent, empty, wrongly typed or unknown one.
  if (
    typeof value !== "string" ||
    !(WORKBOARD_REVIEW_REQUEST_STATUSES as readonly string[]).includes(value)
  ) {
    throw new Error(
      `review request status must be one of: ${WORKBOARD_REVIEW_REQUEST_STATUSES.join(", ")} (got ${JSON.stringify(value)}).`,
    );
  }
  return value as WorkboardReviewRequestStatus;
}

function normalizeLink(value: unknown): string {
  const link = strictText(value, MAX_REVIEW_REQUEST_LINK, "link");
  if (!link) {
    throw new Error("review request link is required.");
  }
  if (!isSafeWorkboardReviewRequestLink(link)) {
    throw new Error(
      `review request link must be a site-relative path or an http(s) URL (got ${JSON.stringify(link)}).`,
    );
  }
  return link;
}

/** The deterministic deep link the docreview UI owns; used when the caller names none. */
function defaultReviewRequestLink(documentId: string, basePath?: string): string {
  const base = basePath?.trim().replace(/^\/+|\/+$/gu, "");
  return `${base ? "/" + base : ""}/openreview?p.documentId=${encodeURIComponent(documentId)}`;
}

/**
 * One entry. A member that cannot be read whole drops the entry instead of storing half a
 * record, following the neighbouring list fields; a rule violation (an unsafe link, an
 * unknown status, an over-bound member) refuses by name because silently dropping a
 * *complete* request would hide work.
 */
function normalizeEntry(value: unknown): WorkboardReviewRequest | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = strictText(value.id, MAX_REVIEW_REQUEST_ID, "id");
  const documentId = strictText(value.documentId, MAX_REVIEW_REQUEST_ID, "documentId");
  const label = strictText(value.label, MAX_REVIEW_REQUEST_LABEL, "label");
  const createdAt = timestamp(value.createdAt);
  if (!id || !documentId || !label || !createdAt) {
    return undefined;
  }
  return definedFields({
    id,
    documentId,
    label,
    reason: strictText(value.reason, MAX_REVIEW_REQUEST_REASON, "reason"),
    link: normalizeLink(value.link),
    status: normalizeStatus(value.status),
    createdAt,
    updatedAt: timestamp(value.updatedAt),
    requestedBy: strictText(value.requestedBy, MAX_REVIEW_REQUEST_ACTOR, "requestedBy"),
    completedAt: timestamp(value.completedAt),
  });
}

/**
 * Normalize one `metadata.reviewRequests` list. Bounds are refused by name, never
 * trimmed: the metadata trim does not know this family and would otherwise drop a
 * comment or a proof to make room for review requests. The list is also what makes the
 * "keyed by document" upsert true, so a repeated document id or entry id is refused.
 */
export function normalizeWorkboardReviewRequests(value: unknown): WorkboardReviewRequest[] {
  if (!Array.isArray(value)) {
    throw new Error("review requests must be a list.");
  }
  // The bound reads the raw input, before malformed rows are dropped: a list longer than
  // the cap is refused as a whole rather than accepted because enough rows were dropped.
  if (value.length > MAX_WORKBOARD_REVIEW_REQUESTS) {
    throw new Error(
      `review requests exceed their bound: at most ${MAX_WORKBOARD_REVIEW_REQUESTS} entries (got ${value.length}).`,
    );
  }
  const requests: WorkboardReviewRequest[] = [];
  for (const entry of value) {
    const request = normalizeEntry(entry);
    if (!request) {
      continue;
    }
    if (requests.some((existing) => existing.documentId === request.documentId)) {
      throw new Error(
        `review requests must name each document once (repeated ${JSON.stringify(request.documentId)}).`,
      );
    }
    if (requests.some((existing) => existing.id === request.id)) {
      throw new Error(
        `review requests must name each entry once (repeated ${JSON.stringify(request.id)}).`,
      );
    }
    requests.push(request);
  }
  const bytes = Buffer.byteLength(JSON.stringify(requests), "utf8");
  if (bytes > MAX_WORKBOARD_REVIEW_REQUEST_BYTES) {
    throw new Error(
      `review requests exceed their bound: at most ${MAX_WORKBOARD_REVIEW_REQUEST_BYTES} bytes of review-request data (got ${bytes}).`,
    );
  }
  return requests;
}

/**
 * What one metadata write resolves to for the review-request family.
 */
export type ResolvedWorkboardReviewRequests = {
  /** The list to store, or `undefined` when the write carries none or clears it. */
  reviewRequests: WorkboardReviewRequest[] | undefined;
  /**
   * Whether *this write* introduced or changed review-request data. The budget guard is
   * gated on it: a write with nothing to do with review requests must never be refused
   * with a review-request-named error just because the card holds some.
   */
  reviewRequestsWritten: boolean;
};

/**
 * Resolve the `reviewRequests` member of a metadata write. A write that does not mention
 * it keeps the stored list, `null` (and an empty list) clears it, and a restated list
 * that deep-equals the stored one is not a write at all - the same shape
 * `resolveWorkboardReview` gives its family.
 */
export function resolveWorkboardReviewRequests(
  patchMetadata: Record<string, unknown>,
  stored: WorkboardReviewRequest[] | undefined,
): ResolvedWorkboardReviewRequests {
  if (!Object.hasOwn(patchMetadata, "reviewRequests")) {
    return { reviewRequests: stored, reviewRequestsWritten: false };
  }
  const patch = patchMetadata.reviewRequests;
  if (patch === null) {
    return { reviewRequests: undefined, reviewRequestsWritten: false };
  }
  // `undefined` is absent, not a clear - the same reading `interaction`, `stale` and
  // `review` give it - so a key nobody set cannot silently throw the list away.
  if (patch === undefined) {
    return { reviewRequests: stored, reviewRequestsWritten: false };
  }
  const reviewRequests = normalizeWorkboardReviewRequests(patch);
  if (reviewRequests.length === 0) {
    return { reviewRequests: undefined, reviewRequestsWritten: false };
  }
  return {
    reviewRequests,
    reviewRequestsWritten: !stored || !isDeepStrictEqual(reviewRequests, stored),
  };
}

/**
 * Whether a metadata *patch* introduces review-request data. Same inputs and same
 * predicate as the resolution inside `normalizeMetadata`, kept here so the family owns
 * the reading; the card writers carry it to every metadata trim that runs after that
 * normalization, so a later trim cannot shed a comment for the list.
 */
export function reviewRequestsWrittenInPatch(
  patchMetadata: unknown,
  stored?: WorkboardReviewRequest[],
): boolean {
  return resolveWorkboardReviewRequests(isRecord(patchMetadata) ? patchMetadata : {}, stored)
    .reviewRequestsWritten;
}

/**
 * The guard the metadata trim runs for a *review-request-bearing* write only: a list that
 * does not fit *alongside* card data that fits on its own is refused by name, so the trim
 * never displaces a comment or a proof to make room for it. A write that carries no
 * review requests passes `reviewRequestsWritten: false` and keeps the ordinary trim.
 */
export function assertReviewRequestsFitMetadataBudget(
  metadata: WorkboardMetadata,
  metadataByteSize: (value: WorkboardMetadata) => number,
  budget: number,
): void {
  const reviewRequests = metadata.reviewRequests;
  if (!reviewRequests) {
    return;
  }
  if (metadataByteSize(metadata) <= budget) {
    return;
  }
  const { reviewRequests: _reviewRequests, ...rest } = metadata;
  if (metadataByteSize(rest as WorkboardMetadata) > budget) {
    return;
  }
  throw new Error(
    "review requests do not fit the card metadata budget alongside the card's other data; " +
      "store fewer or shorter review requests rather than displacing a comment, proof or artifact.",
  );
}

export type WorkboardReviewRequestUpsertResult = {
  entries: WorkboardReviewRequest[];
  entry: WorkboardReviewRequest;
  changed: boolean;
};

/**
 * Upsert one request, keyed by the explicit entry id first and by the document id second:
 * a repeat that names the document updates the entry a previous call created under its
 * own id, so one document never lands twice. Provided members update in place; the id,
 * the status and `createdAt` never change here - a resolved request stays done - and a
 * call that changes nothing reports `changed: false` so the caller can skip the write,
 * its `updatedAt` bump and its event.
 */
export function upsertWorkboardReviewRequest(
  entries: readonly WorkboardReviewRequest[] | undefined,
  input: WorkboardReviewRequestUpsertInput,
  now: number,
  controlUiBasePath?: string,
): WorkboardReviewRequestUpsertResult {
  const documentId = strictText(input.documentId, MAX_REVIEW_REQUEST_ID, "documentId");
  if (!documentId) {
    throw new Error("review request documentId is required.");
  }
  const providedId = strictText(input.id, MAX_REVIEW_REQUEST_ID, "id");
  const explicitId = providedId ?? documentId;
  const list = [...(entries ?? [])];
  // The lookup follows the caller: an explicit entry id is the key it named, and a call
  // without one is keyed by the document - never the other way round, so a document id
  // that happens to equal another entry id cannot retarget that entry.
  const existing = providedId
    ? list.find((entry) => entry.id === providedId)
    : list.find((entry) => entry.documentId === documentId);
  if (existing && existing.documentId !== documentId) {
    throw new Error(
      `review request id ${JSON.stringify(providedId)} already belongs to document ${JSON.stringify(existing.documentId)}.`,
    );
  }
  const label =
    strictText(input.label, MAX_REVIEW_REQUEST_LABEL, "label") ?? existing?.label ?? documentId;
  const reason = strictText(input.reason, MAX_REVIEW_REQUEST_REASON, "reason") ?? existing?.reason;
  const link =
    strictText(input.link, MAX_REVIEW_REQUEST_LINK, "link") ??
    existing?.link ??
    defaultReviewRequestLink(documentId, controlUiBasePath);
  if (!isSafeWorkboardReviewRequestLink(link)) {
    throw new Error(
      `review request link must be a site-relative path or an http(s) URL (got ${JSON.stringify(link)}).`,
    );
  }
  const requestedBy =
    strictText(input.requestedBy, MAX_REVIEW_REQUEST_ACTOR, "requestedBy") ?? existing?.requestedBy;
  if (!existing) {
    const entry: WorkboardReviewRequest = definedFields({
      id: explicitId,
      documentId,
      label,
      reason,
      link,
      status: "open" as const,
      createdAt: now,
      requestedBy,
    });
    return {
      entries: normalizeWorkboardReviewRequests([...list, entry]),
      entry,
      changed: true,
    };
  }
  if (list.some((entry) => entry !== existing && entry.documentId === documentId)) {
    throw new Error(`review request already exists for document: ${documentId}`);
  }
  const { updatedAt: _storedUpdatedAt, ...current } = existing;
  // The stored id is kept: an entry created under an explicit id keeps it when a later
  // call is keyed by the document alone.
  const next = definedFields({ ...current, documentId, label, reason, link, requestedBy });
  if (isDeepStrictEqual(next, current)) {
    return { entries: list, entry: existing, changed: false };
  }
  const updated: WorkboardReviewRequest = { ...next, updatedAt: now };
  return {
    entries: list.map((entry) => (entry === existing ? updated : entry)),
    entry: updated,
    changed: true,
  };
}

export type WorkboardReviewRequestResolveResult = {
  entries: WorkboardReviewRequest[];
  entry?: WorkboardReviewRequest;
  removed: boolean;
  changed: boolean;
};

/**
 * Resolve one request: `status` moves its own open/done lifecycle (`done` stamps
 * `completedAt`, `open` clears it), or `remove: true` drops the entry. It never touches
 * the card's status. An identical repeat reports `changed: false`, so a replayed
 * completion settles nothing and appends no event.
 */
export function resolveWorkboardReviewRequest(
  entries: readonly WorkboardReviewRequest[] | undefined,
  input: WorkboardReviewRequestResolveInput,
  now: number,
): WorkboardReviewRequestResolveResult {
  const explicitId = strictText(input.id, MAX_REVIEW_REQUEST_ID, "id");
  const documentId = strictText(input.documentId, MAX_REVIEW_REQUEST_ID, "documentId");
  if (!explicitId && !documentId) {
    throw new Error("review request resolve needs id or documentId.");
  }
  if (input.remove !== undefined && typeof input.remove !== "boolean") {
    throw new Error("review request remove must be a boolean.");
  }
  const status = input.status === undefined ? undefined : normalizeStatus(input.status);
  if (input.remove !== true && status === undefined) {
    throw new Error("Pass status or remove: true.");
  }
  const list = [...(entries ?? [])];
  let index = explicitId ? list.findIndex((entry) => entry.id === explicitId) : -1;
  if (index < 0 && documentId) {
    index = list.findIndex((entry) => entry.documentId === documentId);
  }
  if (index < 0) {
    throw new Error(`review request not found: ${explicitId ?? documentId}`);
  }
  const existing = list[index]!;
  if (input.remove === true) {
    list.splice(index, 1);
    return { entries: list, removed: true, changed: true };
  }
  // The guard above refused a non-remove call without a status and the remove branch
  // already returned, so a defined status remains here; the fallback only satisfies a
  // reader that cannot follow that control flow.
  const nextStatus = status ?? existing.status;
  const completedAt =
    nextStatus === "done" ? (existing.status === "done" ? existing.completedAt : now) : undefined;
  // completedAt belongs to the done state: reopening drops it rather than carrying a
  // stale completion time into an open entry.
  const { completedAt: _previousCompletedAt, ...reopenable } = existing;
  const candidate: WorkboardReviewRequest = {
    ...reopenable,
    status: nextStatus,
    ...(completedAt === undefined ? {} : { completedAt }),
  };
  if (isDeepStrictEqual(candidate, existing)) {
    return { entries: list, entry: existing, removed: false, changed: false };
  }
  const updated: WorkboardReviewRequest = { ...candidate, updatedAt: now };
  list[index] = updated;
  return { entries: list, entry: updated, removed: false, changed: true };
}
