// Workboard ⇄ OpenReview bridge: every reviewable file on a card (attachment bytes and
// path artifacts) is ingested into the docreview store through its Gateway methods and
// points a Workboard review request at the returned deep link. The file record keeps a
// named outcome (`metadata.attachments[].review` / `metadata.artifacts[].review`), so a
// skipped format or a failed ingest is visible at the row instead of a silent no-op.
// Idempotency is owned by both ends: docreview keys documents by the reference this
// module builds from card id + content, and the review-request upsert keys the entry by
// a deterministic id, so re-runs update in place and never duplicate.
import { createHash } from "node:crypto";
import type {
  WorkboardArtifact,
  WorkboardAttachment,
  WorkboardCard,
  WorkboardReviewLink,
} from "@openclaw/workboard-contract";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { asRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { OpenClawPluginApi } from "../api.js";
import type { WorkboardMutationScope } from "./store-inputs.js";
import type { WorkboardStore } from "./store.js";

const log = createSubsystemLogger("workboard");

/** The narrow Gateway surface the sync needs: trusted in-process method dispatch. */
export type OpenReviewGateway = Pick<OpenClawPluginApi["runtime"]["gateway"], "request">;

/** Project only server-held attribution, never raw tool or Gateway parameters. */
function reviewOrigin(card: WorkboardCard, scope?: WorkboardMutationScope) {
  const caller = scope?.mover?.kind === "agent" ? scope.mover : undefined;
  const owner = caller?.agentId || caller?.sessionKey ? caller : card;
  return { cardId: card.id, agentId: owner.agentId, sessionKey: owner.sessionKey };
}

/** A review request can also refer to a document already ingested in chat. */
export async function linkReviewRequestOrigin(
  gateway: OpenReviewGateway | undefined,
  card: WorkboardCard,
  documentId?: string,
  scope?: WorkboardMutationScope,
): Promise<void> {
  if (!gateway || !documentId?.startsWith("doc_")) {
    return;
  }
  try {
    await gateway.request(
      "docreview.ingest.card",
      { documentId, origin: reviewOrigin(card, scope) },
      {
        scopes: ["operator.write"],
      },
    );
  } catch (error) {
    // The card entry is already durable; a missing plugin must not undo the request.
    log.warn(`OpenReview attribution for card ${card.id} failed: ${formatErrorMessage(error)}`);
  }
}

/**
 * How one file's review link resolved. `request` says what the review-request upsert
 * did: `none` when no request was written (skipped or failed before the upsert).
 */
export type WorkboardFileSyncResult = {
  review: WorkboardReviewLink;
  request: "created" | "updated" | "unchanged" | "none";
};

/** Docreview refusal codes that mean "this file cannot be reviewed", not "it broke". */
const SKIPPED_DOC_REVIEW_CODES = new Set(["unsupported-format", "path-outside-roots", "not-found"]);

/**
 * Whether the automatic OpenReview linking runs, read from the Workboard plugin config
 * (`plugins.entries.workboard.config.openReview`). Default ON: the feature is automatic
 * as soon as the plugin is enabled; only an explicit `false` (or `{ enabled: false }`)
 * turns it off, so an operator can stop it without a code change. An unrecognised value
 * keeps the default so a typo cannot silently disable the review linking.
 */
export function resolveWorkboardOpenReviewEnabled(pluginConfig: unknown): boolean {
  const value = asRecord(pluginConfig)?.openReview;
  if (value === false) {
    return false;
  }
  const record = asRecord(value);
  if (record && record.enabled === false) {
    return false;
  }
  return true;
}

export function workboardAttachmentReference(cardId: string, contentSha256: string): string {
  return `workboard-attachment:${cardId}:${contentSha256}`;
}

export function workboardArtifactReference(cardId: string, artifactPath: string): string {
  return `workboard-artifact:${cardId}:${artifactPath}`;
}

/**
 * The deterministic review-request entry id for one card file. Keying on card id plus
 * the file's content identity (hash or path) makes the upsert a replay-safe update: a
 * second attachment with the same content, or a repeated backfill, lands on this entry.
 */
export function workboardReviewRequestId(cardId: string, fileKey: string): string {
  return `wba_${sha256Hex(`${cardId}:${fileKey}`).slice(0, 16)}`;
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/**
 * CARDLINK-NACHZUG-20261214: free-text references inside a card's notes and comments. The
 * scan mirrors the sidecar document-view plugin (Node side) so the Workboard automation
 * links the same references the card detail view shows: http(s) URLs, absolute paths and
 * file-like relative paths; fenced and 4-column code blocks are examples, Markdown punctuation
 * is trimmed.
 */
const TEXT_REF =
  /(?:^|[\s([<"'`])((?:https?):\/\/[^\s<>"'`]+)|(?:^|[\s([<"'`])(\/[A-Za-z0-9._~%+-]+(?:\/[A-Za-z0-9._~%+-]+)*(?:[?#][A-Za-z0-9._~%+&=@-]*)?)|(?:^|[\s([<"'`])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+\.[A-Za-z][A-Za-z0-9]{0,7})/gmu;

const FENCE = /^ {0,3}(\x60{3,}|~{3,})/u;

function scanText(value: string): string {
  const lines: string[] = [];
  let fence: string | undefined;
  for (const rawLine of value.split(/\r?\n/u)) {
    const fenceMatch = FENCE.exec(rawLine);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (fence === undefined) {
        fence = marker;
      } else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        !rawLine.trim().slice(marker.length).trim()
      ) {
        fence = undefined;
      }
      continue;
    }
    if (fence !== undefined) {
      continue;
    }
    if (/^(?: {4}|\t)/u.test(rawLine)) {
      continue;
    }
    lines.push(rawLine);
  }
  return lines.join("\n");
}

/** Markdown punctuation around a reference ("(url).", "`path`") is not part of it. */
function trimRefText(value: string): string {
  let ref = value;
  for (;;) {
    const last = ref.charAt(ref.length - 1);
    if (!last) {
      return ref;
    }
    if (".;:!?,".includes(last) || last === "*") {
      ref = ref.slice(0, -1);
      continue;
    }
    if (last === ")" || last === "]" || last === "}") {
      const open = last === ")" ? "(" : last === "]" ? "[" : "{";
      let opens = 0;
      let closes = 0;
      for (const character of ref) {
        opens += character === open ? 1 : 0;
        closes += character === last ? 1 : 0;
      }
      if (closes > opens) {
        ref = ref.slice(0, -1);
        continue;
      }
    }
    return ref;
  }
}

/** The documentId (or p.documentId) of a reference - only that makes a free-text ref a target. */
function documentIdOf(ref: string): string | undefined {
  const queryAt = ref.indexOf("?");
  if (queryAt < 0) {
    return undefined;
  }
  const query = ref.slice(queryAt + 1).split("#")[0] ?? "";
  for (const part of query.split("&")) {
    const eq = part.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    let key: string;
    let value: string;
    try {
      key = decodeURIComponent(part.slice(0, eq));
      value = decodeURIComponent(part.slice(eq + 1));
    } catch {
      continue;
    }
    if ((key === "documentId" || key === "p.documentId") && value.trim()) {
      return value.trim();
    }
  }
  return undefined;
}

export type WorkboardTextReference = { kind: "url" | "path"; ref: string };

function textRefsFrom(raw: unknown): WorkboardTextReference[] {
  if (typeof raw !== "string" || !raw) {
    return [];
  }
  const refs: WorkboardTextReference[] = [];
  for (const match of scanText(raw).matchAll(TEXT_REF)) {
    const matched = match[1] ?? match[2] ?? match[3];
    if (!matched) {
      continue;
    }
    const ref = trimRefText(matched);
    if (ref) {
      refs.push({ kind: match[1] ? "url" : "path", ref });
    }
  }
  return refs;
}

/** Comment bodies, youngest first; only string bodies, a broken body never throws. */
function commentBodiesOf(card: WorkboardCard): string[] {
  const raw: unknown = card.metadata?.comments;
  if (!Array.isArray(raw)) {
    return [];
  }
  const kept: Array<{ body: string; createdAt: number | undefined; index: number }> = [];
  raw.forEach((item, index) => {
    const record = asRecord(item);
    if (record && typeof record.body === "string") {
      const at = record.createdAt;
      kept.push({
        body: record.body,
        createdAt: typeof at === "number" && Number.isFinite(at) ? at : undefined,
        index,
      });
    }
  });
  kept.sort(
    (left, right) =>
      (right.createdAt ?? Number.NEGATIVE_INFINITY) -
        (left.createdAt ?? Number.NEGATIVE_INFINITY) || right.index - left.index,
  );
  return kept.map((entry) => entry.body);
}

/** Every distinct text reference of a card: notes first, then comments (youngest first). */
export function cardTextReferences(card: WorkboardCard): WorkboardTextReference[] {
  const refs: WorkboardTextReference[] = [];
  const seen = new Set<string>();
  const push = (list: WorkboardTextReference[]) => {
    for (const reference of list) {
      if (seen.has(reference.ref)) {
        continue;
      }
      seen.add(reference.ref);
      refs.push(reference);
    }
  };
  push(textRefsFrom(card.notes));
  for (const body of commentBodiesOf(card)) {
    push(textRefsFrom(body));
  }
  return refs;
}

/** Docreview reference/idempotency key for one text reference; deterministic, replay-safe. */
export function workboardReferenceReference(cardId: string, ref: string): string {
  return `workboard-reference:${cardId}:${ref}`;
}

export type WorkboardReferenceSyncResult = {
  ref: string;
  kind: "url" | "path";
  entryId: string;
  review: WorkboardReviewLink;
  request: "created" | "updated" | "unchanged" | "none";
};

const REFERENCE_URL_NO_ID_DETAIL =
  "The URL names no OpenReview document id (query documentId or p.documentId); only a stored document can be linked.";
const REFERENCE_REQUEST_FAILED = "The review request could not be recorded";

/**
 * Links one text reference from the card's notes/comments. A URL that carries a document id
 * becomes a review request pointing at that link; a URL without one is a named `skipped` state.
 * A path (absolute or file-like relative) is ingested through `docreview.document.ingest` under
 * a deterministic reference; a refusal (format/roots) becomes a named `skipped` state. Never
 * throws for ingest problems; the caller decides how loud a failed state write is.
 */
export async function syncWorkboardReferenceReview(params: {
  store: WorkboardStore;
  gateway: OpenReviewGateway;
  card: WorkboardCard;
  cardId: string;
  reference: WorkboardTextReference;
  controlUiBasePath?: string;
}): Promise<WorkboardReferenceSyncResult> {
  const { store, gateway, card, cardId, reference } = params;
  const ref = reference.ref;
  const entryId = workboardReviewRequestId(cardId, `reference:${ref}`);
  const documentId = documentIdOf(ref);
  if (reference.kind === "url") {
    if (!documentId) {
      // A plain URL is not an ingestible host path and names no stored document: name the gap.
      return {
        ref,
        kind: "url",
        entryId,
        review: { state: "skipped", detail: REFERENCE_URL_NO_ID_DETAIL },
        request: "none",
      };
    }
    if (hasReviewRequest(card, entryId, documentId)) {
      return {
        ref,
        kind: "url",
        entryId,
        review: { state: "ingested", documentId, link: ref },
        request: "unchanged",
      };
    }
    let review: WorkboardReviewLink = { state: "ingested", documentId, link: ref };
    let request: WorkboardReferenceSyncResult["request"] = "none";
    try {
      request = await upsertRequest({
        store,
        cardId,
        card: params.card,
        scope: undefined,
        controlUiBasePath: params.controlUiBasePath,
        entryId,
        documentId,
        label: ref,
        link: ref,
      });
      await linkReviewRequestOrigin(gateway, card, documentId);
    } catch (error) {
      review = {
        state: "error",
        detail: `${REFERENCE_REQUEST_FAILED}: ${formatErrorMessage(error)}`,
        documentId,
        link: ref,
      };
    }
    return { ref, kind: "url", entryId, review, request };
  }
  // A path reference: a standing request for this reference is the idempotent fast path.
  if (card.metadata?.reviewRequests?.some((request) => request.id === entryId)) {
    return { ref, kind: "path", entryId, review: { state: "ingested" }, request: "unchanged" };
  }
  const ingestReference = workboardReferenceReference(cardId, ref);
  const outcome = await ingestViaGateway(gateway, "docreview.document.ingest", {
    origin: reviewOrigin(card),
    path: ref,
    reference: ingestReference,
    idempotencyKey: ingestReference,
  });
  let review = reviewOf(outcome);
  let request: WorkboardReferenceSyncResult["request"] = "none";
  if (outcome.state === "ingested") {
    try {
      request = await upsertRequest({
        store,
        cardId,
        card: params.card,
        scope: undefined,
        controlUiBasePath: params.controlUiBasePath,
        entryId,
        documentId: outcome.documentId,
        label: ref,
        link: outcome.link,
      });
    } catch (error) {
      review = {
        state: "error",
        detail: `${REFERENCE_REQUEST_FAILED}: ${formatErrorMessage(error)}`,
        documentId: outcome.documentId,
        link: outcome.link,
      };
    }
  }
  return { ref, kind: "path", entryId, review, request };
}

function failedReferenceSync(
  cardId: string,
  reference: WorkboardTextReference,
  error: unknown,
): WorkboardReferenceSyncResult {
  return {
    ref: reference.ref,
    kind: reference.kind,
    entryId: workboardReviewRequestId(cardId, `reference:${reference.ref}`),
    review: { state: "error", detail: formatErrorMessage(error) },
    request: "none",
  };
}

/** One backfill item for a text reference; the named reason is never empty for skip/error. */
function referenceItem(result: WorkboardReferenceSyncResult): WorkboardReviewBackfillItem {
  const state = backfillItemState(result);
  return {
    kind: "reference",
    id: result.entryId,
    label: result.ref,
    state,
    ...(state === "skipped" || state === "error"
      ? { reason: result.review.detail ?? "No reason was recorded." }
      : {}),
    ...(result.review.documentId ? { documentId: result.review.documentId } : {}),
    ...(result.review.link ? { link: result.review.link } : {}),
  };
}

/**
 * The comment/notes hook: best effort relative to the write that already succeeded. A review
 * problem is recorded on the card's review requests by the sync itself; only a failure that
 * left no state is logged and dropped, so a comment or notes edit never reports an error for
 * a reference it could not link.
 */
export async function linkCardTextReferencesToOpenReview(params: {
  store: WorkboardStore;
  gateway: OpenReviewGateway | undefined;
  card: WorkboardCard;
  cardId: string;
  controlUiBasePath?: string;
}): Promise<void> {
  if (!params.gateway) {
    return;
  }
  for (const reference of cardTextReferences(params.card)) {
    try {
      await syncWorkboardReferenceReview({
        store: params.store,
        gateway: params.gateway,
        card: params.card,
        cardId: params.cardId,
        reference,
        ...(params.controlUiBasePath === undefined
          ? {}
          : { controlUiBasePath: params.controlUiBasePath }),
      });
    } catch (error) {
      log.warn(
        `openreview reference link ${reference.ref} on card ${params.cardId} failed: ${formatErrorMessage(error)}`,
      );
    }
  }
}

/** The `docReviewCode` travel detail the docreview RPC attaches to refused requests. */
function docReviewErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const details = (error as { details?: unknown }).details;
  const record = asRecord(details);
  const code = record?.docReviewCode;
  return typeof code === "string" ? code : undefined;
}

