import type { PdfDocument, PdfEngine } from "clawpdf";
import { PDFDocument } from "pdf-lib";
import type { Annotation, AnnotationTool } from "../domain/model.js";
import { DocReviewError } from "../errors.js";

/**
 * A page as the rendered view lays it out: PDF points with the page rotation applied.
 * `x`/`y` is where the visible box starts in user space (the space page rectangles use);
 * it is left out when the visible box can't be confirmed.
 */
export type PdfPageSize = {
  width: number;
  height: number;
  rotation: 0 | 90 | 180 | 270;
  x?: number;
  y?: number;
};
export type PdfContent = { text: string; pages: PdfPageSize[] };

// PDFium copies the whole file into its heap, and a page bitmap costs four bytes a pixel.
const MAX_PREVIEW_BYTES = 64 * 1024 * 1024;
const MAX_PAGE_PIXELS = 4_000_000;
const MAX_PAGE_EDGE = 8_000;
const PAGE_WIDTH = { min: 200, max: 2_000, fallback: 1_200 };
const CACHED_DOCUMENTS = 8;

let engine: Promise<PdfEngine> | undefined;
let pdfiumQueue: Promise<unknown> = Promise.resolve();
// Originals are immutable, so their content hash names the whole answer.
const contentByHash = new Map<string, PdfContent>();

function pdfEngine(): Promise<PdfEngine> {
  engine ??= import("clawpdf")
    .then(({ createEngine }) => createEngine())
    .catch((error: unknown) => {
      engine = undefined;
      throw error;
    });
  return engine;
}

async function previewRefusal(error: unknown): Promise<DocReviewError> {
  if (error instanceof DocReviewError) {
    return error;
  }
  const { PdfError } = await import("clawpdf");
  const code = error instanceof PdfError ? error.code : undefined;
  return new DocReviewError(
    "unsupported-format",
    code === "password"
      ? "the PDF is password protected"
      : code === "security"
        ? "the PDF uses an encryption PDFium can't open"
        : code === "format"
          ? "the file is not a readable PDF"
          : "the PDF could not be read",
  );
}

/** One PDFium heap serves every request, so PDF work runs one call at a time. */
function withPdf<T>(bytes: Uint8Array, work: (pdf: PdfDocument) => T | Promise<T>): Promise<T> {
  const run = async () => {
    if (bytes.byteLength > MAX_PREVIEW_BYTES) {
      throw new DocReviewError("unsupported-format", "the PDF is larger than 64 MB");
    }
    const pdfium = await pdfEngine();
    try {
      const pdf = await pdfium.open(bytes);
      try {
        return await work(pdf);
      } finally {
        pdf.destroy();
      }
    } catch (error) {
      throw await previewRefusal(error);
    }
  };
  const next = pdfiumQueue.then(run, run);
  pdfiumQueue = next.catch(() => undefined);
  return next;
}

/** The text and page sizes of a PDF; scanned pages add a page without text. */
export async function readPdf(bytes: Uint8Array, sha256: string): Promise<PdfContent> {
  const cached = contentByHash.get(sha256);
  if (cached) {
    return cached;
  }
  const content = await withPdf(bytes, (pdf) => {
    const pages: PdfPageSize[] = [];
    const texts: string[] = [];
    for (const page of pdf.pages()) {
      pages.push({ width: page.width, height: page.height, rotation: page.rotation });
      texts.push(page.text().replace(/\r\n?/gu, "\n"));
    }
    return { text: texts.some((text) => text.trim()) ? texts.join("\n\n") : "", pages };
  });
  // PDFium reports the visible box's size, not where it starts. The crop box from
  // pdf-lib supplies the origin when both readers agree on the size.
  const boxes = await PDFDocument.load(bytes, { ignoreEncryption: true, updateMetadata: false })
    .then((pdf) => pdf.getPages().map((page) => page.getCropBox()))
    .catch(() => []);
  content.pages = content.pages.map((size, index) => {
    const box = boxes.length === content.pages.length ? boxes[index] : undefined;
    const [width, height] =
      size.rotation % 180 ? [size.height, size.width] : [size.width, size.height];
    return box && Math.abs(box.width - width) < 1 && Math.abs(box.height - height) < 1
      ? { ...size, x: box.x, y: box.y }
      : size;
  });
  contentByHash.set(sha256, content);
  const [oldest] = contentByHash.keys();
  if (oldest && contentByHash.size > CACHED_DOCUMENTS) {
    contentByHash.delete(oldest);
  }
  return content;
}

