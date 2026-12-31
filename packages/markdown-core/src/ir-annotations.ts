import { findAssistantTranscriptRoleHeaderSpans } from "./assistant-transcript-headers.js";
import type {
  AssistantTranscriptRoleImageMeta,
  AssistantTranscriptRoleTokenMeta,
} from "./assistant-transcript.js";
import { attachBlockMetadata, copyHtmlTags, type MarkdownIRWithMetadata } from "./ir-metadata.js";
import { mergeAnnotationSpans, type MarkdownAnnotationSpan } from "./ir-spans.js";
import type { MarkdownIR } from "./ir.js";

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
    links: ir.links.filter((link) => !rangesOverlap(link, annotation)),
    annotations: mergeAnnotationSpans([...(ir.annotations ?? []), annotation]),
  };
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
): void {
  if (!value) {
    return;
  }
  const start = target.text.length;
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

function imageAlternativeText(token: ImageToken): string {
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

function hasVisibleImageText(token: ImageToken): boolean {
  return token.children
    ? token.children.some(hasVisibleImageText)
    : /[^\s\p{Default_Ignorable_Code_Point}]/u.test(token.content ?? "");
}

export function appendImageAlternative(
  target: AnnotationTarget,
  annotated: AssistantTranscriptRoleImageMeta["assistantTranscriptRoleImage"] | undefined,
  token: ImageToken,
  emptyImageText?: string,
): void {
  if (typeof emptyImageText === "string" && !hasVisibleImageText(token)) {
    target.text += emptyImageText;
    return;
  }
  const meta = annotated ?? { text: imageAlternativeText(token), spans: [] };
  if (!meta.text) {
    return;
  }
  const offset = target.text.length;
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