type OpenReviewIngestOutcome =
  | { state: "ingested"; documentId: string; revisionId: string; link: string }
  | { state: "skipped"; detail: string }
  | { state: "error"; detail: string };

function readIngested(payload: unknown): OpenReviewIngestOutcome {
  const record = asRecord(payload);
  const document = record ? asRecord(record.document) : undefined;
  const revision = record ? asRecord(record.revision) : undefined;
  const documentId = typeof document?.id === "string" ? document.id : undefined;
  const revisionId = typeof revision?.id === "string" ? revision.id : undefined;
  const link = typeof record?.link === "string" ? record.link : undefined;
  if (!documentId || !revisionId || !link) {
    return { state: "error", detail: "OpenReview returned an incomplete ingest result." };
  }
  return { state: "ingested", documentId, revisionId, link };
}

async function ingestViaGateway(
  gateway: OpenReviewGateway,
  method: "docreview.document.ingestBytes" | "docreview.document.ingest",
  params: Record<string, unknown>,
): Promise<OpenReviewIngestOutcome> {
  try {
    const payload = await gateway.request<unknown>(method, params, {
      scopes: ["operator.write"],
    });
    return readIngested(payload);
  } catch (error) {
    const code = docReviewErrorCode(error);
    const detail = formatErrorMessage(error);
    // A named refusal (unsupported format, path outside the review roots) is a decision,
    // not a fault: it becomes a visible `skipped` state instead of an error.
    return code && SKIPPED_DOC_REVIEW_CODES.has(code)
      ? { state: "skipped", detail }
      : { state: "error", detail };
  }
}

