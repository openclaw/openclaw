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
  kind: "attachment" | "artifact";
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
