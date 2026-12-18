import { DocReviewError } from "../errors.js";
import { assertOfficeRangeAnchor, assertPdfRectAnchor, assertTextQuoteAnchor } from "./anchors.js";
import { annotationId, replyId } from "./ids.js";
import {
  ANNOTATION_ORIGINS,
  ANNOTATION_SEVERITIES,
  ANNOTATION_TOOLS,
  ANNOTATION_VIA,
  TRIAGE_STATES,
  type Annotation,
  type AnnotationAnchor,
  type AnnotationHistoryEntry,
  type AnnotationOrigin,
  type AnnotationProposal,
  type AnnotationReply,
  type AnnotationSeverity,
  type AnnotationTool,
  type AnnotationVia,
  type ResolutionState,
  type SpeechSegmentRef,
  type TriageState,
} from "./model.js";

/** Tools whose remark is the annotation: an empty body loses the review. */
const TOOLS_REQUIRING_BODY = new Set<AnnotationTool>(["note", "text-box", "comment", "stamp"]);

export type AuthorIdentity = { author: string; origin: AnnotationOrigin };

export type CreateAnnotationInput = {
  documentId: string;
  revisionId: string;
  tool: AnnotationTool;
  anchor: AnnotationAnchor;
  body?: string;
  color?: string;
  stamp?: string;
  author: string;
  origin: AnnotationOrigin;
  via: AnnotationVia;
  offsetMs: number;
  createdAt?: string;
  agentRunId?: string;
  severity?: AnnotationSeverity;
  proposal?: AnnotationProposal;
};

export function parseTool(value: unknown): AnnotationTool {
  const tool = typeof value === "string" ? (value as AnnotationTool) : undefined;
  if (!tool || !ANNOTATION_TOOLS.includes(tool)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown annotation tool; expected one of ${ANNOTATION_TOOLS.join(", ")}`,
    );
  }
  return tool;
}

export function parseTriageState(value: unknown): TriageState {
  const state = typeof value === "string" ? (value as TriageState) : undefined;
  if (!state || !TRIAGE_STATES.includes(state)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown triage state; expected one of ${TRIAGE_STATES.join(", ")}`,
    );
  }
  return state;
}

function parseOrigin(value: unknown): AnnotationOrigin {
  const origin = typeof value === "string" ? (value as AnnotationOrigin) : undefined;
  if (!origin || !ANNOTATION_ORIGINS.includes(origin)) {
    throw new DocReviewError("invalid-input", "an annotation needs an origin of agent or human");
  }
  return origin;
}