function reviewOf(outcome: OpenReviewIngestOutcome): WorkboardReviewLink {
  return outcome.state === "ingested"
    ? { state: "ingested", documentId: outcome.documentId, link: outcome.link }
    : { state: outcome.state, detail: outcome.detail };
}

function hasReviewRequest(card: WorkboardCard, entryId: string, documentId: string): boolean {
  return (
    card.metadata?.reviewRequests?.some(
      (request) => request.id === entryId || request.documentId === documentId,
    ) ?? false
  );
}

/** One review-request upsert; `changed` plus the prior presence separates create/update. */
async function upsertRequest(params: {
  store: WorkboardStore;
  cardId: string;
  card: WorkboardCard;
  scope: WorkboardMutationScope | undefined;
  controlUiBasePath: string | undefined;
  entryId: string;
  documentId: string;
  label: string;
  link: string;
}): Promise<"created" | "updated" | "unchanged"> {
  const preexisting = hasReviewRequest(params.card, params.entryId, params.documentId);
  const result = await params.store.upsertReviewRequest(
    params.cardId,
    {
      id: params.entryId,
      documentId: params.documentId,
      label: params.label,
      link: params.link,
      requestedBy: "workboard",
    },
    params.scope,
    params.controlUiBasePath,
  );
  if (!result.changed) {
    return "unchanged";
  }
  return preexisting ? "updated" : "created";
}

