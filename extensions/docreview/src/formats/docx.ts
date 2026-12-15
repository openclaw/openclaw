import JSZip from "jszip";
import type { Annotation, AnnotationTool } from "../domain/model.js";
import { DocReviewError } from "../errors.js";

/**
 * Word write-back through OOXML itself. Tracked changes ("w:ins"/"w:del") and Word
 * comments ("w:comment"); the run-level formatting wave (highlight/underline/strike)
 * lands as run formatting. An accepted remark never overwrites a run silently - every
 * edit either lands as a revision mark or is reported as skipped with a reason.
 */
export const DOCX_DOCUMENT_PART = "word/document.xml";
export const DOCX_COMMENTS_PART = "word/comments.xml";

const COMMENTS_REL_TYPE =
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments";
const COMMENTS_CONTENT_TYPE =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml";
const CONTENT_TYPES_PART = "[Content_Types].xml";
const DOCUMENT_RELS_PART = "word/_rels/document.xml.rels";
const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n';

/** Tools whose accepted remark is a Word comment rather than a text change. */
const COMMENT_TOOLS = new Set<AnnotationTool>(["note", "comment", "text-box", "stamp"]);
const FORMAT_TOOLS = new Set<AnnotationTool>(["highlight", "underline", "strikethrough"]);

export type DocxTextSegment = { start: number; end: number; text: string };
export type DocxTextRun = { simple: boolean; segments: DocxTextSegment[] };
export type DocxParagraph = { index: number; start: number; end: number };

export type DocxText = {
  part: string;
  /** Paragraph text joined with "\n"; a trailing "\n" closes the last paragraph. */
  text: string;
  paragraphs: DocxParagraph[];
  runs: DocxTextRun[];
};

export type DocxApplyResult = {
  bytes: Uint8Array;
  applied: string[];
  skipped: { annotationId: string; reason: string }[];
  changedParts: string[];
  comments: number;
};

type Block = { start: number; end: number };
type Piece = {
  annotationId: string;
  from: number;
  to: number;
  kind: "delete" | "format" | "comment";
  tool: AnnotationTool;
  replacement?: string;
  first: boolean;
  last: boolean;
  commentId?: number;
};

function decodeXml(value: string): string {
  return value
    .replace(/&lt;/gu, "<")
    .replace(/&gt;/gu, ">")
    .replace(/&quot;/gu, '"')
    .replace(/&apos;/gu, "'")
    .replace(/&#(\d+);/gu, (_all, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-fA-F]+);/gu, (_all, code: string) =>
      String.fromCodePoint(Number.parseInt(code, 16)),
    )
    .replace(/&amp;/gu, "&");
}

function encodeXml(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;");
}

function isTagBoundary(char: string | undefined): boolean {
  return (
    char === undefined ||
    char === ">" ||
    char === "/" ||
    char === " " ||
    char === "\t" ||
    char === "\n" ||
    char === "\r"
  );
}

/** Finds `<tag ...>` blocks in [from, to), honoring same-tag nesting and self-closing forms. */
function findBlocks(xml: string, tag: string, from = 0, to = xml.length): Block[] {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const blocks: Block[] = [];
  let i = from;
  while (i < to) {
    const at = xml.indexOf(open, i);
    if (at < 0 || at >= to) {
      break;
    }
    if (!isTagBoundary(xml[at + open.length])) {
      i = at + open.length;
      continue;
    }
    if (xml[at + open.length] === "/") {
      const gt = xml.indexOf(">", at);
      if (gt < 0 || gt >= to) {
        break;
      }
      blocks.push({ start: at, end: gt + 1 });
      i = gt + 1;
      continue;
    }
    let depth = 1;
    let j = at + open.length;
    while (j < to && depth > 0) {
      const nextOpen = xml.indexOf(open, j);
      const nextClose = xml.indexOf(close, j);
      if (nextClose < 0 || nextClose >= to) {
        j = to;
        break;
      }
      if (nextOpen >= 0 && nextOpen < nextClose) {
        const after = xml[nextOpen + open.length];
        if (isTagBoundary(after)) {
          if (after === "/") {
            j = nextOpen + open.length + 1;
            continue;
          }
          depth += 1;
          j = nextOpen + open.length;
          continue;
        }
        j = nextOpen + open.length;
        continue;
      }
      depth -= 1;
      j = nextClose + close.length;
    }
    blocks.push({ start: at, end: Math.min(j, to) });
    i = Math.max(j, at + open.length);
  }
  return blocks;
}