function parseVia(value: unknown, origin: AnnotationOrigin): AnnotationVia {
  const via = typeof value === "string" ? (value as AnnotationVia) : undefined;
  if (!via || !ANNOTATION_VIA.includes(via)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown annotation source; expected one of ${ANNOTATION_VIA.join(", ")}`,
    );
  }
  if (origin === "agent" && via !== "agent") {
    throw new DocReviewError("invalid-input", "an agent annotation must carry the agent source");
  }
  if (origin === "human" && via === "agent") {
    throw new DocReviewError("invalid-input", "a human annotation cannot carry the agent source");
  }
  return via;
}

function parseSeverity(value: unknown): AnnotationSeverity | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  const severity = typeof value === "string" ? (value as AnnotationSeverity) : undefined;
  if (!severity || !ANNOTATION_SEVERITIES.includes(severity)) {
    throw new DocReviewError(
      "invalid-input",
      `unknown severity; expected one of ${ANNOTATION_SEVERITIES.join(", ")}`,
    );
  }
  return severity;
}

function requireNonEmpty(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new DocReviewError("invalid-input", `${field} must be a non-empty string`);
  }
  return value;
}

function requireIsoTimestamp(value: unknown, field: string): string {
  const text = requireNonEmpty(value, field);
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed)) {
    throw new DocReviewError("invalid-input", `${field} must be an ISO timestamp`);
  }
  return new Date(parsed).toISOString();
}

function requireOffsetMs(value: unknown): number {
  if (!Number.isInteger(value) || (value as number) < 0) {
    throw new DocReviewError(
      "invalid-input",
      "the session offset must be a whole number of milliseconds from the review start",
    );
  }
  return value as number;
}

export function validateAnchor(anchor: AnnotationAnchor): AnnotationAnchor {
  switch (anchor.kind) {
    case "pdf-rect":
      assertPdfRectAnchor(anchor);
      return anchor;
    case "text-quote":
      assertTextQuoteAnchor(anchor);
      return anchor;
    case "office-range":
      assertOfficeRangeAnchor(anchor);
      return anchor;
    case "document":
      return { kind: "document" };
    default:
      throw new DocReviewError("invalid-input", "unknown annotation anchor kind");
  }
}

export function createAnnotation(input: CreateAnnotationInput): Annotation {
  const tool = parseTool(input.tool);
  const origin = parseOrigin(input.origin);
  const via = parseVia(input.via, origin);
  const anchor = validateAnchor(input.anchor);
  const author = requireNonEmpty(input.author, "author");
  const documentId = requireNonEmpty(input.documentId, "documentId");
  const revisionId = requireNonEmpty(input.revisionId, "revisionId");
  const offsetMs = requireOffsetMs(input.offsetMs);
  const createdAt = requireIsoTimestamp(input.createdAt ?? new Date().toISOString(), "createdAt");
  const body = typeof input.body === "string" ? input.body : "";
  if (TOOLS_REQUIRING_BODY.has(tool) && body.trim().length === 0) {
    throw new DocReviewError("invalid-input", `a ${tool} annotation needs its remark text`);
  }
  const severity = parseSeverity(input.severity);
  const annotation: Annotation = {
    id: annotationId(),
    documentId,
    revisionId,
    tool,
    anchor,
    body,
    origin,
    author,
    createdAt,
    offsetMs,
    via,
    triage: origin === "human" ? "accepted" : "pending",
    resolution: "open",
    replies: [],
    history: [],
  };
  if (input.color !== undefined) {
    annotation.color = requireNonEmpty(input.color, "color");
  }
  if (input.stamp !== undefined) {
    annotation.stamp = requireNonEmpty(input.stamp, "stamp");
  }
  if (input.agentRunId !== undefined) {
    annotation.agentRunId = requireNonEmpty(input.agentRunId, "agentRunId");
  }
  if (severity !== undefined) {
    annotation.severity = severity;
  }
  if (input.proposal !== undefined) {
    annotation.proposal = parseProposal(input.proposal);
  }
  annotation.history.push(historyEntry({ at: createdAt, by: author, origin, action: "created" }));
  return annotation;
}

function parseProposal(proposal: unknown): AnnotationProposal {
  if (typeof proposal !== "object" || proposal === null) {
    throw new DocReviewError("invalid-input", "a change proposal needs a replacement text");
  }
  const record = proposal as Record<string, unknown>;
  const replacement = typeof record.replacement === "string" ? record.replacement : undefined;
  if (replacement === undefined) {
    throw new DocReviewError("invalid-input", "a change proposal needs a replacement text");
  }
  const note = typeof record.note === "string" ? record.note : undefined;
  return note === undefined ? { replacement } : { replacement, note };
}

export function historyEntry(entry: {
  at: string;
  by: string;
  origin: AnnotationOrigin;
  action: AnnotationHistoryEntry["action"];
  note?: string;
  before?: unknown;
  after?: unknown;
  segment?: SpeechSegmentRef;
}): AnnotationHistoryEntry {
  const result: AnnotationHistoryEntry = {
    at: requireIsoTimestamp(entry.at, "history timestamp"),
    by: requireNonEmpty(entry.by, "history author"),
    origin: parseOrigin(entry.origin),
    action: entry.action,
  };
  if (entry.note !== undefined) {
    result.note = entry.note;
  }
  if (entry.before !== undefined) {
    result.before = entry.before;
  }
  if (entry.after !== undefined) {
    result.after = entry.after;
  }
  if (entry.segment !== undefined) {
    result.segment = entry.segment;
  }
  return result;
}

/** Immutable by construction: the caller's annotation object is never touched. */
function withHistory(annotation: Annotation, entry: AnnotationHistoryEntry): Annotation {
  return { ...annotation, history: [...annotation.history, entry] };
}

export type TriageChange = {
  state: TriageState;
  by: string;
  origin: AnnotationOrigin;
  note?: string;
  at?: string;
  /** Optional replacement remark, recorded as an edit next to the triage decision. */
  body?: string;
  proposal?: AnnotationProposal;
};

export function triageAnnotation(annotation: Annotation, change: TriageChange): Annotation {
  const state = parseTriageState(change.state);
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const at = change.at ?? new Date().toISOString();
  if (state === annotation.triage) {
    throw new DocReviewError("invalid-input", `this annotation is already ${state}`);
  }
  const next: Annotation = { ...annotation, triage: state };
  if (change.body !== undefined) {
    next.body = change.body;
  }
  if (change.proposal !== undefined) {
    next.proposal = parseProposal(change.proposal);
  }
  return withHistory(
    next,
    historyEntry({
      at,
      by,
      origin,
      action: "triaged",
      before: {
        triage: annotation.triage,
        body: annotation.body,
        proposal: annotation.proposal ?? null,
      },
      after: { triage: next.triage, body: next.body, proposal: next.proposal ?? null },
      ...(change.note === undefined ? {} : { note: change.note }),
    }),
  );
}

export type EditChange = {
  body: string;
  by: string;
  origin: AnnotationOrigin;
  at?: string;
  note?: string;
  proposal?: AnnotationProposal;
};

/**
 * Editing keeps provenance: the origin and author of the original remark stay on the
 * record and the edit is one more history entry.
 */
export function editAnnotation(annotation: Annotation, change: EditChange): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  if (typeof change.body !== "string") {
    throw new DocReviewError("invalid-input", "an edit needs the new remark text");
  }
  const at = change.at ?? new Date().toISOString();
  const next: Annotation = { ...annotation, body: change.body, triage: "edited" };
  if (change.proposal !== undefined) {
    next.proposal = parseProposal(change.proposal);
  }
  return withHistory(
    next,
    historyEntry({
      at,
      by,
      origin,
      action: "edited",
      before: { body: annotation.body, proposal: annotation.proposal ?? null },
      after: { body: next.body, proposal: next.proposal ?? null },
      ...(change.note === undefined ? {} : { note: change.note }),
    }),
  );
}

/**
 * Appends one spoken segment. Speech only ever adds to the current text, so an edit made in
 * the meantime is kept; the triage stays as it was. A highlight that gains a spoken remark
 * becomes a comment, which is how Word write-back carries remark text.
 */
export function dictateIntoAnnotation(
  annotation: Annotation,
  change: {
    text: string;
    by: string;
    origin: AnnotationOrigin;
    at: string;
    segment: SpeechSegmentRef;
  },
): Annotation {
  const text = requireNonEmpty(change.text, "spoken text").trim();
  const before = annotation.body.trimEnd();
  const body = before.length === 0 ? text : `${before} ${text}`;
  const tool: AnnotationTool = annotation.tool === "highlight" ? "comment" : annotation.tool;
  return withHistory(
    { ...annotation, body, tool },
    historyEntry({
      at: change.at,
      by: change.by,
      origin: change.origin,
      action: "dictated",
      before: { body: annotation.body, tool: annotation.tool },
      after: { body, tool },
      segment: change.segment,
    }),
  );
}

export function attachProposal(
  annotation: Annotation,
  change: { proposal: AnnotationProposal; by: string; origin: AnnotationOrigin; at?: string },
): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const proposal = parseProposal(change.proposal);
  return withHistory(
    { ...annotation, proposal },
    historyEntry({
      at: change.at ?? new Date().toISOString(),
      by,
      origin,
      action: "proposal-updated",
      before: { proposal: annotation.proposal ?? null },
      after: { proposal },
    }),
  );
}

export function setResolution(
  annotation: Annotation,
  change: {
    resolution: ResolutionState;
    by: string;
    origin: AnnotationOrigin;
    at?: string;
    note?: string;
  },
): Annotation {
  const by = requireNonEmpty(change.by, "author");
  const origin = parseOrigin(change.origin);
  const action = change.resolution === "done" ? "resolved" : "reopened";
  return withHistory(
    { ...annotation, resolution: change.resolution },
    historyEntry({
      at: change.at ?? new Date().toISOString(),
      by,
      origin,
      action,
      before: { resolution: annotation.resolution },
      after: { resolution: change.resolution },
      ...(change.note === undefined ? {} : { note: change.note }),
    }),
  );
}

export function replyToAnnotation(
  annotation: Annotation,
  reply: {
    author: string;
    origin: AnnotationOrigin;
    body: string;
    createdAt?: string;
    offsetMs: number;
  },
): Annotation {
  const author = requireNonEmpty(reply.author, "author");
  const origin = parseOrigin(reply.origin);
  const createdAt = reply.createdAt ?? new Date().toISOString();
  const entry: AnnotationReply = {
    id: replyId(),
    author,
    origin,
    body: requireNonEmpty(reply.body, "reply text"),
    createdAt: requireIsoTimestamp(createdAt, "createdAt"),
    offsetMs: requireOffsetMs(reply.offsetMs),
  };
  return withHistory(
    { ...annotation, replies: [...annotation.replies, entry] },
    historyEntry({ at: createdAt, by: author, origin, action: "replied" }),
  );
}

export function countByTriage(annotations: readonly Annotation[]): Record<TriageState, number> {
  const counts: Record<TriageState, number> = { pending: 0, accepted: 0, rejected: 0, edited: 0 };
  for (const annotation of annotations) {
    counts[annotation.triage] += 1;
  }
  return counts;
}