/**
 * Links one stored attachment to OpenReview: ingest the bytes through
 * `docreview.document.ingestBytes`, upsert the card's review request, and record the
 * named outcome on the attachment. Never throws for ingest problems; the state carries
 * the reason. Only a failed state write itself rejects (the caller decides how loud
 * that is).
 */
export async function syncWorkboardAttachmentReview(params: {
  store: WorkboardStore;
  gateway: OpenReviewGateway;
  card: WorkboardCard;
  cardId: string;
  attachment: WorkboardAttachment;
  scope?: WorkboardMutationScope;
  controlUiBasePath?: string;
}): Promise<WorkboardFileSyncResult> {
  const { store, gateway, cardId, card, attachment } = params;
  const stored = await store.getAttachment(attachment.id);
  if (!stored) {
    // The index row survived without its bytes: name it at the row, never a silent skip.
    const review: WorkboardReviewLink = {
      state: "error",
      detail: "The stored attachment bytes are missing; re-add the file.",
    };
    await store.setAttachmentReview(cardId, attachment.id, review, params.scope);
    return { review, request: "none" };
  }
  const contentSha256 = sha256Hex(new Uint8Array(Buffer.from(stored.contentBase64, "base64")));
  const reference = workboardAttachmentReference(cardId, contentSha256);
  const entryId = workboardReviewRequestId(cardId, contentSha256);
  const settled = attachment.review;
  if (
    settled?.state === "ingested" &&
    settled.documentId &&
    hasReviewRequest(card, entryId, settled.documentId)
  ) {
    // A previous run already linked this exact content and its request still stands.
    return { review: settled, request: "unchanged" };
  }
  const outcome = await ingestViaGateway(gateway, "docreview.document.ingestBytes", {
    origin: reviewOrigin(card, params.scope),
    name: attachment.fileName,
    contentBase64: stored.contentBase64,
    ...(attachment.mimeType ? { declaredMime: attachment.mimeType } : {}),
    reference,
    idempotencyKey: reference,
  });
  let review = reviewOf(outcome);
  let request: WorkboardFileSyncResult["request"] = "none";
  if (outcome.state === "ingested") {
    try {
      request = await upsertRequest({
        store,
        cardId,
        card: params.card,
        scope: params.scope,
        controlUiBasePath: params.controlUiBasePath,
        entryId,
        documentId: outcome.documentId,
        label: attachment.fileName,
        link: outcome.link,
      });
    } catch (error) {
      // The document is ingested but its request could not be recorded; say so at the
      // row instead of reporting a link the review section does not show.
      review = {
        state: "error",
        detail: `The review request could not be recorded: ${formatErrorMessage(error)}`,
        documentId: outcome.documentId,
        link: outcome.link,
      };
    }
  }
  await store.setAttachmentReview(cardId, attachment.id, review, params.scope);
  return { review, request };
}