type ParsedRun = {
  xmlStart: number;
  xmlEnd: number;
  simple: boolean;
  rPr: string | null;
  segments: { xmlTextStart: number; xmlTextEnd: number; text: string }[];
  textStart: number;
  textEnd: number;
};

function parseRun(xml: string, block: Block, textStart: number): ParsedRun {
  const openEnd = xml.indexOf(">", block.start) + 1;
  const innerEnd = Math.max(openEnd, block.end - "</w:r>".length);
  const inner = xml.slice(openEnd, innerEnd);
  const rPrBlock = findBlocks(inner, "w:rPr")[0];
  const rPr = rPrBlock ? inner.slice(rPrBlock.start, rPrBlock.end) : null;
  const segments: ParsedRun["segments"] = [];
  for (const tBlock of findBlocks(inner, "w:t")) {
    const gt = inner.indexOf(">", tBlock.start);
    const textEnd = Math.max(gt + 1, tBlock.end - "</w:t>".length);
    segments.push({
      xmlTextStart: openEnd + gt + 1,
      xmlTextEnd: openEnd + textEnd,
      text: decodeXml(inner.slice(gt + 1, textEnd)),
    });
  }
  const selfClosing = xml[block.start + "<w:r".length] === "/";
  // Remove every child in one descending pass: slicing from the end keeps the offsets valid.
  let rest = inner;
  for (const child of [...findBlocks(inner, "w:rPr"), ...findBlocks(inner, "w:t")].toSorted(
    (a, b) => b.start - a.start,
  )) {
    rest = rest.slice(0, child.start) + rest.slice(child.end);
  }
  const textLength = segments.reduce((total, segment) => total + segment.text.length, 0);
  return {
    xmlStart: block.start,
    xmlEnd: block.end,
    simple: !selfClosing && rest.trim().length === 0 && segments.length <= 1,
    rPr,
    segments,
    textStart,
    textEnd: textStart + textLength,
  };
}

type ParsedDocument = { xml: string; text: string; paragraphs: DocxParagraph[]; runs: ParsedRun[] };

function parseDocument(xml: string): ParsedDocument {
  const paragraphs: DocxParagraph[] = [];
  const runs: ParsedRun[] = [];
  let text = "";
  let paragraphIndex = 0;
  for (const pBlock of findBlocks(xml, "w:p")) {
    const paragraphStart = text.length;
    const openEnd = xml.indexOf(">", pBlock.start) + 1;
    const innerEnd = Math.max(openEnd, pBlock.end - "</w:p>".length);
    for (const rBlock of findBlocks(xml, "w:r", openEnd, innerEnd)) {
      const run = parseRun(xml, rBlock, text.length);
      text += run.segments.map((segment) => segment.text).join("");
      if (run.segments.length > 0) {
        runs.push(run);
      }
    }
    paragraphs.push({ index: paragraphIndex, start: paragraphStart, end: text.length });
    paragraphIndex += 1;
    text += "\n";
  }
  return { xml, text, paragraphs, runs };
}

async function loadZip(bytes: Uint8Array): Promise<JSZip> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    throw new DocReviewError("unsupported-format", "the Word document could not be unpacked");
  }
  if (!zip.file(DOCX_DOCUMENT_PART)) {
    throw new DocReviewError("unsupported-format", "this archive has no word/document.xml");
  }
  return zip;
}

export async function readDocxPart(bytes: Uint8Array, part: string): Promise<string> {
  const zip = await loadZip(bytes);
  const file = zip.file(part);
  if (!file) {
    throw new DocReviewError("unsupported-format", `the Word document has no ${part}`);
  }
  return file.async("string");
}

/** Extracts the visible text of a .docx with paragraph and run offsets. */
export async function extractDocxText(bytes: Uint8Array): Promise<DocxText> {
  const xml = await readDocxPart(bytes, DOCX_DOCUMENT_PART);
  return extractFromXml(xml);
}

