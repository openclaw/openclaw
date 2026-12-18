import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { Annotation } from "./domain/model.js";
import type { SpeechAlignment, SpeechMarkRef, SpeechMode, SpeechSegment } from "./domain/speech.js";
import type { Verdict } from "./domain/verdict.js";
import { DocReviewError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import type { DocumentFormat } from "./ingress.js";

export type DocumentSourceKind = "path" | "upload" | "card" | "vault" | "chat" | "attachment";

export type IngestOrigin = {
  agentId?: string;
  sessionKey?: string;
  cardId?: string;
};

export type DocumentSource = IngestOrigin & {
  kind: DocumentSourceKind;
  reference: string;
  sha256: string;
  at: string;
};

export type StoredOriginal = { sha256: string; bytes: number; path: string };

export type DocumentRecord = {
  id: string;
  name: string;
  format: DocumentFormat;
  createdAt: string;
  /** Hash of the document as it was ingested; every revision refers back to it. */
  originSha256: string;
  originals: StoredOriginal[];
  sources: DocumentSource[];
  currentRevisionId: string;
};

/** Never infer a routing target from file paths, references, or annotation authors. */
export function reviewOrigin(document: DocumentRecord): {
  agentId: string;
  sessionKey?: string;
  cardId?: string;
  fallback: boolean;
} {
  // An unattributed content update must not erase the last known routing pair.
  // Never borrow a session from a different source when the agent changes.
  const { agentId, sessionKey } = document.sources.findLast((source) => source.agentId) ?? {};
  const cardId = document.sources.findLast((source) => source.cardId)?.cardId;
  return {
    agentId: agentId || "main",
    ...(agentId && sessionKey ? { sessionKey } : {}),
    ...(cardId ? { cardId } : {}),
    fallback: !agentId,
  };
}

export type RevisionRecord = {
  id: string;
  documentId: string;
  kind: "original" | "revision";
  createdAt: string;
  author: string;
  baseSha256: string;
  sha256: string;
  format: DocumentFormat;
  payloadName: string;
  appliedAnnotationIds: string[];
  skipped: { annotationId: string; reason: string }[];
  diff?: { patch: string; added: number; removed: number; hunks: number; coarse?: string };
  note?: string;
};

export type SpeechSessionRecord = {
  id: string;
  documentId: string;
  createdAt: string;
  granularity: string | null;
  segments: SpeechSegment[];
  marks: SpeechMarkRef[];
  alignment: SpeechAlignment;
  /** Local audio is buffered for the revision and removed after this window. */
  retentionDays: number;
  /** Which capture mode produced this session; older sessions carry no mode. */
  mode?: SpeechMode;
  audioPath?: string;
};

export type DocumentSnapshot = {
  documentId: string;
  updatedAt: string;
  sessionStartedAt?: string;
  /** How speech is captured for this review: per-mark dictation or a session recording. */
  speechMode?: SpeechMode;
  annotations: Annotation[];
  verdicts: Verdict[];
  speech: SpeechSessionRecord[];
};

export type StoreEvent = Record<string, unknown> & { type: string; at: string };

function emptySnapshot(documentId: string, at: string): DocumentSnapshot {
  return { documentId, updatedAt: at, annotations: [], verdicts: [], speech: [] };
}

async function writeFileAtomic(file: string, contents: string | Uint8Array): Promise<void> {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true });
  const temporary = `${file}.tmp-${randomUUID()}`;
  await fs.writeFile(temporary, contents);
  await fs.rename(temporary, file);
}

async function readJson<T>(file: string): Promise<T | undefined> {
  const raw = await fs.readFile(file, "utf8").catch(() => undefined);
  if (raw === undefined) {
    return undefined;
  }
  return JSON.parse(raw) as T;
}

/**
 * Document ids are opaque store tokens, never paths. Rejecting separators, relative
 * segments and empty values keeps every path built from an id inside the store root, so a
 * read path that reaches the store without the service's index check fails closed instead
 * of opening <root>/documents/<id>/snapshot.json somewhere else on disk.
 */
function assertSafeDocumentId(documentId: string): void {
  const invalid =
    typeof documentId !== "string" ||
    documentId.length === 0 ||
    documentId !== documentId.trim() ||
    documentId === "." ||
    documentId === ".." ||
    documentId.includes("..") ||
    documentId.includes("/") ||
    documentId.includes("\\") ||
    documentId.includes("\0");
  if (invalid) {
    throw new DocReviewError("invalid-input", "invalid document id " + JSON.stringify(documentId));
  }
}

