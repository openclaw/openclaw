import { createHash } from "node:crypto";
import path from "node:path";
import { isTextualEvidence, streamEvidenceFile, withEvidenceFile } from "./evidence-files.js";
import type { EvidenceReadInput, EvidenceReadOutput } from "./evidence-read-contract.js";
import type { Evidence, LoadedRecord } from "./model.js";

type Position = { binding: string; start: number; end: number | null; offset: number };
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const encode = (cursor: Position) => Buffer.from(JSON.stringify(cursor)).toString("base64url");

function position(root: string, input: EvidenceReadInput): Position {
  const binding = hash(JSON.stringify([root, input.id, input.path, input.sha256]));
  if (!input.cursor) {
    return { binding, start: input.startLine ?? 1, end: input.endLine ?? null, offset: 0 };
  }
  let p: Position;
  try {
    p = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
  } catch {
    throw new Error("Invalid evidence cursor; restart the passage read.");
  }
  if (
    !p ||
    encode(p) !== input.cursor ||
    Object.keys(p).toSorted().join(",") !== "binding,end,offset,start" ||
    p.binding !== binding ||
    !Number.isSafeInteger(p.start) ||
    p.start < 1 ||
    (p.end !== null && (!Number.isSafeInteger(p.end) || p.end < p.start)) ||
    !Number.isSafeInteger(p.offset) ||
    p.offset < 0 ||
    (input.startLine !== undefined && input.startLine !== p.start) ||
    (input.endLine !== undefined && input.endLine !== p.end)
  ) {
    throw new Error("Evidence cursor does not match this source and range.");
  }
  return p;
}

export function readEvidence(
  root: string,
  record: LoadedRecord,
  evidence: Evidence,
  input: EvidenceReadInput,
): EvidenceReadOutput {
  const p = position(root, input),
    limit = input.maxChars ?? 3000;
  if (p.end !== null && p.end < p.start) {
    throw new Error("Invalid evidence line range.");
  }
  if (!isTextualEvidence(evidence)) {
    throw new Error("Source is not text; use knowledge_attachment for retained bytes.");
  }
  return withEvidenceFile(root, evidence.path, (fd, size) => {
    let total = 0,
      text = "";
    const { sha256, line } = streamEvidenceFile(fd, size, {
      decodeText: true,
      endLine: p.end,
      truncatedError: "Evidence truncated during passage read.",
      rejectNul: true,
      onText: (part, currentLine) => {
        if (currentLine < p.start || (p.end !== null && currentLine > p.end)) {
          return;
        }
        const skip = Math.max(0, p.offset - total);
        if (skip < part.length && text.length < limit + 1) {
          text += part.slice(skip, skip + limit + 1 - text.length);
        }
        total += part.length;
      },
    });
    if (sha256 !== evidence.sha256 || (evidence.size !== undefined && evidence.size !== size)) {
      throw new Error("Evidence hash or size does not match.");
    }
    if (p.start > line || (p.end !== null && p.end > line) || p.offset > total) {
      throw new Error("Evidence range or cursor exceeds source text.");
    }
    if (text.length && /[\uDC00-\uDFFF]/.test(text[0]!)) {
      throw new Error("Evidence cursor splits a Unicode character.");
    }
    text = text.slice(0, limit);
    if (text.length && /[\uD800-\uDBFF]/.test(text.at(-1)!)) {
      text = text.slice(0, -1);
    }
    return {
      record: { id: record.id, revision: record.revision, hash: record.hash },
      source: {
        filename: evidence.filename ?? path.basename(evidence.path),
        sha256: evidence.sha256,
      },
      range: { startLine: p.start, endLine: p.end ?? line },
      text,
      offset: p.offset,
      verification: { hashMatches: true, rangeValid: true },
      nextCursor:
        p.offset + text.length < total ? encode({ ...p, offset: p.offset + text.length }) : null,
    };
  });
}