export function extractFromXml(xml: string): DocxText {
  const parsed = parseDocument(xml);
  return {
    part: DOCX_DOCUMENT_PART,
    text: parsed.text,
    paragraphs: parsed.paragraphs,
    runs: parsed.runs.map((run) => ({
      simple: run.simple,
      segments: run.segments.map((segment) => ({
        start:
          run.textStart +
          run.segments
            .slice(0, run.segments.indexOf(segment))
            .reduce((total, prior) => total + prior.text.length, 0),
        end:
          run.textStart +
          run.segments
            .slice(0, run.segments.indexOf(segment))
            .reduce((total, prior) => total + prior.text.length, 0) +
          segment.text.length,
        text: segment.text,
      })),
    })),
  };
}

export type DocxApplyOptions = { author: string; date: string };

function formatRPr(rPr: string | null, tool: AnnotationTool): string {
  const additions: string[] = [];
  if (tool === "highlight") {
    additions.push('<w:highlight w:val="yellow"/>');
  } else if (tool === "underline") {
    additions.push('<w:u w:val="single"/>');
  } else if (tool === "strikethrough") {
    additions.push('<w:strike w:val="true"/>');
  }
  if (!rPr) {
    return `<w:rPr>${additions.join("")}</w:rPr>`;
  }
  let out = rPr;
  for (const element of additions) {
    const name = element.slice(1, element.indexOf(" "));
    if (new RegExp(`<${name}[ />]`, "u").test(out)) {
      continue;
    }
    out = out.replace("</w:rPr>", `${element}</w:rPr>`);
  }
  return out;
}

function plainRun(rPr: string | null, text: string): string {
  return `<w:r>${rPr ?? ""}<w:t xml:space="preserve">${encodeXml(text)}</w:t></w:r>`;
}

function deletedRun(
  rPr: string | null,
  text: string,
  changeId: number,
  opts: DocxApplyOptions,
): string {
  return `<w:del w:id="${changeId}" w:author="${encodeXml(opts.author)}" w:date="${opts.date}"><w:r>${rPr ?? ""}<w:delText xml:space="preserve">${encodeXml(text)}</w:delText></w:r></w:del>`;
}

function insertedRun(
  rPr: string | null,
  text: string,
  changeId: number,
  opts: DocxApplyOptions,
): string {
  return `<w:ins w:id="${changeId}" w:author="${encodeXml(opts.author)}" w:date="${opts.date}"><w:r>${rPr ?? ""}<w:t xml:space="preserve">${encodeXml(text)}</w:t></w:r></w:ins>`;
}

function commentReferenceRun(commentId: number): string {
  return `<w:commentRangeEnd w:id="${commentId}"/><w:r><w:commentReference w:id="${commentId}"/></w:r>`;
}

/**
 * Applies accepted annotations to `word/document.xml`. Anchors address the extracted
 * text of the part (`office-range`); a remark the writer cannot place safely is
 * reported as skipped instead of being dropped or applied in the wrong spot.
 */
