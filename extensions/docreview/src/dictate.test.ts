import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DocReviewService } from "./service.js";

let base: string;
let service: DocReviewService;
let documentId: string;
let otherId: string;

beforeEach(async () => {
  base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-dictate-"));
  const root = path.join(base, "root");
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, "notes.md"), "# Notes\n\nThe term ends. The term ends.\n");
  await fs.writeFile(path.join(root, "other.txt"), "Another document.\n");
  service = new DocReviewService({ dataDir: path.join(base, "store"), fileRoots: [root] });
  await service.init();
  documentId = (await service.ingestFromPath({ path: path.join(root, "notes.md") })).document.id;
  otherId = (await service.ingestFromPath({ path: path.join(root, "other.txt") })).document.id;
});

afterEach(async () => {
  await fs.rm(base, { recursive: true, force: true });
});

const highlight = () =>
  service.createAnnotation({
    documentId,
    tool: "highlight",
    quote: "The term ends.",
    range: { start: 24, end: 38 },
    via: "session-audio",
  });

it("appends spoken segments to a highlight, turns it into a comment and keeps its triage", async () => {
  const mark = await highlight();
  const first = await service.dictate({
    documentId,
    annotationId: mark.id,
    segmentId: "seg-1",
    text: " Shorten this. ",
    via: "session-audio",
  });
  expect(first).toMatchObject({ id: mark.id, tool: "comment", body: "Shorten this." });
  const second = await service.dictate({
    documentId,
    annotationId: mark.id,
    segmentId: "seg-2",
    text: "Maybe merge it.",
    via: "session-audio",
  });
  expect(second.body).toBe("Shorten this. Maybe merge it.");
  expect(second.triage).toBe("pending");
  expect(second.anchor).toMatchObject({ kind: "text-quote", range: { start: 24, end: 38 } });
  expect(second.history.map((entry) => entry.action)).toEqual(["created", "dictated", "dictated"]);
  // A replayed segment (a retried request) is recorded once.
  const replay = await service.dictate({
    documentId,
    annotationId: mark.id,
    segmentId: "seg-2",
    text: "Maybe merge it.",
    via: "session-audio",
  });
  expect(replay.body).toBe("Shorten this. Maybe merge it.");
  expect((await service.listAnnotations(documentId)).map((entry) => entry.body)).toEqual([
    "Shorten this. Maybe merge it.",
  ]);
});

it("records general notes without a passage and reports them as unplaceable on write-back", async () => {
  const note = await service.dictate({
    documentId,
    general: true,
    segmentId: "seg-g1",
    text: "Overall the tone is fine.",
    via: "session-audio",
  });
  expect(note).toMatchObject({
    tool: "note",
    anchor: { kind: "document" },
    via: "session-audio",
    origin: "human",
  });
  const appended = await service.dictate({
    documentId,
    annotationId: note.id,
    segmentId: "seg-g2",
    text: "Check the dates.",
    via: "session-audio",
  });
  expect(appended.body).toBe("Overall the tone is fine. Check the dates.");
  await service.triage({ annotationId: note.id, state: "accepted" });
  const revision = await service.prepareRevision({ documentId });
  expect(revision.skipped).toEqual([
    { annotationId: note.id, reason: "a general note addresses no passage of the text" },
  ]);
  const markdown = await service.exportReview({ documentId, format: "markdown" });
  expect(markdown.content).toContain("Overall the tone is fine. Check the dates.");
  expect((await service.status(documentId)).openAnnotations).toBe(1);
});

it("creates a comment for a passage when no highlight exists and never writes across documents", async () => {
  const comment = await service.dictate({
    documentId,
    quote: "The term ends.",
    range: { start: 9, end: 23 },
    segmentId: "seg-p",
    text: "First sentence.",
    via: "dictation",
  });
  expect(comment).toMatchObject({
    tool: "comment",
    body: "First sentence.",
    via: "dictation",
    anchor: { kind: "text-quote", range: { start: 9, end: 23 } },
  });
  await expect(
    service.dictate({
      documentId: otherId,
      annotationId: comment.id,
      segmentId: "seg-x",
      text: "Wrong document.",
      via: "dictation",
    }),
  ).rejects.toThrow(/not in this review/);
  expect(await service.listAnnotations(otherId)).toEqual([]);
  await expect(
    service.dictate({
      documentId,
      general: true,
      segmentId: "seg-e",
      text: "  ",
      via: "dictation",
    }),
  ).rejects.toThrow(/spoken text/);
});

it("keeps speech that arrived while a remark was being edited and refuses a lost edit", async () => {
  const mark = await highlight();
  await service.dictate({
    documentId,
    annotationId: mark.id,
    segmentId: "seg-1",
    text: "Shorten this.",
    via: "session-audio",
  });
  await service.dictate({
    documentId,
    annotationId: mark.id,
    segmentId: "seg-2",
    text: "And cite the clause.",
    via: "session-audio",
  });
  const edited = await service.triage({
    annotationId: mark.id,
    state: "edited",
    body: "Shorten this sentence.",
    baseBody: "Shorten this.",
  });
  expect(edited.body).toBe("Shorten this sentence. And cite the clause.");
  await expect(
    service.triage({
      annotationId: mark.id,
      state: "edited",
      body: "Something else",
      baseBody: "A body the remark never had",
    }),
  ).rejects.toThrow(/changed while it was being edited/);
  expect((await service.listAnnotations(documentId))[0]?.body).toBe(
    "Shorten this sentence. And cite the clause.",
  );
});
