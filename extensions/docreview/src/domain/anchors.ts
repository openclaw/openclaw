import { DocReviewError } from "../errors.js";
import type {
  AnnotationAnchor,
  OfficeRangeAnchor,
  PdfRectAnchor,
  TextQuoteAnchor,
  TextRange,
} from "./model.js";

/** `pdf-rect` anchors describe where a mark sits; they never validate themselves. */
export type AnchorStatus = "exact" | "moved" | "ambiguous" | "missing" | "unresolved";

export type AnchorResolution = {
  status: AnchorStatus;
  occurrences: number;
  hashMatches: boolean;
  range?: TextRange;
  note?: string;
};

export function normalizeNewlines(value: string): string {
  return value.replace(/\r\n?/g, "\n");
}

/** Non-overlapping occurrences of `needle`, with their indices. */
export function findOccurrences(haystack: string, needle: string): number[] {
  if (needle.length === 0) {
    return [];
  }
  const found: number[] = [];
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) {
      return found;
    }
    found.push(at);
    from = at + needle.length;
  }
}

/**
 * Resolves a quote anchor against the current document text. The quote holds, the
 * recorded range only points: a moved quote is reported as `moved`, a quote that
 * appears twice is `ambiguous`, and a quote that is gone is `missing`.
 */
export function resolveTextQuoteAnchor(
  anchor: TextQuoteAnchor,
  currentText: string,
  currentHash?: string,
): AnchorResolution {
  const hashMatches = currentHash === undefined || currentHash === anchor.fileSha256;
  const exact = findOccurrences(currentText, anchor.quote);
  const occurrences =
    exact.length === 0
      ? findOccurrences(normalizeNewlines(currentText), anchor.quote).length
      : exact.length;
  if (occurrences === 0) {
    return {
      status: "missing",
      occurrences: 0,
      hashMatches,
      note: "the quoted text is no longer in the document",
    };
  }
  if (occurrences > 1) {
    return {
      status: "ambiguous",
      occurrences,
      hashMatches,
      note: `the quoted text appears ${occurrences} times`,
    };
  }
  const at = exact[0];
  if (at === undefined) {
    // Only the newline-normalized form matched: the mark moved with the line endings.
    return {
      status: "moved",
      occurrences: 1,
      hashMatches,
      note: "matched after newline normalization",
    };
  }
  const range: TextRange = { start: at, end: at + anchor.quote.length };
  if (anchor.range && anchor.range.start !== range.start) {
    return {
      status: "moved",
      occurrences: 1,
      hashMatches,
      range,
      note: "the recorded range moved",
    };
  }
  return { status: "exact", occurrences: 1, hashMatches, range };
}

export function resolveAnchor(
  anchor: AnnotationAnchor,
  current?: { text: string; sha256: string },
): AnchorResolution {
  switch (anchor.kind) {
    case "text-quote":
      return resolveTextQuoteAnchor(anchor, current?.text ?? "", current?.sha256);
    case "office-range": {
      const hashMatches = current === undefined || current.sha256 === anchor.fileSha256;
      return hashMatches
        ? { status: "exact", occurrences: 1, hashMatches }
        : {
            status: "missing",
            occurrences: 0,
            hashMatches,
            note: "the document changed since this range was recorded",
          };
    }
    case "pdf-rect": {
      return {
        status: "unresolved",
        occurrences: 0,
        hashMatches: true,
        note: "a page rectangle is displayed in place; it carries no text to re-find and no hash of its own",
      };
    }
    case "document":
      return {
        status: "exact",
        occurrences: 1,
        hashMatches: true,
        note: "a general note belongs to the whole document",
      };
  }
  // Exhaustiveness guard: every union member returned above, so this is unreachable.
  const unhandled: never = anchor;
  throw new DocReviewError(
    "invalid-input",
    `unknown annotation anchor kind: ${JSON.stringify(unhandled)}`,
  );
}

export function assertPdfRectAnchor(anchor: PdfRectAnchor): void {
  if (!Number.isInteger(anchor.page) || anchor.page < 1) {
    throw new DocReviewError(
      "invalid-input",
      "a page annotation needs an integer page number of 1 or higher",
    );
  }
  for (const [name, value] of Object.entries(anchor.rect)) {
    if (!Number.isFinite(value)) {
      throw new DocReviewError(
        "invalid-input",
        `the page rectangle field ${name} must be a finite number`,
      );
    }
  }
  if (anchor.rect.width <= 0 || anchor.rect.height <= 0) {
    throw new DocReviewError(
      "invalid-input",
      "the page rectangle needs a positive width and height",
    );
  }
}

export function assertTextQuoteAnchor(anchor: TextQuoteAnchor): void {
  if (anchor.quote.trim().length === 0) {
    throw new DocReviewError("invalid-input", "a quote annotation needs the quoted text");
  }
  if (anchor.fileSha256.trim().length === 0) {
    throw new DocReviewError(
      "invalid-input",
      "a quote annotation needs the document hash it was taken from",
    );
  }
  if (anchor.range && anchor.range.end < anchor.range.start) {
    throw new DocReviewError("invalid-input", "the recorded range ends before it starts");
  }
}

export function assertOfficeRangeAnchor(anchor: OfficeRangeAnchor): void {
  if (anchor.part.trim().length === 0) {
    throw new DocReviewError("invalid-input", "an office annotation needs the part it belongs to");
  }
  if (
    !Number.isInteger(anchor.start) ||
    !Number.isInteger(anchor.end) ||
    anchor.end < anchor.start
  ) {
    throw new DocReviewError(
      "invalid-input",
      "an office annotation needs a start not after its end",
    );
  }
  if (anchor.fileSha256.trim().length === 0) {
    throw new DocReviewError(
      "invalid-input",
      "an office annotation needs the document hash it was taken from",
    );
  }
}
