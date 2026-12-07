import { findAssistantTranscriptRoleHeaderSpans } from "./assistant-transcript-headers.js";
import type {
  AssistantTranscriptRoleImageMeta,
  AssistantTranscriptRoleTokenMeta,
} from "./assistant-transcript.js";
import { attachBlockMetadata, copyHtmlTags, type MarkdownIRWithMetadata } from "./ir-metadata.js";
import { mergeAnnotationSpans, type MarkdownAnnotationSpan } from "./ir-spans.js";
import type { MarkdownIR } from "./ir.js";
import type { MarkdownProjectionBudget } from "./projection-budget.js";

type AnnotationTarget = {
  text: string;
  annotations: MarkdownAnnotationSpan[];
};

function rangesOverlap(
  left: { start: number; end: number },
  right: { start: number; end: number },
): boolean {
  return left.start < right.end && left.end > right.start;
}

/** Re-evaluate the first visible line after a transport creates a new message boundary. */
export function annotateAssistantTranscriptRoleMessageBoundary(ir: MarkdownIR): MarkdownIR {
  const firstLineEnd = ir.text.indexOf("\n");
  const boundaryText = firstLineEnd === -1 ? ir.text : ir.text.slice(0, firstLineEnd);
  const excludedRanges = ir.styles
    .filter((span) => span.style === "code" || span.style === "code_block")
    .filter((span) => span.start < boundaryText.length)
    .map(({ start, end }) => ({ start, end: Math.min(end, boundaryText.length) }));
  const boundarySpan = findAssistantTranscriptRoleHeaderSpans(boundaryText, excludedRanges)[0];
  if (!boundarySpan || (ir.annotations ?? []).some((span) => rangesOverlap(span, boundarySpan))) {
    return ir;
  }

  const annotation: MarkdownAnnotationSpan = {
    ...boundarySpan,
    type: "assistant_transcript_role",
  };
  const annotated: MarkdownIR = {
    ...ir,
    // A role-looking link must not remain clickable after its label becomes a
    // message-leading transcript header.
    links: ir.links.filter((link) => !rangesOverlap(link, annotation)),
    annotations: mergeAnnotationSpans([...(ir.annotations ?? []), annotation]),
  };
  // The spread above drops non-enumerable parser metadata; render-time quote
  // prefixes still need the block spans, and the text coordinates are unchanged.
  const metadataIR: MarkdownIRWithMetadata = ir;
  if (metadataIR.blocks) {
    attachBlockMetadata(annotated, metadataIR.blocks);
  }
  return copyHtmlTags(ir, annotated);
}

export function appendAssistantTranscriptRoleText(
  target: AnnotationTarget,
  value: string,
  meta: AssistantTranscriptRoleTokenMeta["assistantTranscriptRoleHeader"],
  budget?: MarkdownProjectionBudget,
): void {
  if (!value) {
    return;
  }
  const start = target.text.length;
  budget?.charge(value.length);
  target.text += value;
  target.annotations.push({
    start,
    end: target.text.length,
    type: "assistant_transcript_role",
    kind: meta.kind,
    role: meta.role,
  });
}

type ImageToken = { type: string; content?: string; markup?: string; children?: ImageToken[] };

/** Image labels keep only their plain text: emphasis and link markup drops, code and HTML stay literal. */
function imageAlternativeText(token: ImageToken): string {
  // token.content is the raw label source, so `**bold**` would leak its delimiters.
  if (!token.children) {
    return token.content ?? "";
  }
  let text = "";
  for (const child of token.children) {
    if (child.type === "underline_open" || child.type === "underline_close") {
      text += child.markup ?? "";
      continue;
    }
    text +=
      child.type === "image"
        ? imageAlternativeText(child)
        : child.type === "softbreak" || child.type === "hardbreak"
          ? "\n"
          : (child.content ?? "");
  }
  return text;
}

/** Image alternatives are plain text, including labels projected for annotations. */
export function appendImageAlternative(
  target: AnnotationTarget,
  annotated: AssistantTranscriptRoleImageMeta["assistantTranscriptRoleImage"] | undefined,
  token: ImageToken,
  budget?: MarkdownProjectionBudget,
): void {
  const meta = annotated ?? { text: imageAlternativeText(token), spans: [] };
  if (!meta.text) {
    return;
  }
  const offset = target.text.length;
  budget?.charge(meta.text.length);
  target.text += meta.text;
  for (const span of meta.spans) {
    target.annotations.push({
      ...span,
      start: offset + span.start,
      end: offset + span.end,
      type: "assistant_transcript_role",
    });
  }
}
