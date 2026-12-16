import { createHash } from "node:crypto";
import { PDFDocument, StandardFonts, degrees } from "pdf-lib";
import { describe, expect, it, vi } from "vitest";
import type { Annotation, AnnotationAnchor, AnnotationTool } from "../domain/model.js";
import { annotatePdf, readPdf, renderPdfPage } from "./pdf.js";

const opened = vi.hoisted(() => ({ count: 0 }));
vi.mock("clawpdf", async (importOriginal) => {
  const actual = await importOriginal<typeof import("clawpdf")>();
  return {
    ...actual,
    createEngine: async () => {
      const engine = await actual.createEngine();
      const open = engine.open.bind(engine);
      engine.open = (...args) => {
        opened.count += 1;
        return open(...args);
      };
      return engine;
    },
  };
});

async function pdfBytes(pages = 2): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  for (let index = 0; index < pages; index += 1) {
    document.addPage([300, 400]);
  }
  return document.save();
}

function annotation(input: {
  id: string;
  tool: AnnotationTool;
  anchor: AnnotationAnchor;
  body?: string;
}): Annotation {
  return {
    id: input.id,
    documentId: "doc_test",
    revisionId: "rev_original_test",
    tool: input.tool,
    anchor: input.anchor,
    body: input.body ?? "",
    origin: "human",
    author: "tester",
    createdAt: "2026-12-11T10:00:00.000Z",
    offsetMs: 0,
    via: "ui",
    triage: "accepted",
    resolution: "open",
    replies: [],
    history: [],
  };
}

function rectAnchor(page: number): AnnotationAnchor {
  return { kind: "pdf-rect", page, rect: { x: 10, y: 20, width: 60, height: 24 } };
}

const options = { author: "OpenReview", dateIso: "2026-12-11T10:00:00Z" };

describe("annotated PDF copy", () => {
  it("adds the annotation to the addressed page and keeps the document readable", async () => {
    const bytes = await pdfBytes(2);
    const result = await annotatePdf(
      bytes,
      [
        annotation({ id: "p1", tool: "highlight", anchor: rectAnchor(1) }),
        annotation({ id: "p2", tool: "comment", anchor: rectAnchor(2), body: "Bitte pruefen" }),
      ],
      options,
    );
    expect(result.applied).toEqual(["p1", "p2"]);
    const reloaded = await PDFDocument.load(result.bytes);
    expect(reloaded.getPageCount()).toBe(2);
    expect(reloaded.getPage(0).node.Annots()?.size() ?? 0).toBe(1);
    expect(reloaded.getPage(1).node.Annots()?.size() ?? 0).toBe(1);
  });

  it("refuses to place an annotation on a page that does not exist", async () => {
    const bytes = await pdfBytes(1);
    const result = await annotatePdf(
      bytes,
      [annotation({ id: "p3", tool: "highlight", anchor: rectAnchor(9) })],
      options,
    );
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]?.reason).toContain("no page 9");
    expect(Buffer.from(result.bytes).equals(Buffer.from(bytes))).toBe(true);
  });

  it("ignores anchors that carry no page rectangle", async () => {
    const bytes = await pdfBytes(1);
    const result = await annotatePdf(
      bytes,
      [
        annotation({
          id: "p4",
          tool: "highlight",
          anchor: { kind: "text-quote", quote: "x", fileSha256: "sha" },
        }),
      ],
      options,
    );
    expect(result.applied).toEqual([]);
    expect(result.skipped[0]?.reason).toContain("page rectangle");
  });
});

async function textPdf(
  pages: {
    text: string;
    size?: [number, number];
    rotate?: number;
    crop?: [number, number, number, number];
  }[],
) {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  for (const { text, size, rotate, crop } of pages) {
    const [width, height] = size ?? [300, 400];
    const page = document.addPage([width, height]);
    page.drawText(text, { x: 20, y: height - 40, size: 10, font });
    if (rotate) {
      page.setRotation(degrees(rotate));
    }
    if (crop) {
      page.setCropBox(...crop);
    }
  }
  return document.save();
}

const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const pngSize = (png: Uint8Array) => {
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
};

describe("PDF preview", () => {
  it("reads the text and displayed size of every page", async () => {
    const bytes = await textPdf([
      { text: "First page." },
      { text: "Second page.", size: [200, 500], rotate: 90 },
    ]);
    const content = await readPdf(bytes, sha(bytes));
    expect(content.text).toBe("First page.\n\nSecond page.");
    expect(content.pages).toEqual([
      { width: 300, height: 400, rotation: 0, x: 0, y: 0 },
      { width: 500, height: 200, rotation: 90, x: 0, y: 0 },
    ]);
  });

  it("names where a cropped page starts, and only when both readers agree on its box", async () => {
    const bytes = await textPdf([
      { text: "Offset crop", size: [400, 600], crop: [50, 100, 300, 400] },
      // PDFium clips a crop box to the media box, so the sizes disagree here.
      { text: "Oversized crop", crop: [-50, -50, 500, 700] },
    ]);
    expect((await readPdf(bytes, sha(bytes))).pages).toEqual([
      { width: 300, height: 400, rotation: 0, x: 50, y: 100 },
      { width: 300, height: 400, rotation: 0 },
    ]);
  });

  it("renders a page within the width, pixel and edge bounds", async () => {
    const bytes = await textPdf([{ text: "Wide" }, { text: "Tall", size: [100, 4000] }]);
    expect(pngSize(await renderPdfPage(bytes, 1, 640))).toEqual({ width: 640, height: 854 });
    // Any requested width stays near 4 MP; the height rounds up by one row at most.
    const large = pngSize(await renderPdfPage(bytes, 1, 99_999));
    expect(large.width * large.height).toBeLessThanOrEqual(4_000_000 + large.width);
    expect(pngSize(await renderPdfPage(bytes, 2, 2_000))).toEqual({ width: 200, height: 8_000 });
    await expect(renderPdfPage(bytes, 3)).rejects.toThrow("the document has no page 3");
  });

  it("reads each original once while other documents interleave", async () => {
    const first = await textPdf([{ text: "Alpha" }]);
    const second = await textPdf([{ text: "Beta" }]);
    const before = opened.count;
    expect((await readPdf(first, sha(first))).text).toBe("Alpha");
    expect((await readPdf(second, sha(second))).text).toBe("Beta");
    expect((await readPdf(first, sha(first))).text).toBe("Alpha");
    expect(opened.count - before).toBe(2);
  });
});