/**
 * Links one path artifact to OpenReview through `docreview.document.ingest` (the
 * docreview fileRoots own what a path may reach; a path outside them is a named
 * `skipped` state, never a workaround). URL-only artifacts get the same named state
 * for the missing host path.
 */
export async function syncWorkboardArtifactReview(params: {
  store: WorkboardStore;
  gateway: OpenReviewGateway;
  card: WorkboardCard;
  cardId: string;
  artifact: WorkboardArtifact;
  scope?: WorkboardMutationScope;
  controlUiBasePath?: string;
}): Promise<WorkboardFileSyncResult> {
  const { store, gateway, cardId, card, artifact } = params;
  const artifactPath = artifact.path?.trim();
  if (!artifactPath) {
    const review: WorkboardReviewLink = {
      state: "skipped",
      detail: "The artifact has no host path that OpenReview could open.",
    };
    await store.setArtifactReview(cardId, artifact.id, review, params.scope);
    return { review, request: "none" };
  }
  const reference = workboardArtifactReference(cardId, artifactPath);
  const entryId = workboardReviewRequestId(cardId, `artifact:${artifactPath}`);
  const label = artifact.label?.trim() || artifactPath.split(/[\\/]/u).pop() || artifactPath;
  const settled = artifact.review;
  if (
    settled?.state === "ingested" &&
    settled.documentId &&
    hasReviewRequest(card, entryId, settled.documentId)
  ) {
    return { review: settled, request: "unchanged" };
  }
  const outcome = await ingestViaGateway(gateway, "docreview.document.ingest", {
    origin: reviewOrigin(card, params.scope),
    path: artifactPath,
    reference,
    idempotencyKey: reference,
  });
  let review = reviewOf(outcome);
  let request: WorkboardFileSyncResult["request"] = "none";
  if (outcome.state === "ingested") {
    try {
      request = await upsertRequest({
        store,
        cardId,
        card: params.card,
        scope: params.scope,
        controlUiBasePath: params.controlUiBasePath,
        entryId,
        documentId: outcome.documentId,
        label,
        link: outcome.link,
      });
    } catch (error) {
      review = {
        state: "error",
        detail: `The review request could not be recorded: ${formatErrorMessage(error)}`,
        documentId: outcome.documentId,
        link: outcome.link,
      };
    }
  }
  await store.setArtifactReview(cardId, artifact.id, review, params.scope);
  return { review, request };
}

