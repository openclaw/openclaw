import { validateOutcomes, type AgentRevision } from "./agent-revision.js";
import { DEFAULT_AUTHOR, DEFAULT_PRE_ANNOTATION, type DocReviewConfig } from "./config.js";
import {
  countByTriage,
  createAnnotation,
  dictateIntoAnnotation,
  editAnnotation,
  replyToAnnotation,
  setResolution,
  triageAnnotation,
} from "./domain/annotations.js";
import { newId } from "./domain/ids.js";
import {
  contributesToRevision,
  isOpen,
  type Annotation,
  type AnnotationAnchor,
  type AnnotationOrigin,
  type AnnotationProposal,
  type AnnotationSeverity,
  type AnnotationTool,
  type AnnotationVia,
  type ResolutionState,
  type TriageState,
} from "./domain/model.js";
import {
  buildFeedbackText,
  planDelivery,
  renderReviewMarkdown,
  type DeliveryPlan,
  type DeliveryRecipient,
  type ReviewSnapshot,
} from "./domain/review.js";
import { offsetMsAt } from "./domain/session.js";
import {
  alignSpeechToMarks,
  type SpeechGranularity,
  type SpeechMarkRef,
  type SpeechMode,
  type SpeechSegment,
} from "./domain/speech.js";
import { createVerdict, type Verdict, type VerdictDecision } from "./domain/verdict.js";
import { DocReviewError, docReviewErrorMessage } from "./errors.js";
import { applyDocxAnnotations, DOCX_DOCUMENT_PART, extractDocxText } from "./formats/docx.js";
import { annotatePdf, readPdf, renderPdfPage, type PdfPageSize } from "./formats/pdf.js";
import { applyTextEdits, unifiedDiff, type TextEdit } from "./formats/text.js";
import { sha256Hex } from "./hash.js";
import { decodeText, resolveWithinRoots, sniffFormat, type DocumentFormat } from "./ingress.js";
import { asNonEmptyString } from "./json.js";
import {
  PreAnnotator,
  type PreAnnotationCompletion,
  type PreAnnotationSource,
  type PreAnnotationState,
} from "./preannotation.js";
import {
  DocReviewStore,
  reviewOrigin,
  type DocumentRecord,
  type RevisionRecord,
  type SpeechSessionRecord,
  type DocumentSourceKind,
  type IngestOrigin,
} from "./store.js";
import { createDocReviewTools } from "./tools.js";

const TEXT_FORMATS = new Set<DocumentFormat>(["text", "markdown", "latex"]);

/** Standalone HTTP mount point (see registerHttpRoute in index.ts). */
export const REVIEW_UI_PATH = "/plugins/docreview";

export type DocReviewServiceOptions = Partial<DocReviewConfig> & {
  dataDir: string;
  controlUiBasePath?: string;
  /** The model call for automatic pre-review; absent means "unavailable", never a silent skip. */
  complete?: PreAnnotationCompletion;
  log?: (message: string) => void;
};

export type CreateAnnotationRequest = {
  documentId: string;
  tool: string;
  /** A general note: no passage, the whole document. */
  general?: boolean;
  body?: string;
  color?: string;
  stamp?: string;
  quote?: string;
  range?: { start: number; end: number };
  page?: number;
  rect?: { x: number; y: number; width: number; height: number };
  quadPoints?: number[];
  part?: string;
  start?: number;
  end?: number;
  severity?: string;
  proposal?: { replacement: string; note?: string };
  author?: string;
  origin?: AnnotationOrigin;
  via?: AnnotationVia;
  agentRunId?: string;
  at?: string;
};

/** One spoken segment for a remark: appended to `annotationId`, or a new remark at the anchor. */
export type DictationRequest = Pick<
  CreateAnnotationRequest,
  "documentId" | "general" | "quote" | "range" | "part" | "start" | "end" | "author"
> & {
  annotationId?: string;
  segmentId: string;
  text: string;
  via: "dictation" | "session-audio";
  capturedAt?: string;
};

export type ReviewStatus = {
  documentId: string;
  format: DocumentFormat;
  revisionId: string;
  prepared: boolean;
  preAnnotated: boolean;
  annotations: number;
  triage: Record<TriageState, number>;
  openAnnotations: number;
  verdicts: number;
  preAnnotation: PreAnnotationState;
};

/**
 * The one path both the agent and the Control UI use. Every operation ends in the same
 * record shape, which is what makes an agent remark editable with the human tools.
 */
export class DocReviewService {
  private readonly store: DocReviewStore;
  private readonly reviewPath: string;
  private readonly roots: string[];
  private readonly defaultAuthor: string;
  private readonly preAnnotationRequired: boolean;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private writeQueue: Promise<unknown> = Promise.resolve();
  private readonly preAnnotator: PreAnnotator;

  constructor(options: DocReviewServiceOptions & { now?: () => Date }) {
    this.store = new DocReviewStore(options.dataDir);
    const base = options.controlUiBasePath?.trim().replace(/^\/+|\/+$/gu, "");
    this.reviewPath = `${base ? "/" + base : ""}/openreview`;
    this.roots = options.fileRoots ?? [];
    this.defaultAuthor = options.defaultAuthor ?? DEFAULT_AUTHOR;
    this.preAnnotationRequired = options.preAnnotationRequired ?? true;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? (() => {});
    // The pre-review records suggestions through the agent tool itself: one annotation path.
    const annotateTool = createDocReviewTools(() => this).find(
      (tool) => tool.name === "docreview_annotate",
    );
    if (!annotateTool) {
      throw new Error("docreview_annotate is not registered");
    }
    const annotate = annotateTool.execute as (id: string, params: unknown) => Promise<unknown>;
    this.preAnnotator = new PreAnnotator({
      config: options.preAnnotation ?? { ...DEFAULT_PRE_ANNOTATION },
      complete: options.complete,
      now: this.now,
      log: this.log,
      port: {
        source: (documentId) => this.preAnnotationSource(documentId),
        annotations: (documentId) => this.listAnnotations(documentId),
        annotate: (params) => annotate("preannotation", params),
        readState: async (documentId) => {
          const document = await this.store.getDocument(documentId);
          return this.store.readPreAnnotation<PreAnnotationState>(document.id);
        },
        writeState: async (state) => {
          const document = await this.store.getDocument(state.documentId);
          await this.store.writePreAnnotation(document.id, state);
        },
      },
    });
  }