/**
 * Content-addressed review store. Originals and revisions are immutable files, the
 * per-document review log only appends, and derived snapshots are replaced atomically.
 */
export class DocReviewStore {
  readonly root: string;

  constructor(root: string) {
    this.root = path.resolve(root);
  }

  async init(): Promise<void> {
    await fs.mkdir(this.root, { recursive: true, mode: 0o700 });
  }

  documentDir(documentId: string): string {
    assertSafeDocumentId(documentId);
    const directory = path.join(this.root, "documents", documentId);
    const resolved = path.resolve(directory);
    const prefix = this.root + path.sep;
    if (resolved !== this.root && !resolved.startsWith(prefix)) {
      throw new DocReviewError(
        "path-outside-roots",
        "document id " + documentId + " escapes the store root",
      );
    }
    return directory;
  }

  revisionDir(documentId: string, revisionId: string): string {
    return path.join(this.documentDir(documentId), "revisions", revisionId);
  }

  private indexFile(): string {
    return path.join(this.root, "index.json");
  }

  private async writeIndex(documents: DocumentRecord[]): Promise<void> {
    await writeFileAtomic(
      this.indexFile(),
      `${JSON.stringify({ version: 1, documents }, null, 2)}\n`,
    );
  }

  async listDocuments(): Promise<DocumentRecord[]> {
    const index = await readJson<{ documents?: DocumentRecord[] }>(this.indexFile());
    return index?.documents ?? [];
  }

  async getDocument(documentId: string): Promise<DocumentRecord> {
    assertSafeDocumentId(documentId);
    const documents = await this.listDocuments();
    const document = documents.find((candidate) => candidate.id === documentId);
    if (!document) {
      throw new DocReviewError("not-found", `no review document ${documentId}`);
    }
    return document;
  }

  /**
   * The lookup the idempotent ingest runs: documents are keyed by their source
   * reference, so re-ingesting the same reference returns the existing document
   * instead of creating a second one. The newest match wins when one reference was
   * recorded on more than one document (older non-idempotent ingests).
   */
  async findDocumentByReference(reference: string): Promise<DocumentRecord | undefined> {
    const wanted = reference.trim();
    if (!wanted) {
      return undefined;
    }
    const documents = await this.listDocuments();
    return documents
      .filter((document) => document.sources.some((source) => source.reference === wanted))
      .toSorted((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      .at(0);
  }

  private async saveDocument(document: DocumentRecord): Promise<void> {
    const documents = await this.listDocuments();
    const next = documents.filter((candidate) => candidate.id !== document.id);
    next.push(document);
    next.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    await writeFileAtomic(
      path.join(this.documentDir(document.id), "document.json"),
      `${JSON.stringify(document, null, 2)}\n`,
    );
    await this.writeIndex(next);
  }

  private async writeOriginalBytes(documentId: string, bytes: Uint8Array): Promise<StoredOriginal> {
    const sha256 = sha256Hex(bytes);
    const directory = path.join(this.documentDir(documentId), "originals");
    const target = path.join(directory, sha256);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    const existing = await fs.stat(target).catch(() => undefined);
    if (!existing) {
      await fs.writeFile(target, bytes, { mode: 0o600 });
    }
    return { sha256, bytes: bytes.byteLength, path: target };
  }

  /** Ingests one document. The first revision is the unchanged original. */
  async createDocument(input: {
    name: string;
    format: DocumentFormat;
    bytes: Uint8Array;
    source: DocumentSource;
    at: string;
  }): Promise<{ document: DocumentRecord; revision: RevisionRecord }> {
    const documentId = `doc_${sha256Hex(`${input.name}:${input.source.reference}:${input.at}`).slice(0, 24)}`;
    const original = await this.writeOriginalBytes(documentId, input.bytes);
    const document: DocumentRecord = {
      id: documentId,
      name: input.name,
      format: input.format,
      createdAt: input.at,
      originSha256: original.sha256,
      originals: [original],
      sources: [input.source],
      currentRevisionId: `rev_original_${original.sha256.slice(0, 12)}`,
    };
    const revision: RevisionRecord = {
      id: document.currentRevisionId,
      documentId,
      kind: "original",
      createdAt: input.at,
      author: "ingest",
      baseSha256: original.sha256,
      sha256: original.sha256,
      format: input.format,
      payloadName: input.name,
      appliedAnnotationIds: [],
      skipped: [],
    };
    await this.saveDocument(document);
    await this.saveRevision(documentId, revision, input.bytes);
    await this.appendEvent(documentId, {
      type: "document.ingested",
      at: input.at,
      name: input.name,
      format: input.format,
      sha256: original.sha256,
      source: input.source.kind,
      reference: input.source.reference,
    });
    await this.writeSnapshot(documentId, emptySnapshot(documentId, input.at));
    return { document, revision };
  }

  async readOriginalBytes(document: DocumentRecord, sha256: string): Promise<Uint8Array> {
    const stored = document.originals.find((candidate) => candidate.sha256 === sha256);
    if (!stored) {
      throw new DocReviewError(
        "not-found",
        `the document does not carry the stored original ${sha256}`,
      );
    }
    return new Uint8Array(await fs.readFile(stored.path));
  }

  async appendEvent(documentId: string, event: StoreEvent): Promise<void> {
    const file = path.join(this.documentDir(documentId), "events.jsonl");
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.appendFile(file, `${JSON.stringify(event)}\n`);
  }

  async readEvents(documentId: string): Promise<StoreEvent[]> {
    const raw = await fs
      .readFile(path.join(this.documentDir(documentId), "events.jsonl"), "utf8")
      .catch(() => "");
    return raw
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line) as StoreEvent);
  }