export type WorkboardReviewBackfillItemState =
  | "created"
  | "updated"
  | "unchanged"
  | "skipped"
  | "error";

export type WorkboardReviewBackfillItem = {
  kind: "attachment" | "artifact" | "reference";
  id: string;
  label: string;
  state: WorkboardReviewBackfillItemState;
  /** Why the item was skipped or failed; the named reason, never empty for those. */
  reason?: string;
  documentId?: string;
  link?: string;
};

export type WorkboardReviewBackfillCard = {
  cardId: string;
  title: string;
  items: WorkboardReviewBackfillItem[];
};

/**
 * The backfill's answer: one item per card attachment and artifact that was looked at,
 * with named states, plus roll-up counters. `cards` counts every scanned card;
 * `results` carries only cards that had at least one file. The run never changes a
 * card's own status.
 */
export type WorkboardReviewBackfillReport = {
  cards: number;
  items: number;
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  errors: number;
  results: WorkboardReviewBackfillCard[];
};

function backfillItemState(result: WorkboardFileSyncResult): WorkboardReviewBackfillItemState {
  if (result.review.state === "skipped") {
    return "skipped";
  }
  if (result.review.state === "error") {
    return "error";
  }
  return result.request === "none" ? "unchanged" : result.request;
}

/** A state write that failed still belongs in the report, by name. */
function failedFileSync(error: unknown): WorkboardFileSyncResult {
  return { review: { state: "error", detail: formatErrorMessage(error) }, request: "none" };
}

function itemFromSync(
  kind: "attachment" | "artifact",
  id: string,
  label: string,
  result: WorkboardFileSyncResult,
): WorkboardReviewBackfillItem {
  const state = backfillItemState(result);
  return {
    kind,
    id,
    label,
    state,
    ...(state === "skipped" || state === "error"
      ? { reason: result.review.detail ?? "No reason was recorded." }
      : {}),
    ...(result.review.documentId ? { documentId: result.review.documentId } : {}),
    ...(result.review.link ? { link: result.review.link } : {}),
  };
}