export async function applyDocxAnnotations(
  bytes: Uint8Array,
  annotations: readonly Annotation[],
  opts: DocxApplyOptions,
): Promise<DocxApplyResult> {
  const zip = await loadZip(bytes);
  const xml = await readDocxPart(bytes, DOCX_DOCUMENT_PART);
  const parsed = parseDocument(xml);
  const applied: string[] = [];
  const skipped: { annotationId: string; reason: string }[] = [];
  const planned = new Map<number, Piece[]>();
  const documents: { id: string; body: string; author: string }[] = [];
  let changeId = 1;
  let commentId = nextCommentId(await readCommentsXml(zip));

  for (const annotation of annotations) {
    const anchor = annotation.anchor;
    if (anchor.kind !== "office-range") {
      skipped.push({
        annotationId: annotation.id,
        reason: `a ${anchor.kind} anchor does not address Word text`,
      });
      continue;
    }
    if (anchor.part !== DOCX_DOCUMENT_PART) {
      skipped.push({
        annotationId: annotation.id,
        reason: `write-back for the part ${anchor.part} is not in this change yet`,
      });
      continue;
    }
    if (anchor.end > parsed.text.length || anchor.start < 0 || anchor.end <= anchor.start) {
      skipped.push({
        annotationId: annotation.id,
        reason: "the recorded range is outside the document text",
      });
      continue;
    }
    const replacement = annotation.proposal?.replacement;
    const kind: Piece["kind"] | undefined =
      replacement !== undefined
        ? "delete"
        : COMMENT_TOOLS.has(annotation.tool)
          ? "comment"
          : FORMAT_TOOLS.has(annotation.tool)
            ? "format"
            : undefined;
    if (!kind) {
      skipped.push({
        annotationId: annotation.id,
        reason: `the tool ${annotation.tool} has no Word representation here`,
      });
      continue;
    }
    if (kind === "comment" && annotation.body.trim().length === 0) {
      skipped.push({ annotationId: annotation.id, reason: "a Word comment needs its remark text" });
      continue;
    }
    const covered = parsed.runs
      .map((run, index) => ({ run, index }))
      .filter(
        ({ run }) =>
          run.segments.length > 0 && run.textEnd > anchor.start && run.textStart < anchor.end,
      );
    if (covered.length === 0) {
      skipped.push({
        annotationId: annotation.id,
        reason: "the range does not cover any run text",
      });
      continue;
    }
    if (covered.some(({ run }) => !run.simple)) {
      skipped.push({
        annotationId: annotation.id,
        reason: "a covered run carries content this change cannot split safely",
      });
      continue;
    }
    const comment = kind === "comment" ? commentId : undefined;
    if (comment !== undefined) {
      commentId += 1;
      documents.push({ id: annotation.id, body: annotation.body, author: annotation.author });
    }
    for (const [order, { run, index }] of covered.entries()) {
      const from = Math.max(0, anchor.start - run.textStart);
      const to = Math.min(run.textEnd - run.textStart, anchor.end - run.textStart);
      const piece: Piece = {
        annotationId: annotation.id,
        from,
        to,
        kind,
        tool: annotation.tool,
        first: order === 0,
        last: order === covered.length - 1,
      };
      if (replacement !== undefined) {
        piece.replacement = replacement;
      }
      if (comment !== undefined) {
        piece.commentId = comment;
      }
      const list = planned.get(index) ?? [];
      list.push(piece);
      planned.set(index, list);
    }
    if (kind === "delete") {
      changeId += 1;
    }
    applied.push(annotation.id);
  }

  if (applied.length === 0) {
    return { bytes, applied, skipped, changedParts: [], comments: 0 };
  }

  const rebuilt = rebuildDocumentXml(parsed, planned, opts, changeId);
  zip.file(DOCX_DOCUMENT_PART, rebuilt);
  const changedParts = [DOCX_DOCUMENT_PART];
  if (documents.length > 0) {
    await writeComments(zip, documents, opts);
    changedParts.push(DOCX_COMMENTS_PART, CONTENT_TYPES_PART, DOCUMENT_RELS_PART);
  }
  const out = await zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
  return { bytes: out, applied, skipped, changedParts, comments: documents.length };
}

function rebuildDocumentXml(
  parsed: ParsedDocument,
  planned: Map<number, Piece[]>,
  opts: DocxApplyOptions,
  changeCount: number,
): string {
  const edits: { start: number; end: number; text: string }[] = [];
  let nextChangeId = changeCount;
  for (const [index, pieces] of planned) {
    const run = parsed.runs[index];
    if (!run) {
      continue;
    }
    const segmentText = run.segments[0]?.text ?? "";
    const sorted = [...pieces].toSorted((a, b) => a.from - b.from || a.to - b.to);
    let cursor = 0;
    const parts: string[] = [];
    if (run.rPr) {
      // rPr is re-emitted per run below; nothing to prepend.
    }
    for (const piece of sorted) {
      const before = segmentText.slice(cursor, piece.from);
      if (before.length > 0) {
        parts.push(plainRun(run.rPr, before));
      }
      const coveredText = segmentText.slice(piece.from, piece.to);
      // The comment range opens right before its own text, also in the middle of a run.
      if (piece.commentId !== undefined && piece.first) {
        parts.push(`<w:commentRangeStart w:id="${piece.commentId}"/>`);
      }
      if (piece.kind === "delete") {
        parts.push(deletedRun(run.rPr, coveredText, nextChangeId, opts));
        if (piece.last && piece.replacement !== undefined) {
          nextChangeId += 1;
          parts.push(insertedRun(run.rPr, piece.replacement, nextChangeId, opts));
        }
      } else if (piece.kind === "format") {
        parts.push(plainRun(formatRPr(run.rPr, piece.tool), coveredText));
      } else {
        parts.push(plainRun(run.rPr, coveredText));
      }
      if (piece.commentId !== undefined && piece.last) {
        parts.push(commentReferenceRun(piece.commentId));
      }
      cursor = piece.to;
    }
    const tail = segmentText.slice(cursor);
    if (tail.length > 0) {
      parts.push(plainRun(run.rPr, tail));
    }
    edits.push({ start: run.xmlStart, end: run.xmlEnd, text: parts.join("") });
  }
  const orderedEdits = edits.toSorted((a, b) => a.start - b.start);
  let out = parsed.xml;
  for (const edit of orderedEdits.toReversed()) {
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  }
  return out;
}

