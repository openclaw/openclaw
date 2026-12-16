import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DocReviewService } from "../service.js";
import { createReviewHttpHandler } from "./router.js";

const BASE = "/plugins/docreview";

function makeRequest(method: string, url: string, body?: unknown): IncomingMessage {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  return {
    method,
    url,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  } as unknown as IncomingMessage;
}

function makeResponse(): {
  res: ServerResponse;
  body: () => string;
  json: () => unknown;
  status: () => number;
} {
  let statusCode = 0;
  const chunks: string[] = [];
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(text?: string) {
      chunks.push(text ?? "");
      return res;
    },
  } as unknown as ServerResponse;
  return {
    res,
    body: () => chunks.join(""),
    json: () => JSON.parse(chunks.join("")) as unknown,
    status: () => statusCode,
  };
}

describe("OpenReview standalone route", () => {
  let root: string;
  let service: DocReviewService;
  let documentId: string;
  let handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>;

  beforeEach(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "docreview-ui-"));
    root = path.join(base, "root");
    await fs.mkdir(root, { recursive: true });
    const file = path.join(root, "notes.txt");
    await fs.writeFile(file, "Der Vertrag laeuft bis Dezember.\n");
    service = new DocReviewService({
      dataDir: path.join(base, "store"),
      fileRoots: [root],
      now: () => new Date("2026-12-11T10:00:00Z"),
    });
    await service.init();
    const ingested = await service.ingestFromPath({ path: file, kind: "path" });
    documentId = ingested.document.id;
    handler = createReviewHttpHandler({ basePath: BASE, service: () => service });
  });

  afterEach(async () => {
    await fs.rm(path.dirname(root), { recursive: true, force: true });
  });

  const call = async (method: string, url: string, body?: unknown) => {
    const response = makeResponse();
    await handler(makeRequest(method, url, body), response.res);
    return response;
  };

  const createRemark = (body = "Bitte pruefen") =>
    call("POST", BASE + "/api/annotations", {
      documentId,
      tool: "comment",
      body,
      quote: "laeuft",
      range: { start: 12, end: 18 },
      proposal: { replacement: "endet" },
    });

  it("serves the page with the tool wave, state hooks and the recording bar", async () => {
    const response = await call("GET", BASE);
    expect(response.status()).toBe(200);
    const html = response.body();
    expect(html).toContain("OpenReview");
    for (const tool of ["highlight", "underline", "strikethrough", "comment", "note", "text-box"]) {
      expect(html).toContain('data-tool="' + tool + '"');
    }
    expect(html).toContain('id="live-toggle"');
    expect(html).toContain('id="mark-toggle"');
    expect(html).not.toContain('id="speech"');
    expect(html).toContain("__OPENREVIEW_BASE__");
    expect(html).toContain("__OPENREVIEW_INITIAL_DOCUMENT__");
    // Loading / empty / error hooks per surface, and the live status region.
    expect(html).toContain('data-region="documents" data-state="loading"');
    expect(html).toContain('data-region="review" data-state="empty"');
    expect(html).toContain('data-region="remarks"');
    expect(html).toContain('data-region="verdict"');
    expect(html).toContain('data-slot="error"');
    expect(html).toContain('role="status"');
    expect(html).toContain('role="toolbar"');
    // Deep-link hash form and the write endpoints the page script calls.
    expect(html).toContain("#/review/");
    expect(html).toContain('"/api/verdict"');
    expect(html).toContain('"/api/export');
    // The ingest form is the page's own way to open a review.
    expect(html).toContain('id="ingest-form"');
    expect(html).toContain('data-slot="ingest-error"');
    expect(html).toContain('"/api/ingest"');
  });

  it("embeds the deep-link id for the canonical parameter and the review alias", async () => {
    const canonical = await call("GET", BASE + "/?documentId=" + encodeURIComponent(documentId));
    expect(canonical.body()).toContain(JSON.stringify(documentId));
    const alias = await call("GET", BASE + "/?review=" + encodeURIComponent(documentId));
    expect(alias.body()).toContain(JSON.stringify(documentId));
    // A crafted id cannot break out of the inline script.
    const hostile = await call(
      "GET",
      BASE + "/?review=" + encodeURIComponent("x</script><script>alert(1)</script>"),
    );
    expect(hostile.body()).not.toContain("</script><script>alert(1)");
    expect(hostile.body()).toContain("\\u003c/script");
  });

  it.each(["", "#/review/other"])(
    "loads the bookmarked review, giving the hash precedence (%s)",
    async (hash) => {
      const { JSDOM } = await import("jsdom");
      const deepLink = BASE + "/?documentId=" + encodeURIComponent(documentId);
      const html = (await call("GET", deepLink)).body();
      const requested: string[] = [];
      const review = {
        document: { id: documentId, name: "notes.txt", format: "text" },
        revisionId: "rev_original",
        annotations: [],
        revisions: [],
        text: "Der Vertrag laeuft bis Dezember.\n",
      };
      const dom = new JSDOM(html, {
        url: "http://127.0.0.1" + deepLink + hash,
        runScripts: "dangerously",
        beforeParse(window) {
          Object.defineProperty(window, "fetch", {
            value: (input: unknown) => {
              requested.push(String(input));
              const payload = String(input).includes("/api/review") ? review : { documents: [] };
              return Promise.resolve(Response.json(payload));
            },
          });
        },
      });
      try {
        await vi.waitFor(() => {
          expect(requested).toContain(
            BASE + "/api/review?documentId=" + (hash ? "other" : encodeURIComponent(documentId)),
          );
          const region = dom.window.document.querySelector('[data-region="review"]');
          expect(region?.getAttribute("data-state")).toBe("ready");
        });
        expect(dom.window.document.querySelector('[data-slot="document-name"]')?.textContent).toBe(
          "notes.txt",
        );
        // The standalone page has no Gateway transcription: it says where live speech runs.
        const live = dom.window.document.querySelector<HTMLButtonElement>("#live-toggle")!;
        expect(live.disabled).toBe(true);
        expect(dom.window.document.querySelector("#mark-toggle")).toHaveProperty("disabled", true);
        expect(dom.window.document.querySelector('[data-slot="live-state"]')?.textContent).toBe(
          "Live speech runs in the OpenReview tab of the Control UI.",
        );
      } finally {
        dom.window.close();
      }
    },
  );

  it("serves a PDF's text, page sizes and page images to the standalone page", async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    pdf.addPage([300, 400]).drawText("Laufzeit bis Mai.", { x: 30, y: 350, size: 12, font });
    const pdfId = (await service.ingestBytes({ name: "vertrag.pdf", bytes: await pdf.save() }))
      .document.id;
    const review = (await call("GET", BASE + "/api/review?documentId=" + pdfId)).json();
    expect(review).toMatchObject({
      text: "Laufzeit bis Mai.",
      pages: [{ width: 300, height: 400, rotation: 0 }],
    });
    const page = await call("GET", BASE + "/api/page?documentId=" + pdfId + "&page=1&width=400");
    const image = page.json() as { mimeType: string; data: string };
    expect(image.mimeType).toBe("image/png");
    expect(Buffer.from(image.data, "base64").subarray(1, 4).toString()).toBe("PNG");
    const zero = await call("GET", BASE + "/api/page?documentId=" + pdfId + "&page=0");
    expect((zero.json() as { error: string }).error).toBe("page must be a whole number from 1");
    const text = await call("GET", BASE + "/api/page?documentId=" + documentId + "&page=1");
    expect((text.json() as { error: string }).error).toBe("only PDF documents have page images");

    // The inline page script asks for each page over the same route.
    const { JSDOM } = await import("jsdom");
    const html = (await call("GET", BASE + "/?documentId=" + pdfId)).body();
    const requested: string[] = [];
    const dom = new JSDOM(html, {
      url: "http://127.0.0.1" + BASE + "/?documentId=" + pdfId,
      runScripts: "dangerously",
      beforeParse(window) {
        Object.assign(window.URL, { createObjectURL: () => "blob:page", revokeObjectURL() {} });
        Object.assign(window, {
          IntersectionObserver: class {
            constructor(private readonly run: IntersectionObserverCallback) {}
            observe(target: Element) {
              this.run(
                [{ target, isIntersecting: true } as IntersectionObserverEntry],
                this as never,
              );
            }
            unobserve() {}
            disconnect() {}
          },
          fetch: async (input: unknown) => {
            const url = String(input);
            requested.push(url);
            const response = await call("GET", url);
            return Response.json(response.json(), { status: response.status() });
          },
        });
      },
    });
    try {
      await vi.waitFor(() =>
        expect(dom.window.document.querySelector(".pdf-page img")?.getAttribute("src")).toBe(
          "blob:page",
        ),
      );
      expect(requested).toContain(BASE + "/api/page?documentId=" + pdfId + "&page=1&width=800");
    } finally {
      dom.window.close();
    }
  });

  it("lists documents with status counts and reads one review", async () => {
    const list = await call("GET", BASE + "/api/documents");
    const documents = (list.json() as { documents: { id: string; openAnnotations: number }[] })
      .documents;
    expect(documents).toHaveLength(1);
    expect(documents[0]?.openAnnotations).toBe(0);
    const review = await call("GET", BASE + "/api/review?documentId=" + documentId);
    const payload = review.json() as { text: string; annotations: unknown[] };
    expect(payload.text).toContain("Der Vertrag");
    expect(payload.annotations).toHaveLength(0);
  });

  it("creates an annotation from the page", async () => {
    const created = await createRemark();
    expect(created.status()).toBe(200);
    const review = await call("GET", BASE + "/api/review?documentId=" + documentId);
    expect((review.json() as { annotations: unknown[] }).annotations).toHaveLength(1);
    const list = await call("GET", BASE + "/api/documents");
    const documents = (list.json() as { documents: { openAnnotations: number }[] }).documents;
    expect(documents[0]?.openAnnotations).toBe(1);
  });

  it("records a verdict and refuses an unacknowledged accept", async () => {
    await createRemark();
    const refused = await call("POST", BASE + "/api/verdict", { documentId, decision: "accept" });
    expect(refused.status()).toBe(400);
    expect((refused.json() as { error: string }).error).toContain("acknowledge");

    const accepted = await call("POST", BASE + "/api/verdict", {
      documentId,
      decision: "accept",
      acknowledgedOpenAnnotations: true,
      note: "Bewusst offen gelassen",
    });
    expect(accepted.status()).toBe(200);
    const verdict = accepted.json() as { decision: string; unresolvedAnnotationIds: string[] };
    expect(verdict.decision).toBe("accept");
    expect(verdict.unresolvedAnnotationIds).toHaveLength(1);

    const invalid = await call("POST", BASE + "/api/verdict", { documentId, decision: "approve" });
    expect(invalid.status()).toBe(400);
  });

  it("exports the review as markdown and json and rejects unknown formats", async () => {
    await createRemark();
    const markdown = await call(
      "GET",
      BASE + "/api/export?documentId=" + documentId + "&format=markdown",
    );
    expect(markdown.status()).toBe(200);
    const md = markdown.json() as { format: string; content: string; path: string };
    expect(md.format).toBe("markdown");
    expect(md.content).toContain("notes.txt");
    expect(md.path).toContain("review.md");

    const json = await call("GET", BASE + "/api/export?documentId=" + documentId + "&format=json");
    expect(json.status()).toBe(200);
    const exported = json.json() as { format: string; content: string };
    expect(exported.format).toBe("json");
    expect((JSON.parse(exported.content) as { annotations: unknown[] }).annotations).toHaveLength(
      1,
    );

    const unknown = await call(
      "GET",
      BASE + "/api/export?documentId=" + documentId + "&format=xml",
    );
    expect(unknown.status()).toBe(400);
  });

  it("ingests a file inside the roots from the page", async () => {
    const file = path.join(root, "zweiter-entwurf.md");
    await fs.writeFile(file, "# Zweiter Entwurf\n");
    const created = await call("POST", BASE + "/api/ingest", { path: file });
    expect(created.status()).toBe(200);
    const payload = created.json() as { documentId: string; name: string; revisionId: string };
    expect(payload.name).toBe("zweiter-entwurf.md");
    expect(payload.revisionId).toBeTruthy();
    const list = await call("GET", BASE + "/api/documents");
    const documents = (list.json() as { documents: { id: string }[] }).documents;
    expect(documents.map((entry) => entry.id)).toContain(payload.documentId);
  });

  it("refuses ingest outside the configured roots with a named error", async () => {
    const outside = path.join(path.dirname(root), "ausserhalb.txt");
    await fs.writeFile(outside, "not reviewable\n");
    const refused = await call("POST", BASE + "/api/ingest", { path: outside });
    expect(refused.status()).toBe(400);
    expect((refused.json() as { error: string }).error).toContain(
      "outside the configured ingestion roots",
    );
    const list = await call("GET", BASE + "/api/documents");
    expect((list.json() as { documents: unknown[] }).documents).toHaveLength(1);
    const missing = await call("POST", BASE + "/api/ingest", {
      path: path.join(root, "fehlt.txt"),
    });
    expect(missing.status()).toBe(404);
  });

  it("runs write-back from the page", async () => {
    await createRemark();
    const before = await call("GET", BASE + "/api/review?documentId=" + documentId);
    const annotationId = (before.json() as { annotations: { id: string }[] }).annotations[0]
      ?.id as string;
    await call("POST", BASE + "/api/triage", { annotationId, state: "accepted" });
    const revision = await call("POST", BASE + "/api/writeback", { documentId });
    expect(revision.status()).toBe(200);
    const payload = revision.json() as { appliedAnnotationIds: string[] };
    expect(payload.appliedAnnotationIds).toContain(annotationId);
  });

  it("triage keeps the edit path working without a prompt", async () => {
    await createRemark();
    const before = await call("GET", BASE + "/api/review?documentId=" + documentId);
    const annotationId = (before.json() as { annotations: { id: string }[] }).annotations[0]
      ?.id as string;
    const edited = await call("POST", BASE + "/api/triage", {
      annotationId,
      state: "edited",
      body: "Bitte am Freitag pruefen",
    });
    expect(edited.status()).toBe(200);
    const after = await call("GET", BASE + "/api/review?documentId=" + documentId);
    const annotation = (after.json() as { annotations: { triage: string; body: string }[] })
      .annotations[0];
    expect(annotation?.triage).toBe("edited");
    expect(annotation?.body).toBe("Bitte am Freitag pruefen");
  });
});
