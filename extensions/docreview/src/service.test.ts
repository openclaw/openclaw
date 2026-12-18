import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DocReviewError } from "./errors.js";
import { createDocReviewService, type DocReviewService } from "./service.js";
import { createDocReviewTools } from "./tools.js";

const CLOCK = () => new Date("2026-12-11T10:00:00.000Z");
const encoder = new TextEncoder();

describe("OpenReview service", () => {
  let dataDir: string;
  let service: DocReviewService;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-store-"));
    service = createDocReviewService({ dataDir, defaultAuthor: "operator", now: CLOCK });
    await service.init();
  });

  afterEach(async () => {
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  async function ingest(name = "paper.md", body = "Zeile eins\nDer Vertrag endet im Maerz.\n") {
    return service.ingestBytes({
      name,
      bytes: encoder.encode(body),
      kind: "upload",
      reference: name,
    });
  }

  it("retains the last known agent and card across unattributed updates", async () => {
    const source = { name: "memo.md", reference: "card:memo" };
    const origin = { agentId: "editor", sessionKey: "agent:editor:main", cardId: "card-1" };
    const { document } = await service.ingestBytesIdempotent({
      ...source,
      origin,
      bytes: encoder.encode("Draft"),
    });
    await service.ingestBytesIdempotent({ ...source, bytes: encoder.encode("Revision") });
    expect((await service.readDocument(document.id)).origin).toEqual({
      ...origin,
      fallback: false,
    });
  });

  it("does not roll back a draft when the same attachment is delivered again", async () => {
    const attachment = {
      name: "memo.md",
      reference: "card:memo",
      bytes: encoder.encode("Draft"),
      origin: { agentId: "editor" },
    };
    const { document, revision } = await service.ingestBytesIdempotent(attachment);
    const documentId = document.id;
    const mark = await service.createAnnotation({
      documentId,
      tool: "comment",
      quote: "Draft",
      body: "Finalize",
    });
    const { reviewToken } = await service.readDocument(documentId);
    const input = {
      documentId,
      revisionId: revision.id,
      reviewToken,
      text: "Final",
      appliedAnnotationIds: [mark.id],
      skipped: [],
    };
    await expect(service.revise(input, "other")).rejects.toThrow(/named review agent/);
    const anonymous = createDocReviewTools(() => service).find(
      (t) => t.name === "docreview_revise",
    )!;
    await expect(anonymous.execute("edit", input)).rejects.toThrow(/named review agent/);
    const next = await service.revise(input, "editor");
    expect(next.author).toBe("editor");
    expect((await service.ingestBytesIdempotent(attachment)).revision.id).toBe(next.id);
    expect((await service.readDocument(documentId)).text).toBe("Final");
  });

  it.each(["txt", "md", "tex"])(
    "revises free-form remarks twice without touching the original (%s)",
    async (ext) => {
      const { document, revision } = await ingest("draft." + ext, "Long greeting.\n");
      const documentId = document.id;
      const mark = await service.createAnnotation({
        documentId,
        tool: "comment",
        quote: "Long greeting.",
        body: "Shorter",
      });
      const note = await service.dictate({
        documentId,
        general: true,
        text: "Check date",
        via: "dictation",
        segmentId: "spoken",
      });
      const pending = await service.createAnnotation({
        documentId,
        tool: "highlight",
        quote: "Long greeting.",
        origin: "agent",
      });
      expect([mark.triage, note.triage, pending.triage]).toEqual([
        "accepted",
        "accepted",
        "pending",
      ]);
      const before = await service.readDocument(documentId);
      expect(before.remarks.map((r) => r.id)).toEqual([mark.id, note.id]);
      const input = {
        documentId,
        revisionId: revision.id,
        reviewToken: before.reviewToken,
        text: "Hi.\n",
        appliedAnnotationIds: [mark.id],
        skipped: [{ annotationId: note.id, reason: "No date supplied" }],
      };
      await expect(service.revise({ ...input, skipped: [] }, "main")).rejects.toThrow();
      await expect(
        service.revise({ ...input, appliedAnnotationIds: [mark.id, mark.id] }, "main"),
      ).rejects.toThrow();
      await expect(
        service.revise({ ...input, skipped: [{ annotationId: note.id, reason: " " }] }, "main"),
      ).rejects.toThrow();
      await expect(service.revise({ ...input, text: before.text! }, "main")).rejects.toThrow();
      const tool = createDocReviewTools(() => service, { agentId: "main" }).find(
        (t) => t.name === "docreview_revise",
      )!;
      await tool.execute("edit", input);
      await expect(service.revise(input, "main")).rejects.toThrow(/changed/);
      const after = await service.readDocument(documentId);
      expect(after.currentRevision.diff?.patch).toContain("+Hi.");
      expect(after.currentRevision.skipped).toEqual(input.skipped);
      expect(after.remarks.map((r) => r.id)).toEqual([note.id]);
      expect(after.text).toBe(input.text);
      expect((await service.listAnnotations(documentId))[0]?.resolution).toBe("done");
      const next = await service.createAnnotation({
        documentId,
        tool: "comment",
        quote: "Hi.",
        body: "Use formal salutation",
      });
      expect(next.anchor).toMatchObject({ fileSha256: after.sha256 });
      expect(next.revisionId).toBe(after.currentRevision.id);
      const second = {
        ...input,
        revisionId: next.revisionId,
        appliedAnnotationIds: [next.id],
        text: "Dear reader,\n",
      };
      await expect(
        service.revise({ ...second, reviewToken: after.reviewToken }, "main"),
      ).rejects.toThrow(/changed/);
      await service.revise(
        {
          ...second,
          reviewToken: (await service.readDocument(documentId)).reviewToken,
        },
        "main",
      );
      expect((await service.readDocument(documentId)).text).toBe(second.text);
      expect((await service.snapshot(documentId)).revisions).toHaveLength(3);
      expect(
        (await service.snapshot(documentId)).revisions.find((r) => r.id === next.revisionId)
          ?.skipped,
      ).toEqual(input.skipped);
      expect(await fs.readFile(document.originals[0]!.path, "utf8")).toBe("Long greeting.\n");
    },
  );
  it("closes the loop from ingestion to the edited revision", async () => {
    const { document } = await ingest();
    expect(await service.listDocuments()).toHaveLength(1);

    const before = await service.status(document.id);
    expect(before.preAnnotated).toBe(false);
    expect(before.prepared).toBe(false);

    const agentRemark = await service.createAnnotation({
      documentId: document.id,
      tool: "highlight",
      quote: "Der Vertrag endet im Maerz.",
      body: "Datum fehlt",
      origin: "agent",
      via: "agent",
      author: "agent",
      severity: "major",
      proposal: { replacement: "Der Vertrag endet am 31.12." },
    });
    expect(agentRemark.origin).toBe("agent");
    expect(agentRemark.offsetMs).toBe(0);

    const after = await service.status(document.id);
    expect(after.preAnnotated).toBe(true);
    expect(after.prepared).toBe(true);

    const humanRemark = await service.createAnnotation({
      documentId: document.id,
      tool: "note",
      quote: "Zeile eins",
      body: "Ueberschrift ergaenzen",
    });
    expect(humanRemark.origin).toBe("human");
    expect(humanRemark.via).toBe("ui");

    const accepted = await service.triage({
      annotationId: agentRemark.id,
      state: "accepted",
      by: "operator",
    });
    expect(accepted.triage).toBe("accepted");
    const rejected = await service.triage({
      annotationId: humanRemark.id,
      state: "rejected",
      by: "operator",
    });
    expect(rejected.triage).toBe("rejected");

    const revision = await service.prepareRevision({ documentId: document.id, author: "operator" });
    expect(revision.kind).toBe("revision");
    expect(revision.appliedAnnotationIds).toEqual([agentRemark.id]);
    expect(revision.diff?.patch).toContain("+Der Vertrag endet am 31.12.");
    expect(revision.sha256).not.toBe(revision.baseSha256);

    const rewritten = await service.readDocument(document.id);
    expect(rewritten.text).toContain("Der Vertrag endet am 31.12.");
    expect(rewritten.sha256).toBe(revision.sha256);

    const revisionFile = path.join(
      dataDir,
      "documents",
      document.id,
      "revisions",
      revision.id,
      "payload",
      "paper.md",
    );
    await expect(fs.readFile(revisionFile, "utf8")).resolves.toContain(
      "Der Vertrag endet am 31.12.",
    );

    const verdict = await service.recordVerdict({
      documentId: document.id,
      decision: "rework",
      decidedBy: "operator",
      note: "Bitte Datum bestaetigen",
    });
    expect(verdict.decision).toBe("rework");
    expect(verdict.documentHashes[document.name]).toBe(document.originSha256);

    const feedback = await service.feedback({ documentId: document.id });
    expect(feedback.text).toContain("Ergebnis: rework");
    expect(feedback.text).toContain("Uebernommen: 1");
    expect(feedback.text).toContain("Verworfen: 1");

    const plan = await service.deliveryPlan({
      documentId: document.id,
      recipients: [{ channel: "webchat", address: "operator" }],
      supportedChannels: ["webchat"],
    });
    expect(plan.requiresConfirmation).toBe(true);
    expect(plan.items[0]?.attachments[0]?.name).toBe("paper.md");

    const exported = await service.exportReview({ documentId: document.id });
    expect(exported.content).toContain("Der Vertrag endet am 31.12.");
    expect(exported.content).toContain("Ueberschrift ergaenzen");
    await expect(fs.readFile(exported.path as string, "utf8")).resolves.toContain("OpenReview");
  });

  it("keeps every revision readable after an edit is revised again", async () => {
    const { document } = await ingest();
    const remark = await service.createAnnotation({
      documentId: document.id,
      tool: "highlight",
      quote: "Zeile eins",
      body: "umbenennen",
      origin: "agent",
      via: "agent",
      author: "agent",
      proposal: { replacement: "Einleitung" },
    });
    await service.triage({ annotationId: remark.id, state: "accepted", by: "operator" });
    const first = await service.prepareRevision({ documentId: document.id, author: "operator" });
    const second = await service.prepareRevision({ documentId: document.id, author: "operator" });
    expect(second.id).not.toBe(first.id);
    const revisions = await fs.readdir(path.join(dataDir, "documents", document.id, "revisions"));
    expect(revisions).toHaveLength(3);
    const snapshot = await service.snapshot(document.id);
    expect(snapshot.revisions).toHaveLength(3);
  });

  it("refuses a PDF it cannot parse instead of writing a lossy file", async () => {
    const { document } = await ingest("bericht.pdf", "%PDF-1.7\n%%EOF\n");
    expect(document.format).toBe("pdf");
    // PDF write-back runs through pdf-lib now: a file that only carries the signature is
    // refused with a named reason rather than written as a damaged annotated copy.
    await expect(service.prepareRevision({ documentId: document.id })).rejects.toThrow(
      /annotated PDF copy/,
    );
  });

  it("refuses an annotation without an anchor and unknown states", async () => {
    const { document } = await ingest();
    await expect(
      service.createAnnotation({ documentId: document.id, tool: "highlight", body: "ohne Anker" }),
    ).rejects.toThrow(/needs an anchor/);
    const remark = await service.createAnnotation({
      documentId: document.id,
      tool: "highlight",
      quote: "Zeile eins",
      body: "x",
    });
    await expect(
      service.triage({ annotationId: remark.id, state: "gemerkt" as never, by: "operator" }),
    ).rejects.toThrow(DocReviewError);
    await expect(service.status("doc_gibt-es-nicht")).rejects.toThrow(/no review document/);
  });

  it("only sends what a verdict and a confirmation allow", async () => {
    const { document } = await ingest();
    await expect(service.feedback({ documentId: document.id })).rejects.toThrow(
      /needs a recorded verdict/,
    );
    await expect(
      service.deliveryPlan({
        documentId: document.id,
        recipients: [{ channel: "webchat", address: "operator" }],
        supportedChannels: ["webchat"],
      }),
    ).rejects.toThrow(/needs a recorded verdict/);
  });
});