function nextCommentId(existing: string | undefined): number {
  if (!existing) {
    return 1;
  }
  let max = 0;
  for (const match of existing.matchAll(/<w:comment\b[^>]*\bw:id="(\d+)"/gu)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > max) {
      max = value;
    }
  }
  return max + 1;
}

async function readCommentsXml(zip: JSZip): Promise<string | undefined> {
  const file = zip.file(DOCX_COMMENTS_PART);
  return file ? file.async("string") : undefined;
}

function commentEntry(id: number, body: string, author: string, date: string): string {
  return `<w:comment w:id="${id}" w:author="${encodeXml(author)}" w:date="${date}"><w:p><w:r><w:t xml:space="preserve">${encodeXml(body)}</w:t></w:r></w:p></w:comment>`;
}

async function writeComments(
  zip: JSZip,
  documents: { id: string; body: string; author: string }[],
  opts: DocxApplyOptions,
): Promise<void> {
  const existing = await readCommentsXml(zip);
  const startId = nextCommentId(existing);
  const entries = documents.map((doc, offset) =>
    commentEntry(startId + offset, doc.body, doc.author, opts.date),
  );
  if (existing) {
    const merged = existing.replace("</w:comments>", `${entries.join("")}</w:comments>`);
    zip.file(DOCX_COMMENTS_PART, merged);
  } else {
    zip.file(
      DOCX_COMMENTS_PART,
      `${XML_DECLARATION}<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">${entries.join("")}</w:comments>`,
    );
  }
  await ensureContentType(zip);
  await ensureCommentsRelationship(zip);
}

async function ensureContentType(zip: JSZip): Promise<void> {
  const file = zip.file(CONTENT_TYPES_PART);
  const xml = file
    ? await file.async("string")
    : `${XML_DECLARATION}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>`;
  if (xml.includes('PartName="/word/comments.xml"')) {
    return;
  }
  const override = `<Override PartName="/word/comments.xml" ContentType="${COMMENTS_CONTENT_TYPE}"/>`;
  zip.file(
    CONTENT_TYPES_PART,
    xml.includes("</Types>") ? xml.replace("</Types>", `${override}</Types>`) : `${xml}${override}`,
  );
}

async function ensureCommentsRelationship(zip: JSZip): Promise<void> {
  const file = zip.file(DOCUMENT_RELS_PART);
  if (!file) {
    throw new DocReviewError(
      "unsupported-format",
      "the Word document has no word/_rels/document.xml.rels; comments cannot be attached",
    );
  }
  const xml = await file.async("string");
  if (xml.includes(COMMENTS_REL_TYPE)) {
    return;
  }
  let maxId = 0;
  for (const match of xml.matchAll(/Id="rId(\d+)"/gu)) {
    const value = Number(match[1]);
    if (Number.isFinite(value) && value > maxId) {
      maxId = value;
    }
  }
  const rel = `<Relationship Id="rId${maxId + 1}" Type="${COMMENTS_REL_TYPE}" Target="comments.xml"/>`;
  zip.file(
    DOCUMENT_RELS_PART,
    xml.includes("</Relationships>")
      ? xml.replace("</Relationships>", `${rel}</Relationships>`)
      : xml,
  );
}