/**
 * Walks every card once and links each attachment and path artifact idempotently.
 * A repeated run revisits settled rows through the fast path (no ingest call, no
 * write) and retries rows whose last attempt was skipped or failed, so fixing a path
 * or enabling OpenReview and running again is all it takes.
 */
export async function backfillWorkboardReviewLinks(params: {
  store: WorkboardStore;
  gateway: OpenReviewGateway;
  controlUiBasePath?: string;
}): Promise<WorkboardReviewBackfillReport> {
  const { store, gateway } = params;
  const cards = await store.list();
  const results: WorkboardReviewBackfillCard[] = [];
  const counts = { created: 0, updated: 0, unchanged: 0, skipped: 0, errors: 0 };
  let items = 0;
  for (const card of cards) {
    const cardItems: WorkboardReviewBackfillItem[] = [];
    for (const attachment of card.metadata?.attachments ?? []) {
      const result = await syncWorkboardAttachmentReview({
        store,
        gateway,
        card,
        cardId: card.id,
        attachment,
        ...(params.controlUiBasePath === undefined
          ? {}
          : { controlUiBasePath: params.controlUiBasePath }),
      }).catch(failedFileSync);
      cardItems.push(itemFromSync("attachment", attachment.id, attachment.fileName, result));
    }
    for (const artifact of card.metadata?.artifacts ?? []) {
      const label =
        artifact.label?.trim() || artifact.path?.trim() || artifact.url?.trim() || artifact.id;
      const result = await syncWorkboardArtifactReview({
        store,
        gateway,
        card,
        cardId: card.id,
        artifact,
        ...(params.controlUiBasePath === undefined
          ? {}
          : { controlUiBasePath: params.controlUiBasePath }),
      }).catch(failedFileSync);
      cardItems.push(itemFromSync("artifact", artifact.id, label, result));
    }
    for (const reference of cardTextReferences(card)) {
      const result = await syncWorkboardReferenceReview({
        store,
        gateway,
        card,
        cardId: card.id,
        reference,
        ...(params.controlUiBasePath === undefined
          ? {}
          : { controlUiBasePath: params.controlUiBasePath }),
      }).catch((error) => failedReferenceSync(card.id, reference, error));
      cardItems.push(referenceItem(result));
    }
    if (cardItems.length > 0) {
      items += cardItems.length;
      for (const item of cardItems) {
        switch (item.state) {
          case "created":
            counts.created += 1;
            break;
          case "updated":
            counts.updated += 1;
            break;
          case "unchanged":
            counts.unchanged += 1;
            break;
          case "skipped":
            counts.skipped += 1;
            break;
          case "error":
            counts.errors += 1;
            break;
        }
      }
      results.push({ cardId: card.id, title: card.title, items: cardItems });
    }
  }
  return { cards: cards.length, items, ...counts, results };
}

/**
 * The add-path hook: best effort relative to the attachment write that already
 * succeeded. A review problem is recorded on the attachment by the sync itself; only a
 * failure that left no state (for example the card's claim moved between the add and
 * the state write) is logged and dropped, so `workboard_attachment_add` never reports
 * an error for a stored attachment.
 */
export async function linkAddedAttachmentToOpenReview(params: {
  store: WorkboardStore;
  gateway: OpenReviewGateway | undefined;
  card: WorkboardCard;
  cardId: string;
  scope?: WorkboardMutationScope;
  controlUiBasePath?: string;
}): Promise<void> {
  if (!params.gateway) {
    return;
  }
  const attachment = params.card.metadata?.attachments?.at(-1);
  if (!attachment) {
    return;
  }
  try {
    await syncWorkboardAttachmentReview({
      store: params.store,
      gateway: params.gateway,
      card: params.card,
      cardId: params.cardId,
      attachment,
      ...(params.scope === undefined ? {} : { scope: params.scope }),
      ...(params.controlUiBasePath === undefined
        ? {}
        : { controlUiBasePath: params.controlUiBasePath }),
    });
  } catch (error) {
    log.warn(
      `openreview link for attachment ${attachment.id} on card ${params.cardId} failed: ${formatErrorMessage(error)}`,
    );
  }
}
