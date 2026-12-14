import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocReviewError } from "./errors.js";
import { DocReviewService } from "./service.js";

describe("slice 2 wiring", () => {
  let base: string;
  let root: string;
  let clock: Date;
  let service: DocReviewService;
  let documentId: string;
  let file: string;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-slice2-"));
    root = path.join(base, "root");
    await fs.mkdir(root, { recursive: true });
    file = path.join(root, "notes.txt");
    await fs.writeFile(file, "Der Vertrag laeuft bis Dezember.\n");
    clock = new Date("2026-12-11T10:00:00Z");
    service = new DocReviewService({
      dataDir: path.join(base, "store"),
      fileRoots: [root],
      now: () => clock,
    });
    await service.init();
    const ingested = await service.ingestFromPath({ path: file, kind: "path" });
    documentId = ingested.document.id;
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("keeps the speech mode and records it on a session", async () => {
    expect(await service.speechMode(documentId)).toBe("off");
    await service.setSpeechMode({ documentId, mode: "session" });
    expect(await service.speechMode(documentId)).toBe("session");
    const session = await service.recordSpeech({
      documentId,
      segments: [{ index: 0, text: "hallo", startMs: 0, endMs: 1000 }],
      retentionDays: 30,
    });
    expect(session.mode).toBe("session");
  });

  it("deletes speech sessions whose retention window has passed", async () => {
    const session = await service.recordSpeech({
      documentId,
      segments: [{ index: 0, text: "hallo", startMs: 0, endMs: 1000 }],
      retentionDays: 1,
    });
    clock = new Date("2026-12-13T10:00:00Z");
    const pruned = await service.enforceSpeechRetention(documentId);
    expect(pruned.removed).toEqual([session.id]);
    expect(pruned.files.some((entry) => entry.endsWith(session.id + ".json"))).toBe(true);
    const snapshot = await service.snapshot(documentId);
    expect(snapshot.speech).toBeUndefined();
  });

  it("keeps a session whose retention window is still open", async () => {
    await service.recordSpeech({
      documentId,
      segments: [{ index: 0, text: "hallo", startMs: 0, endMs: 1000 }],
      retentionDays: 30,
    });
    const pruned = await service.enforceSpeechRetention(documentId);
    expect(pruned.removed).toEqual([]);
  });

  it("does not count a rejected remark as open at verdict time", async () => {
    const created = await service.createAnnotation({
      documentId,
      tool: "highlight",
      quote: "laeuft",
      range: { start: 12, end: 18 },
    });
    await service.triage({ annotationId: created.id, state: "rejected", origin: "human" });
    const verdict = await service.recordVerdict({ documentId, decision: "accept" });
    expect(verdict.unresolvedAnnotationIds).toEqual([]);
  });

  it("still refuses an accept that leaves an open remark unacknowledged", async () => {
    const created = await service.createAnnotation({
      documentId,
      tool: "highlight",
      quote: "laeuft",
      range: { start: 12, end: 18 },
    });
    await service.triage({ annotationId: created.id, state: "accepted", origin: "human" });
    await expect(service.recordVerdict({ documentId, decision: "accept" })).rejects.toThrow(/open/);
  });

  it("turns a chat hand-over into a review link", async () => {
    const ingested = await service.ingestFromChat({ path: file, reference: "chat-attachment" });
    expect(ingested.link).toBe("/openreview?p.documentId=" + ingested.document.id);
  });
});

describe("read-path document id validation", () => {
  let base: string;
  let service: DocReviewService;

  beforeEach(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-id-guard-"));
    service = new DocReviewService({
      dataDir: path.join(base, "store"),
      fileRoots: [base],
      now: () => new Date("2026-12-11T10:00:00Z"),
    });
    await service.init();
  });

  afterEach(async () => {
    await fs.rm(base, { recursive: true, force: true });
  });

  it("refuses a document id that would read a snapshot outside the store root", async () => {
    // <store>/documents/../../escape/snapshot.json resolves to this planted file.
    const escapeDir = path.join(base, "escape");
    await fs.mkdir(escapeDir, { recursive: true });
    const planted = path.join(escapeDir, "snapshot.json");
    await fs.writeFile(
      planted,
      JSON.stringify({
        documentId: "intruder",
        updatedAt: "2026-12-11T10:00:00.000Z",
        annotations: [{ id: "ann_planted" }],
        verdicts: [],
        speech: [],
      }),
    );

    for (const id of ["..", "../escape", "../../escape", "escape/../..", "a/b", "doc_1\\..\\.."]) {
      await expect(service.listAnnotations(id)).rejects.toBeInstanceOf(DocReviewError);
      await expect(service.speechMode(id)).rejects.toBeInstanceOf(DocReviewError);
    }
    await expect(service.listAnnotations("")).rejects.toBeInstanceOf(DocReviewError);
    await expect(service.speechMode("")).rejects.toBeInstanceOf(DocReviewError);

    // A well-formed but unknown id is rejected as not-found, never answered as empty.
    await expect(service.listAnnotations("doc_deadbeef")).rejects.toThrow(/no review document/);
    await expect(service.speechMode("doc_deadbeef")).rejects.toThrow(/no review document/);

    // The planted snapshot is still on disk and was never returned to a caller.
    expect(JSON.parse(await fs.readFile(planted, "utf8")).annotations).toHaveLength(1);
  });
});