  /** Starts the automatic pre-review in the background; an ingest never waits for or fails on it. */
  private afterIngest(documentId: string, trigger: "ingest" | "revision"): void {
    void this.preAnnotator.afterIngest(documentId, trigger).catch((error: unknown) => {
      this.log(`pre-review for ${documentId} did not start: ${docReviewErrorMessage(error)}`);
    });
  }

  /** The text a pre-review reads: the current revision, the same bytes an anchor is checked against. */
  private async preAnnotationSource(documentId: string): Promise<PreAnnotationSource> {
    const document = await this.store.getDocument(documentId);
    const revision = await this.currentRevision(document);
    const base = {
      documentId: document.id,
      name: document.name,
      format: document.format,
      revisionId: revision.id,
      sha256: revision.sha256,
    };
    if (TEXT_FORMATS.has(document.format)) {
      const payload = await this.store.readRevisionPayload(document.id, revision);
      return { ...base, text: decodeText(payload) };
    }
    if (document.format === "docx") {
      const payload = await this.store.readRevisionPayload(document.id, revision);
      return { ...base, text: (await extractDocxText(payload)).text, part: DOCX_DOCUMENT_PART };
    }
    return {
      ...base,
      unsupported:
        "PDF: suggestions need page rectangles, which a text-only pass cannot place safely. Add remarks by hand.",
    };
  }

  /** Resolves when every automatic pre-review started so far has settled. */
  async settlePreAnnotation(): Promise<void> {
    await this.preAnnotator.idle();
  }

  async preAnnotationStatus(documentId: string): Promise<PreAnnotationState> {
    const document = await this.store.getDocument(documentId);
    return this.preAnnotator.status(document.id);
  }

  /** "Generate suggestions": runs now, for new and existing documents alike. */
  async requestPreAnnotation(documentId: string): Promise<PreAnnotationState> {
    const document = await this.store.getDocument(documentId);
    return this.preAnnotator.request(document.id);
  }

  async init(): Promise<void> {
    await this.store.init();
  }