/** One page as PNG, at the requested width within the pixel and edge bounds. */
export function renderPdfPage(
  bytes: Uint8Array,
  pageNumber: number,
  width = PAGE_WIDTH.fallback,
): Promise<Uint8Array> {
  return withPdf(bytes, (pdf) => {
    if (pageNumber > pdf.pageCount) {
      throw new DocReviewError("not-found", "the document has no page " + pageNumber);
    }
    const page = pdf.page(pageNumber);
    const aspect = page.height / page.width;
    const requested = Math.min(PAGE_WIDTH.max, Math.max(PAGE_WIDTH.min, Math.round(width)));
    const bounded = Math.min(
      requested,
      MAX_PAGE_EDGE,
      MAX_PAGE_EDGE / aspect,
      Math.sqrt(MAX_PAGE_PIXELS / aspect),
    );
    return page.png({ width: Math.max(1, Math.floor(bounded)) });
  });
}

/**
 * PDF write-back as an annotated copy. The original bytes are never edited in place:
 * pdf-lib loads the document and writes a new file that carries the annotations.
 * A remark the writer cannot place (a page that does not exist, an anchor without a
 * page rectangle) is reported as skipped, never dropped. A PDF the reader cannot parse
 * is refused with a named reason instead of being written as a damaged copy.
 */
const COMMENT_TOOLS = new Set<AnnotationTool>(["note", "comment", "text-box", "stamp"]);

const COLOR_BY_TOOL: Record<string, [number, number, number]> = {
  highlight: [1, 0.92, 0.23],
  underline: [0.16, 0.47, 1],
  strikethrough: [0.86, 0.19, 0.19],
};

export type PdfApplyResult = {
  bytes: Uint8Array;
  applied: string[];
  skipped: { annotationId: string; reason: string }[];
};

export type PdfApplyOptions = { author: string; dateIso: string };

function toPdfDate(iso: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/u.exec(iso);
  return match
    ? "D:" + match[1] + match[2] + match[3] + match[4] + match[5] + match[6] + "Z"
    : "D:" + iso;
}

function rgbFor(tool: AnnotationTool): [number, number, number] {
  return COLOR_BY_TOOL[tool] ?? [1, 0.85, 0.2];
}

function namedRefusal(error: unknown): string | undefined {
  const message = error instanceof Error ? error.message : String(error);
  if (/encrypt/iu.test(message)) {
    return "the PDF is encrypted; an annotated copy is refused rather than written as a damaged file";
  }
  if (/password/iu.test(message)) {
    return "the PDF is password protected; an annotated copy is refused";
  }
  return undefined;
}

function refusal(error: unknown, fallback: string): DocReviewError {
  if (error instanceof DocReviewError) {
    return error;
  }
  return new DocReviewError("unsupported-format", namedRefusal(error) ?? fallback);
}

export async function annotatePdf(
  bytes: Uint8Array,
  annotations: readonly Annotation[],
  opts: PdfApplyOptions,
): Promise<PdfApplyResult> {
  try {
    const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
    // pdf-lib parses the page tree lazily; a damaged body only fails here, so touch it
    // before the loop and turn that into a named refusal.
    const pageCount = pdf.getPageCount();
    const context = pdf.context;
    const applied: string[] = [];
    const skipped: { annotationId: string; reason: string }[] = [];
    const pdfDate = toPdfDate(opts.dateIso);
    for (const annotation of annotations) {
      const anchor = annotation.anchor;
      if (anchor.kind !== "pdf-rect") {
        skipped.push({
          annotationId: annotation.id,
          reason: "a " + anchor.kind + " anchor carries no page rectangle to draw",
        });
        continue;
      }
      if (!Number.isInteger(anchor.page) || anchor.page < 1 || anchor.page > pageCount) {
        skipped.push({
          annotationId: annotation.id,
          reason: "the document has no page " + anchor.page,
        });
        continue;
      }
      const page = pdf.getPage(anchor.page - 1);
      const { x, y, width, height } = anchor.rect;
      const color = rgbFor(annotation.tool);
      const contents = (annotation.body || annotation.proposal?.replacement || "").slice(0, 4000);
      const quadPoints =
        annotation.tool === "highlight" && anchor.quadPoints?.length === 8
          ? anchor.quadPoints
          : undefined;
      const subtype = COMMENT_TOOLS.has(annotation.tool)
        ? "Text"
        : quadPoints
          ? "Highlight"
          : "Square";
      const reference = context.register(
        context.obj({
          Type: "Annot",
          Subtype: subtype,
          Rect: [x, y, x + width, y + height],
          C: color,
          T: annotation.author,
          Subj: annotation.tool,
          M: pdfDate,
          F: 4,
          NM: annotation.id,
          ...(contents.length > 0 ? { Contents: contents } : {}),
          ...(subtype === "Text" ? { Name: "Comment" } : {}),
          ...(quadPoints ? { QuadPoints: quadPoints, CA: 1 } : {}),
        }),
      );
      page.node.addAnnot(reference);
      applied.push(annotation.id);
    }
    if (applied.length === 0) {
      return { bytes, applied, skipped };
    }
    const out = await pdf.save({ useObjectStreams: false });
    return { bytes: out, applied, skipped };
  } catch (error) {
    throw refusal(error, "the annotated PDF copy could not be written");
  }
}