  async readSnapshot(documentId: string, at: string): Promise<DocumentSnapshot> {
    const snapshot = await readJson<DocumentSnapshot>(
      path.join(this.documentDir(documentId), "snapshot.json"),
    );
    return snapshot ?? emptySnapshot(documentId, at);
  }

  async writeSnapshot(documentId: string, snapshot: DocumentSnapshot): Promise<void> {
    await writeFileAtomic(
      path.join(this.documentDir(documentId), "snapshot.json"),
      `${JSON.stringify(snapshot, null, 2)}\n`,
    );
  }

  /** One revision, one directory: a new revision never touches an older one. */
  async saveRevision(
    documentId: string,
    revision: RevisionRecord,
    payload: Uint8Array,
  ): Promise<void> {
    const directory = this.revisionDir(documentId, revision.id);
    await fs.mkdir(path.join(directory, "payload"), { recursive: true, mode: 0o700 });
    const payloadPath = path.join(directory, "payload", path.basename(revision.payloadName));
    await fs.writeFile(payloadPath, payload, { mode: 0o600 });
    await writeFileAtomic(
      path.join(directory, "manifest.json"),
      `${JSON.stringify(revision, null, 2)}\n`,
    );
    if (revision.diff?.patch) {
      await writeFileAtomic(path.join(directory, "diff.patch"), `${revision.diff.patch}\n`);
    }
  }