  /** Serializes writes so two annotations cannot lose each other in a snapshot rewrite. */
  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(work, work);
    this.writeQueue = next.catch(() => undefined);
    return next;
  }

  private timestamp(at?: string): string {
    return at ? new Date(Date.parse(at)).toISOString() : this.now().toISOString();
  }

  async listDocuments(): Promise<
    { id: string; name: string; format: DocumentFormat; createdAt: string; revisionId: string }[]
  > {
    const documents = await this.store.listDocuments();
    return documents.map((document) => ({
      id: document.id,
      name: document.name,
      format: document.format,
      createdAt: document.createdAt,
      revisionId: document.currentRevisionId,
    }));
  }

  async ingestFromPath(input: {
    origin?: IngestOrigin;
    path: string;
    kind?: DocumentSourceKind;
    reference?: string;
    declaredMime?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord }> {
    const resolved = await resolveWithinRoots(this.roots, input.path);
    const { readFile } = await import("node:fs/promises");
    const bytes = new Uint8Array(await readFile(resolved));
    return this.ingestBytes({
      origin: input.origin,
      name: resolved.split("/").pop() ?? "document",
      bytes,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      kind: input.kind ?? "path",
      reference: input.reference ?? resolved,
    });
  }

  async ingestBytes(input: {
    origin?: IngestOrigin;
    name: string;
    bytes: Uint8Array;
    declaredMime?: string;
    kind?: DocumentSourceKind;
    reference?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord }> {
    const name = asNonEmptyString(input.name);
    if (!name) {
      throw new DocReviewError("invalid-input", "an ingested document needs a file name");
    }
    const format = sniffFormat({
      name,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      bytes: input.bytes,
    });
    const at = this.timestamp();
    const created = await this.store.createDocument({
      name,
      format,
      bytes: input.bytes,
      at,
      source: {
        ...input.origin,
        kind: input.kind ?? "upload",
        reference: input.reference ?? name,
        sha256: sha256Hex(input.bytes),
        at,
      },
    });
    this.afterIngest(created.document.id, "ingest");
    return created;
  }

  /** The one deep link the review surfaces share; callers must not rebuild it. */
  reviewLink(documentId: string): string {
    return `${this.reviewPath}?p.documentId=${encodeURIComponent(documentId)}`;
  }

  /**
   * The idempotent ingest both the bytes and the path route use: the reference names
   * the document, so a repeat of the same content returns the existing document and a
   * repeat of the same reference with new content appends a revision instead of
   * creating a second document. Callers with no stable name for the file (the
   * interactive paths) keep the plain `ingestBytes`, which always creates.
   */
  private async ingestIdempotent(input: {
    origin?: IngestOrigin;
    name: string;
    bytes: Uint8Array;
    format: DocumentFormat;
    kind: DocumentSourceKind;
    reference: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord; link: string }> {
    const sha256 = sha256Hex(input.bytes);
    const at = this.timestamp();
    let trigger: "ingest" | "revision" | undefined;
    const result = await this.serialize(async () => {
      const existing = await this.store.findDocumentByReference(input.reference);
      if (!existing) {
        trigger = "ingest";
        const { document, revision } = await this.store.createDocument({
          name: input.name,
          format: input.format,
          bytes: input.bytes,
          at,
          source: { ...input.origin, kind: input.kind, reference: input.reference, sha256, at },
        });
        return { document, revision, link: this.reviewLink(document.id) };
      }
      const current = await this.currentRevision(existing);
      // A retry of the latest attachment must not roll back a reviewed draft.
      if (current.sha256 === sha256 || existing.sources.at(-1)?.sha256 === sha256) {
        return { document: existing, revision: current, link: this.reviewLink(existing.id) };
      }
      const base = current;
      const revision: RevisionRecord = {
        id: `rev_${sha256.slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: existing.id,
        kind: "revision",
        createdAt: at,
        author: "ingest",
        baseSha256: base.sha256,
        sha256,
        format: input.format,
        payloadName: input.name,
        appliedAnnotationIds: [],
        skipped: [],
      };
      await this.store.saveRevision(existing.id, revision, input.bytes);
      await this.store.setCurrentRevision(existing.id, revision.id);
      const document = await this.store.appendDocumentSource(existing.id, {
        ...input.origin,
        kind: input.kind,
        reference: input.reference,
        sha256,
        at,
      });
      await this.store.appendEvent(existing.id, {
        type: "document.reingested",
        at,
        name: input.name,
        sha256,
        reference: input.reference,
      });
      trigger = "revision";
      return { document, revision, link: this.reviewLink(existing.id) };
    });
    if (trigger) {
      this.afterIngest(result.document.id, trigger);
    }
    return result;
  }

  /**
   * Content-addressed ingest for callers that hand over bytes (chat attachments, card
   * attachments). `reference` (or `idempotencyKey` when no explicit reference is named)
   * is the ingest key: the same key plus the same bytes return the same document and
   * revision, no matter how often the caller retries.
   */
  async ingestBytesIdempotent(input: {
    origin?: IngestOrigin;
    name: string;
    bytes: Uint8Array;
    declaredMime?: string;
    reference?: string;
    idempotencyKey?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord; link: string }> {
    const name = asNonEmptyString(input.name);
    if (!name) {
      throw new DocReviewError("invalid-input", "an ingested document needs a file name");
    }
    // The format check runs before any write, so an unsupported file is refused by
    // name even when it is re-ingested under a known reference.
    const format = sniffFormat({
      name,
      ...(input.declaredMime === undefined ? {} : { declaredMime: input.declaredMime }),
      bytes: input.bytes,
    });
    const reference =
      asNonEmptyString(input.reference) ?? asNonEmptyString(input.idempotencyKey) ?? name;
    return this.ingestIdempotent({
      origin: input.origin,
      name,
      bytes: input.bytes,
      format,
      kind: "attachment",
      reference,
    });
  }

  /** Path route for idempotent consumers (the Workboard backfill); see `ingestIdempotent`. */
  async ingestFromPathIdempotent(input: {
    origin?: IngestOrigin;
    path: string;
    reference?: string;
    idempotencyKey?: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord; link: string }> {
    const resolved = await resolveWithinRoots(this.roots, input.path);
    const { readFile } = await import("node:fs/promises");
    const bytes = new Uint8Array(await readFile(resolved));
    const name = resolved.split("/").pop() ?? "document";
    const format = sniffFormat({ name, bytes });
    const reference =
      asNonEmptyString(input.reference) ?? asNonEmptyString(input.idempotencyKey) ?? resolved;
    return this.ingestIdempotent({
      origin: input.origin,
      name,
      bytes,
      format,
      kind: "path",
      reference,
    });
  }

  async readDocument(documentId: string): Promise<{
    document: DocumentRecord;
    origin: ReturnType<typeof reviewOrigin>;
    currentRevision: RevisionRecord;
    reviewToken: string;
    remarks: Annotation[];
    sha256: string;
    text?: string;
    bytes: number;
    /** PDF only: the pages the rendered view lays out. */
    pages?: PdfPageSize[];
    /** PDF only: why its pages and text can't be shown; the review stays available. */
    previewError?: string;
  }> {
    const document = await this.store.getDocument(documentId);
    const currentRevision = await this.currentRevision(document);
    const bytes = TEXT_FORMATS.has(document.format)
      ? await this.store.readRevisionPayload(document.id, currentRevision)
      : await this.store.readOriginalBytes(document, document.originSha256);
    const sha256 = sha256Hex(bytes);
    if (
      sha256 !==
      (TEXT_FORMATS.has(document.format) ? currentRevision.sha256 : document.originSha256)
    ) {
      throw new DocReviewError(
        "invalid-input",
        "Review payload no longer matches its recorded hash",
      );
    }
    const remarks = (await this.listAnnotations(document.id)).filter(contributesToRevision);
    const origin = reviewOrigin(document);
    const reviewToken = sha256Hex(
      JSON.stringify([document.id, currentRevision.id, sha256, origin, remarks]),
    );
    const read = {
      document,
      origin,
      currentRevision,
      remarks,
      reviewToken,
      sha256,
      bytes: bytes.byteLength,
    };
    if (document.format === "pdf") {
      try {
        return { ...read, ...(await readPdf(bytes, document.originSha256)) };
      } catch (error) {
        return { ...read, previewError: docReviewErrorMessage(error) };
      }
    }
    const text = TEXT_FORMATS.has(document.format)
      ? decodeText(bytes)
      : (await extractDocxText(bytes)).text;
    return { ...read, text };
  }

  async revise(input: AgentRevision, actor: string | undefined): Promise<RevisionRecord> {
    const revision = await this.serializeRevise(input, actor);
    this.afterIngest(revision.documentId, "revision");
    return revision;
  }

  private async serializeRevise(
    input: AgentRevision,
    actor: string | undefined,
  ): Promise<RevisionRecord> {
    return this.serialize(async () => {
      const {
        document,
        currentRevision: base,
        text,
        reviewToken,
        remarks,
        origin,
      } = await this.readDocument(input.documentId);
      if (!TEXT_FORMATS.has(document.format) || text === undefined) {
        throw new DocReviewError(
          "unsupported-format",
          "Use mechanical write-back for PDF and DOCX",
        );
      }
      if (!actor || actor !== origin.agentId) {
        throw new DocReviewError(
          "invalid-input",
          "Only the named review agent can revise this document",
        );
      }
      if (base.id !== input.revisionId || reviewToken !== input.reviewToken) {
        throw new DocReviewError(
          "invalid-input",
          "Review changed; read the current revision and remarks again",
        );
      }
      const { applied, skipped } = validateOutcomes(input, remarks, text);
      const bytes = new TextEncoder().encode(input.text);
      const sha256 = sha256Hex(bytes);
      const at = this.timestamp();
      const revision: RevisionRecord = {
        id: `rev_${sha256.slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: document.id,
        kind: "revision",
        createdAt: at,
        author: actor,
        baseSha256: base.sha256,
        sha256,
        format: document.format,
        payloadName: document.name,
        appliedAnnotationIds: applied,
        skipped,
        diff: unifiedDiff(text, input.text, { fromFile: base.id, toFile: document.name }),
      };
      const snapshot = await this.store.readSnapshot(document.id, at);
      const done = new Set(applied);
      const annotations = snapshot.annotations.map((annotation) =>
        done.has(annotation.id)
          ? setResolution(annotation, {
              resolution: "done",
              origin: "agent",
              by: revision.author,
              at,
              note: revision.id,
            })
          : annotation,
      );
      await this.store.saveRevision(document.id, revision, bytes);
      await this.store.setCurrentRevision(document.id, revision.id);
      try {
        await this.store.writeSnapshot(document.id, { ...snapshot, annotations, updatedAt: at });
      } catch (error) {
        await this.store.setCurrentRevision(document.id, base.id);
        throw error;
      }
      await this.store.appendEvent(document.id, {
        type: "revision.created",
        at,
        revisionId: revision.id,
        baseRevisionId: base.id,
        sha256,
        applied: applied.length,
        skipped: skipped.length,
      });
      return revision;
    });
  }

  /** One page of a stored PDF original as a PNG for the rendered view. */
  async renderPage(input: { documentId: string; page: number; width?: number }): Promise<{
    page: number;
    mimeType: "image/png";
    data: string;
  }> {
    if (!Number.isInteger(input.page) || input.page < 1) {
      throw new DocReviewError("invalid-input", "page must be a whole number from 1");
    }
    const document = await this.store.getDocument(input.documentId);
    if (document.format !== "pdf") {
      throw new DocReviewError("unsupported-format", "only PDF documents have page images");
    }
    const bytes = await this.store.readOriginalBytes(document, document.originSha256);
    const png = await renderPdfPage(
      bytes,
      input.page,
      Number.isFinite(input.width) ? input.width : undefined,
    );
    return { page: input.page, mimeType: "image/png", data: Buffer.from(png).toString("base64") };
  }

  async listAnnotations(documentId: string): Promise<Annotation[]> {
    // Index check first: a read must name a document the store actually holds, exactly
    // like the write paths, so a crafted id cannot reach a snapshot outside the root.
    const document = await this.store.getDocument(documentId);
    const snapshot = await this.store.readSnapshot(document.id, this.timestamp());
    return snapshot.annotations;
  }

  private anchorFrom(request: CreateAnnotationRequest, sha256: string): AnnotationAnchor {
    if (request.general === true) {
      return { kind: "document" };
    }
    if (request.page !== undefined || request.rect !== undefined) {
      if (request.page === undefined || request.rect === undefined) {
        throw new DocReviewError(
          "invalid-input",
          "a page annotation needs both a page and a rectangle",
        );
      }
      return request.quadPoints === undefined
        ? { kind: "pdf-rect", page: request.page, rect: request.rect }
        : {
            kind: "pdf-rect",
            page: request.page,
            rect: request.rect,
            quadPoints: request.quadPoints,
          };
    }
    // A Word selection names its occurrence by offset; the quote alone would be ambiguous.
    if (request.part !== undefined && request.start !== undefined && request.end !== undefined) {
      return {
        kind: "office-range",
        part: request.part,
        start: request.start,
        end: request.end,
        fileSha256: sha256,
        ...(request.quote === undefined ? {} : { quote: request.quote }),
      };
    }
    if (request.quote !== undefined) {
      return request.range === undefined
        ? { kind: "text-quote", quote: request.quote, fileSha256: sha256 }
        : { kind: "text-quote", quote: request.quote, fileSha256: sha256, range: request.range };
    }
    throw new DocReviewError(
      "invalid-input",
      "an annotation needs an anchor: a quote, a page with a rectangle, or an office range",
    );
  }

  async createAnnotation(request: CreateAnnotationRequest): Promise<Annotation> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(request.documentId);
      const annotation = await this.buildAnnotation(document, request);
      await this.store.saveAnnotation(document.id, annotation);
      return annotation;
    });
  }

  /**
   * Speech writes only append, inside the write queue, so a spoken segment can never
   * overwrite an edit and a retried segment is recorded once. The remark must belong to
   * the named document: a late result never lands in another review.
   */
  async dictate(request: DictationRequest): Promise<Annotation> {
    if (request.text.trim().length === 0) {
      throw new DocReviewError("invalid-input", "a spoken segment needs its spoken text");
    }
    const segmentId = asNonEmptyString(request.segmentId);
    if (!segmentId) {
      throw new DocReviewError("invalid-input", "a spoken segment needs its segment id");
    }
    const segment = {
      id: segmentId,
      ...(request.capturedAt === undefined ? {} : { capturedAt: request.capturedAt }),
    };
    return this.serialize(async () => {
      const document = await this.store.getDocument(request.documentId);
      const { annotations } = await this.store.readSnapshot(document.id, this.timestamp());
      const replayed = annotations.find((annotation) =>
        annotation.history.some((entry) => entry.segment?.id === segmentId),
      );
      if (replayed) {
        return replayed;
      }
      if (request.annotationId === undefined) {
        const created = await this.buildAnnotation(document, {
          ...request,
          tool: request.general === true ? "note" : "comment",
          body: request.text.trim(),
          origin: "human",
        });
        const [first, ...rest] = created.history;
        const annotation = { ...created, history: first ? [{ ...first, segment }, ...rest] : [] };
        await this.store.saveAnnotation(document.id, annotation);
        return annotation;
      }
      const target = annotations.find((annotation) => annotation.id === request.annotationId);
      if (!target) {
        throw new DocReviewError(
          "not-found",
          `the remark ${request.annotationId} for this speech is not in this review`,
        );
      }
      const next = dictateIntoAnnotation(target, {
        text: request.text,
        by: request.author ?? this.defaultAuthor,
        origin: "human",
        at: this.timestamp(),
        segment,
      });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  /** Builds a validated annotation; the caller saves it inside the write queue. */
  private async buildAnnotation(
    document: DocumentRecord,
    request: CreateAnnotationRequest,
  ): Promise<Annotation> {
    const revision = await this.currentRevision(document);
    const payload = await this.store.readRevisionPayload(document.id, revision);
    const sha256 = sha256Hex(payload);
    // Write-back places a Word range by these offsets, so they must hold the quoted text.
    if (
      document.format === "docx" &&
      request.part === DOCX_DOCUMENT_PART &&
      request.start !== undefined &&
      request.end !== undefined &&
      request.quote !== undefined &&
      (await extractDocxText(payload)).text.slice(request.start, request.end) !== request.quote
    ) {
      throw new DocReviewError(
        "anchor-missing",
        "the selected passage is not at that place in the current Word text; reload the review and select it again",
      );
    }
    const at = this.timestamp(request.at);
    await this.store.setSessionStartedAt(document.id, at);
    const snapshot = await this.store.readSnapshot(document.id, at);
    const offsetMs = snapshot.sessionStartedAt
      ? offsetMsAt(
          {
            id: "session",
            documentId: document.id,
            revisionId: revision.id,
            startedAt: snapshot.sessionStartedAt,
            startedAtMs: Date.parse(snapshot.sessionStartedAt),
          },
          at,
        )
      : 0;
    return createAnnotation({
      documentId: document.id,
      revisionId: revision.id,
      tool: request.tool as AnnotationTool,
      anchor: this.anchorFrom(request, sha256),
      body: request.body ?? "",
      author: request.author ?? this.defaultAuthor,
      origin: request.origin ?? "human",
      via: request.via ?? (request.origin === "agent" ? "agent" : "ui"),
      offsetMs,
      createdAt: at,
      ...(request.color === undefined ? {} : { color: request.color }),
      ...(request.stamp === undefined ? {} : { stamp: request.stamp }),
      ...(request.severity === undefined
        ? {}
        : { severity: request.severity as AnnotationSeverity }),
      ...(request.agentRunId === undefined ? {} : { agentRunId: request.agentRunId }),
      ...(request.proposal === undefined ? {} : { proposal: request.proposal }),
    });
  }

  async triage(input: {
    annotationId: string;
    state: TriageState;
    by?: string;
    origin?: AnnotationOrigin;
    note?: string;
    body?: string;
    /** The text the edit started from; speech appended since then is kept after the edit. */
    baseBody?: string;
    proposal?: AnnotationProposal;
  }): Promise<Annotation> {
    return this.serialize(async () => {
      const { document, annotation } = await this.findAnnotation(input.annotationId);
      const by = input.by ?? (input.origin === "agent" ? "agent" : this.defaultAuthor);
      let body = input.body;
      if (
        body !== undefined &&
        input.baseBody !== undefined &&
        input.baseBody !== annotation.body
      ) {
        if (!annotation.body.startsWith(input.baseBody)) {
          throw new DocReviewError(
            "invalid-input",
            "this remark changed while it was being edited; reload it and edit again",
          );
        }
        const spoken = annotation.body.slice(input.baseBody.length).trim();
        body = spoken ? `${body.trimEnd()} ${spoken}` : body;
      }
      const next =
        input.state === "edited" && body !== undefined
          ? editAnnotation(annotation, {
              body,
              by,
              origin: input.origin ?? "human",
              at: this.timestamp(),
              ...(input.note === undefined ? {} : { note: input.note }),
              ...(input.proposal === undefined ? {} : { proposal: input.proposal }),
            })
          : triageAnnotation(annotation, {
              state: input.state,
              by,
              origin: input.origin ?? "human",
              at: this.timestamp(),
              ...(input.note === undefined ? {} : { note: input.note }),
              ...(body === undefined ? {} : { body }),
              ...(input.proposal === undefined ? {} : { proposal: input.proposal }),
            });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  async reply(input: {
    annotationId: string;
    body: string;
    author?: string;
    origin?: AnnotationOrigin;
  }): Promise<Annotation> {
    return this.serialize(async () => {
      const { document, annotation } = await this.findAnnotation(input.annotationId);
      const at = this.timestamp();
      const snapshot = await this.store.readSnapshot(document.id, at);
      const offsetMs = snapshot.sessionStartedAt
        ? Math.max(0, Date.parse(at) - Date.parse(snapshot.sessionStartedAt))
        : 0;
      const next = replyToAnnotation(annotation, {
        author: input.author ?? this.defaultAuthor,
        origin: input.origin ?? "human",
        body: input.body,
        createdAt: at,
        offsetMs,
      });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  async resolve(input: {
    annotationId: string;
    resolution: ResolutionState;
    by?: string;
    origin?: AnnotationOrigin;
    note?: string;
  }): Promise<Annotation> {
    return this.serialize(async () => {
      const { document, annotation } = await this.findAnnotation(input.annotationId);
      const next = setResolution(annotation, {
        resolution: input.resolution,
        by: input.by ?? this.defaultAuthor,
        origin: input.origin ?? "human",
        at: this.timestamp(),
        ...(input.note === undefined ? {} : { note: input.note }),
      });
      await this.store.saveAnnotation(document.id, next);
      return next;
    });
  }

  private async currentRevision(document: DocumentRecord): Promise<RevisionRecord> {
    const revisions = await this.store.listRevisions(document.id);
    const current = revisions.find((revision) => revision.id === document.currentRevisionId);
    const fallback = revisions[revisions.length - 1];
    if (!current && !fallback) {
      throw new DocReviewError("not-found", `${document.id} has no revision`);
    }
    return current ?? (fallback as RevisionRecord);
  }

  private async findAnnotation(
    annotationId: string,
  ): Promise<{ document: DocumentRecord; annotation: Annotation }> {
    const documents = await this.store.listDocuments();
    for (const document of documents) {
      const snapshot = await this.store.readSnapshot(document.id, this.timestamp());
      const annotation = snapshot.annotations.find((candidate) => candidate.id === annotationId);
      if (annotation) {
        return { document, annotation };
      }
    }
    throw new DocReviewError("not-found", `no annotation ${annotationId}`);
  }

  async recordVerdict(input: {
    documentId: string;
    decision: VerdictDecision;
    decidedBy?: string;
    acknowledgedOpenAnnotations?: boolean;
    note?: string;
    feedback?: string;
  }): Promise<Verdict> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      const annotations = await this.listAnnotations(document.id);
      const revisions = await this.store.listRevisions(document.id);
      const current = revisions.find((r) => r.id === document.currentRevisionId);
      const hashes: Record<string, string> = { [document.name]: document.originSha256 };
      if (current) {
        hashes[`${document.name}#${current.id}`] = current.sha256;
      }
      const verdict = createVerdict({
        decision: input.decision,
        documentHashes: hashes,
        decidedBy: input.decidedBy ?? this.defaultAuthor,
        decidedAt: this.timestamp(),
        annotations,
        ...(input.acknowledgedOpenAnnotations === undefined
          ? {}
          : { acknowledgedOpenAnnotations: input.acknowledgedOpenAnnotations }),
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
      });
      await this.store.saveVerdict(document.id, verdict);
      return verdict;
    });
  }

  /**
   * Builds the edited revision for the formats this change writes back. PDF and docx are
   * named as not-yet-writable instead of producing a file that silently lost its content.
   */
  async prepareRevision(input: {
    documentId: string;
    author?: string;
    note?: string;
  }): Promise<RevisionRecord> {
    const revision = await this.writeRevision(input);
    this.afterIngest(revision.documentId, "revision");
    return revision;
  }

  private async writeRevision(input: {
    documentId: string;
    author?: string;
    note?: string;
  }): Promise<RevisionRecord> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      if (document.format === "docx" || document.format === "pdf") {
        return this.prepareBinaryRevision(document, input);
      }
      if (!TEXT_FORMATS.has(document.format)) {
        throw new DocReviewError(
          "unsupported-format",
          `write-back for ${document.format} is not in this change yet; the accepted remarks and the export remain available`,
        );
      }
      const revisions = await this.store.listRevisions(document.id);
      const base = revisions.find((r) => r.id === document.currentRevisionId);
      if (!base) {
        throw new DocReviewError("not-found", `${document.id} has no base revision`);
      }
      const payload = await this.store.readRevisionPayload(document.id, base);
      const source = decodeText(payload);
      const annotations = await this.listAnnotations(document.id);
      const edits: TextEdit[] = [];
      const skipped: { annotationId: string; reason: string }[] = [];
      for (const annotation of annotations) {
        if (!contributesToRevision(annotation)) {
          continue;
        }
        const anchor = annotation.anchor;
        if (anchor.kind === "document") {
          skipped.push({
            annotationId: annotation.id,
            reason: "a general note addresses no passage of the text",
          });
          continue;
        }
        const replacement = annotation.proposal?.replacement;
        if (replacement === undefined) {
          skipped.push({ annotationId: annotation.id, reason: "no change proposal was recorded" });
          continue;
        }
        if (anchor.kind === "text-quote") {
          if (anchor.fileSha256 !== base.sha256) {
            skipped.push({
              annotationId: annotation.id,
              reason: "the text anchor belongs to an earlier revision",
            });
            continue;
          }
          edits.push({
            id: annotation.id,
            replacement,
            ...(anchor.range === undefined ? { quote: anchor.quote } : { range: anchor.range }),
          });
          continue;
        }
        skipped.push({
          annotationId: annotation.id,
          reason: `a ${anchor.kind} anchor does not address text in this format`,
        });
      }
      const applied = applyTextEdits(source, edits);
      const diff = unifiedDiff(source, applied.text, {
        fromFile: base.payloadName,
        toFile: document.name,
      });
      const bytes = new TextEncoder().encode(applied.text);
      const at = this.timestamp();
      const revision: RevisionRecord = {
        id: `rev_${sha256Hex(bytes).slice(0, 12)}_${newId("r").slice(2, 10)}`,
        documentId: document.id,
        kind: "revision",
        createdAt: at,
        author: input.author ?? this.defaultAuthor,
        baseSha256: base.sha256,
        sha256: sha256Hex(bytes),
        format: document.format,
        payloadName: document.name,
        appliedAnnotationIds: applied.applied,
        skipped: [
          ...skipped,
          ...applied.skipped.map((entry) => ({ annotationId: entry.id, reason: entry.reason })),
        ],
        diff,
        ...(input.note === undefined ? {} : { note: input.note }),
      };
      await this.store.saveRevision(document.id, revision, bytes);
      await this.store.setCurrentRevision(document.id, revision.id);
      await this.store.appendEvent(document.id, {
        type: "revision.created",
        at,
        revisionId: revision.id,
        sha256: revision.sha256,
        applied: revision.appliedAnnotationIds.length,
        skipped: revision.skipped.length,
      });
      return revision;
    });
  }

  async recordSpeech(input: {
    documentId: string;
    segments: SpeechSegment[];
    marks?: SpeechMarkRef[];
    granularity?: SpeechGranularity;
    mode?: SpeechMode;
    retentionDays?: number;
    audioPath?: string;
  }): Promise<SpeechSessionRecord> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      await this.store.pruneSpeechSessions(document.id, this.now());
      const mode =
        input.mode ??
        (await this.store.readSnapshot(document.id, this.timestamp())).speechMode ??
        "off";
      const annotations = await this.listAnnotations(document.id);
      const marks: SpeechMarkRef[] =
        input.marks ??
        annotations.map((annotation) => ({
          annotationId: annotation.id,
          offsetMs: annotation.offsetMs,
        }));
      const alignment = alignSpeechToMarks({
        segments: input.segments,
        marks,
        ...(input.granularity === undefined ? {} : { granularity: input.granularity }),
      });
      const session: SpeechSessionRecord = {
        id: newId("spk"),
        documentId: document.id,
        createdAt: this.timestamp(),
        granularity: alignment.granularity,
        segments: input.segments,
        marks,
        alignment,
        retentionDays: input.retentionDays ?? 30,
        mode,
        ...(input.audioPath === undefined ? {} : { audioPath: input.audioPath }),
      };
      await this.store.saveSpeechSession(document.id, session);
      return session;
    });
  }

  /** Write-back for the binary formats: Word through OOXML, PDF as an annotated copy. */
  private async prepareBinaryRevision(
    document: DocumentRecord,
    input: { documentId: string; author?: string; note?: string },
  ): Promise<RevisionRecord> {
    const revisions = await this.store.listRevisions(document.id);
    const base = revisions.find((r) => r.id === document.currentRevisionId);
    if (!base) {
      throw new DocReviewError("not-found", `${document.id} has no base revision`);
    }
    const payload = await this.store.readRevisionPayload(document.id, base);
    const annotations = await this.listAnnotations(document.id);
    const contributors = annotations.filter(contributesToRevision);
    const at = this.timestamp();
    const author = input.author ?? this.defaultAuthor;
    let bytes: Uint8Array;
    let applied: string[];
    let skipped: { annotationId: string; reason: string }[];
    let diff: RevisionRecord["diff"];
    if (document.format === "docx") {
      const result = await applyDocxAnnotations(payload, contributors, { author, date: at });
      bytes = result.bytes;
      applied = result.applied;
      skipped = result.skipped;
      if (applied.length > 0) {
        diff = {
          patch: "",
          added: 0,
          removed: 0,
          hunks: 0,
          coarse: `tracked changes: ${applied.length} remark(s), ${result.comments} Word comment(s)`,
        };
      }
    } else {
      const rectangles = contributors.filter((annotation) => annotation.anchor.kind === "pdf-rect");
      const result = await annotatePdf(payload, rectangles, { author, dateIso: at });
      bytes = result.bytes;
      applied = result.applied;
      skipped = [
        ...result.skipped,
        ...contributors
          .filter((annotation) => annotation.anchor.kind !== "pdf-rect")
          .map((annotation) => ({
            annotationId: annotation.id,
            reason: `a ${annotation.anchor.kind} anchor carries no page rectangle to draw`,
          })),
      ];
      if (applied.length > 0) {
        diff = {
          patch: "",
          added: 0,
          removed: 0,
          hunks: 0,
          coarse: `annotated PDF copy: ${applied.length} annotation(s)`,
        };
      }
    }
    const revision: RevisionRecord = {
      id: `rev_${sha256Hex(bytes).slice(0, 12)}_${newId("r").slice(2, 10)}`,
      documentId: document.id,
      kind: "revision",
      createdAt: at,
      author,
      baseSha256: base.sha256,
      sha256: sha256Hex(bytes),
      format: document.format,
      payloadName: document.name,
      appliedAnnotationIds: applied,
      skipped,
      ...(diff === undefined ? {} : { diff }),
      ...(input.note === undefined ? {} : { note: input.note }),
    };
    await this.store.saveRevision(document.id, revision, bytes);
    await this.store.setCurrentRevision(document.id, revision.id);
    await this.store.appendEvent(document.id, {
      type: "revision.created",
      at,
      revisionId: revision.id,
      sha256: revision.sha256,
      applied: revision.appliedAnnotationIds.length,
      skipped: revision.skipped.length,
    });
    await this.store.appendEvent(document.id, {
      type: "revision.write-back",
      at,
      format: document.format,
      skipped: revision.skipped.length,
    });
    return revision;
  }

  /** How speech is captured for this review: per-mark dictation or a whole-session recording. */
  async speechMode(documentId: string): Promise<SpeechMode> {
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(document.id, this.timestamp());
    return stored.speechMode ?? "off";
  }

  async setSpeechMode(input: { documentId: string; mode: SpeechMode }): Promise<{
    documentId: string;
    mode: SpeechMode;
  }> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(input.documentId);
      await this.store.setSpeechMode(document.id, input.mode);
      return { documentId: document.id, mode: input.mode };
    });
  }

  /** Deletes speech sessions past their retention window; see the stored retentionDays. */
  async enforceSpeechRetention(
    documentId: string,
  ): Promise<{ removed: string[]; files: string[] }> {
    return this.serialize(async () => {
      const document = await this.store.getDocument(documentId);
      return this.store.pruneSpeechSessions(document.id, this.now());
    });
  }

  /** A Workboard request can follow an earlier chat ingest. Keep the original author. */
  async linkIngestCard(documentId: string, origin: IngestOrigin): Promise<void> {
    await this.serialize(async () => {
      const document = await this.store.getDocument(documentId);
      const source = document.sources.at(-1);
      if (!source || source.cardId || !origin.cardId) {
        return;
      }
      await this.store.appendDocumentSource(documentId, {
        ...source,
        ...(reviewOrigin(document).fallback ? origin : {}),
        cardId: origin.cardId,
        kind: "card",
        at: this.timestamp(),
      });
    });
  }

  /** Chat ingress: a file handed over in a conversation becomes a review with a link. */
  async ingestFromChat(input: {
    origin?: IngestOrigin;
    path: string;
    reference?: string;
  }): Promise<{
    document: DocumentRecord;
    revision: RevisionRecord;
    link: string;
  }> {
    const { document, revision } = await this.ingestFromPath({
      path: input.path,
      kind: "chat",
      origin: input.origin,
      ...(input.reference === undefined ? {} : { reference: input.reference }),
    });
    return {
      document,
      revision,
      link: this.reviewLink(document.id),
    };
  }

  async snapshot(documentId: string): Promise<ReviewSnapshot> {
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(documentId, this.timestamp());
    const revisions = await this.store.listRevisions(documentId);
    const latestSpeech = stored.speech[stored.speech.length - 1];
    const latestVerdict = stored.verdicts[stored.verdicts.length - 1];
    return {
      document: {
        id: document.id,
        name: document.name,
        format: document.format,
        sha256: TEXT_FORMATS.has(document.format)
          ? (revisions.find((r) => r.id === document.currentRevisionId)?.sha256 ??
            document.originSha256)
          : document.originSha256,
      },
      revisionId: document.currentRevisionId,
      annotations: stored.annotations,
      ...(latestVerdict === undefined ? {} : { verdict: latestVerdict }),
      ...(latestSpeech === undefined
        ? {}
        : {
            speech: {
              sessionId: latestSpeech.id,
              granularity: latestSpeech.granularity,
              links: latestSpeech.alignment.links,
              notes: latestSpeech.alignment.notes,
            },
          }),
      revisions: revisions.map((revision) => ({
        id: revision.id,
        sha256: revision.sha256,
        createdAt: revision.createdAt,
        appliedAnnotationIds: revision.appliedAnnotationIds,
        skipped: revision.skipped,
      })),
    };
  }

  async exportReview(input: { documentId: string; format?: "markdown" | "json" }): Promise<{
    format: "markdown" | "json";
    content: string;
    path?: string;
  }> {
    const snapshot = await this.snapshot(input.documentId);
    const format = input.format ?? "markdown";
    const content =
      format === "json" ? `${JSON.stringify(snapshot, null, 2)}\n` : renderReviewMarkdown(snapshot);
    const directory = this.store.documentDir(input.documentId);
    const { mkdir, writeFile } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const exportsDir = join(directory, "exports");
    await mkdir(exportsDir, { recursive: true, mode: 0o700 });
    const path = join(exportsDir, format === "json" ? "review.json" : "review.md");
    await writeFile(path, content, { mode: 0o600 });
    await this.store.appendEvent(input.documentId, {
      type: "review.exported",
      at: this.timestamp(),
      format,
      path,
    });
    return { format, content, path };
  }

  async feedback(input: {
    documentId: string;
    note?: string;
  }): Promise<{ text: string; decision: Verdict["decision"] }> {
    const document = await this.store.getDocument(input.documentId);
    const stored = await this.store.readSnapshot(input.documentId, this.timestamp());
    const verdict = stored.verdicts[stored.verdicts.length - 1];
    if (!verdict) {
      throw new DocReviewError("invalid-input", "the feedback text needs a recorded verdict first");
    }
    return {
      decision: verdict.decision,
      text: buildFeedbackText({
        documentName: document.name,
        decision: verdict.decision,
        annotations: stored.annotations,
        ...(input.note === undefined ? {} : { note: input.note }),
      }),
    };
  }

  async deliveryPlan(input: {
    documentId: string;
    recipients: DeliveryRecipient[];
    supportedChannels: string[];
    note?: string;
  }): Promise<DeliveryPlan> {
    const { text } = await this.feedback({
      documentId: input.documentId,
      ...(input.note === undefined ? {} : { note: input.note }),
    });
    const revisions = await this.store.listRevisions(input.documentId);
    const latest = revisions[revisions.length - 1];
    const attachments = latest
      ? [{ name: latest.payloadName, path: this.store.revisionDir(input.documentId, latest.id) }]
      : [];
    return planDelivery({
      recipients: input.recipients,
      feedbackText: text,
      attachments,
      supportedChannels: input.supportedChannels,
    });
  }

  async status(documentId: string): Promise<ReviewStatus> {
    // Do not announce a revision while its applied remarks are still being saved.
    await this.writeQueue;
    const document = await this.store.getDocument(documentId);
    const stored = await this.store.readSnapshot(documentId, this.timestamp());
    const preAnnotated = stored.annotations.some((annotation) => annotation.origin === "agent");
    return {
      documentId: document.id,
      format: document.format,
      revisionId: document.currentRevisionId,
      prepared: this.preAnnotationRequired ? preAnnotated : true,
      preAnnotated,
      annotations: stored.annotations.length,
      triage: countByTriage(stored.annotations),
      openAnnotations: stored.annotations.filter(isOpen).length,
      verdicts: stored.verdicts.length,
      preAnnotation: await this.preAnnotator.status(document.id),
    };
  }
}

export function createDocReviewService(
  options: DocReviewServiceOptions & { now?: () => Date },
): DocReviewService {
  return new DocReviewService(options);
}