  async listRevisions(documentId: string): Promise<RevisionRecord[]> {
    const directory = path.join(this.documentDir(documentId), "revisions");
    const entries = await fs.readdir(directory, { withFileTypes: true }).catch(() => []);
    const revisions: RevisionRecord[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) {
        continue;
      }
      const manifest = await readJson<RevisionRecord>(
        path.join(directory, entry.name, "manifest.json"),
      );
      if (manifest) {
        revisions.push(manifest);
      }
    }
    revisions.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return revisions;
  }

  async readRevisionPayload(documentId: string, revision: RevisionRecord): Promise<Uint8Array> {
    const file = path.join(
      this.revisionDir(documentId, revision.id),
      "payload",
      path.basename(revision.payloadName),
    );
    return new Uint8Array(await fs.readFile(file));
  }

  async saveAnnotation(documentId: string, annotation: Annotation): Promise<void> {
    const at = new Date().toISOString();
    const snapshot = await this.readSnapshot(documentId, at);
    const index = snapshot.annotations.findIndex((candidate) => candidate.id === annotation.id);
    if (index < 0) {
      snapshot.annotations.push(annotation);
    } else {
      snapshot.annotations[index] = annotation;
    }
    snapshot.updatedAt = at;
    await this.writeSnapshot(documentId, snapshot);
    await this.appendEvent(documentId, {
      type: index < 0 ? "annotation.created" : "annotation.updated",
      at,
      annotationId: annotation.id,
      triage: annotation.triage,
      resolution: annotation.resolution,
      history: annotation.history.length,
    });
  }

  async saveVerdict(documentId: string, verdict: Verdict): Promise<void> {
    const at = new Date().toISOString();
    const snapshot = await this.readSnapshot(documentId, at);
    snapshot.verdicts.push(verdict);
    snapshot.updatedAt = at;
    await this.writeSnapshot(documentId, snapshot);
    await this.appendEvent(documentId, {
      type: "verdict.recorded",
      at,
      decision: verdict.decision,
      decidedBy: verdict.decidedBy,
      unresolved: verdict.unresolvedAnnotationIds.length,
    });
  }

  async saveSpeechSession(documentId: string, session: SpeechSessionRecord): Promise<void> {
    const at = new Date().toISOString();
    const snapshot = await this.readSnapshot(documentId, at);
    snapshot.speech.push(session);
    snapshot.updatedAt = at;
    const directory = path.join(this.documentDir(documentId), "speech");
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFileAtomic(
      path.join(directory, `${session.id}.json`),
      `${JSON.stringify(session, null, 2)}\n`,
    );
    await this.writeSnapshot(documentId, snapshot);
    await this.appendEvent(documentId, {
      type: "speech.recorded",
      at,
      sessionId: session.id,
      granularity: session.granularity ?? "none",
      links: session.alignment.links.length,
      unmapped: session.alignment.unmapped.length,
      retentionDays: session.retentionDays,
    });
  }

  /**
   * Deletes speech sessions whose retention window has passed: the session file, and the
   * buffered audio when it lives inside the store. Nothing outside the store root is removed.
   */
  async pruneSpeechSessions(
    documentId: string,
    now: Date,
  ): Promise<{ removed: string[]; files: string[] }> {
    const snapshot = await this.readSnapshot(documentId, now.toISOString());
    const kept: SpeechSessionRecord[] = [];
    const expired: SpeechSessionRecord[] = [];
    for (const session of snapshot.speech) {
      const created = Date.parse(session.createdAt);
      const expiry = created + session.retentionDays * 24 * 60 * 60 * 1000;
      if (Number.isFinite(created) && expiry <= now.getTime()) {
        expired.push(session);
      } else {
        kept.push(session);
      }
    }
    if (expired.length === 0) {
      return { removed: [], files: [] };
    }
    const files: string[] = [];
    const speechDir = path.join(this.documentDir(documentId), "speech");
    for (const session of expired) {
      const sessionFile = path.join(speechDir, `${session.id}.json`);
      await fs.rm(sessionFile, { force: true });
      files.push(sessionFile);
      if (session.audioPath) {
        const audio = path.resolve(session.audioPath);
        if (audio === this.root || audio.startsWith(`${this.root}${path.sep}`)) {
          await fs.rm(audio, { force: true });
          files.push(audio);
        }
      }
    }
    snapshot.speech = kept;
    snapshot.updatedAt = now.toISOString();
    await this.writeSnapshot(documentId, snapshot);
    await this.appendEvent(documentId, {
      type: "speech.retention",
      at: snapshot.updatedAt,
      removed: expired.map((session) => session.id),
    });
    return { removed: expired.map((session) => session.id), files };
  }

  async setSessionStartedAt(documentId: string, startedAt: string): Promise<void> {
    const snapshot = await this.readSnapshot(documentId, startedAt);
    if (snapshot.sessionStartedAt) {
      return;
    }
    snapshot.sessionStartedAt = startedAt;
    snapshot.updatedAt = startedAt;
    await this.writeSnapshot(documentId, snapshot);
    await this.appendEvent(documentId, { type: "review.session-started", at: startedAt });
  }

  async setSpeechMode(documentId: string, mode: SpeechMode): Promise<void> {
    const snapshot = await this.readSnapshot(documentId, new Date().toISOString());
    snapshot.speechMode = mode;
    snapshot.updatedAt = new Date().toISOString();
    await this.writeSnapshot(documentId, snapshot);
    await this.appendEvent(documentId, {
      type: "review.speech-mode",
      at: snapshot.updatedAt,
      mode,
    });
  }

  /** The automatic pre-review state of one document; absent before its first run. */
  async readPreAnnotation<T>(documentId: string): Promise<T | undefined> {
    return readJson<T>(path.join(this.documentDir(documentId), "preannotation.json"));
  }

  async writePreAnnotation(documentId: string, state: unknown): Promise<void> {
    await writeFileAtomic(
      path.join(this.documentDir(documentId), "preannotation.json"),
      `${JSON.stringify(state, null, 2)}\n`,
    );
  }

  /** Points the document at its newest revision without touching older revisions. */
  async setCurrentRevision(documentId: string, revisionId: string): Promise<void> {
    const document = await this.getDocument(documentId);
    await this.saveDocument({ ...document, currentRevisionId: revisionId });
  }

  /**
   * Records one more source on an existing document. A re-ingest of the same
   * reference keeps the document identity, and the source list keeps the provenance
   * of every content version that arrived under that reference.
   */
  async appendDocumentSource(documentId: string, source: DocumentSource): Promise<DocumentRecord> {
    const document = await this.getDocument(documentId);
    const next: DocumentRecord = { ...document, sources: [...document.sources, source] };
    await this.saveDocument(next);
    return next;
  }
}
