import { findAssistantTranscriptRoleHeaderSpans } from "../../../packages/markdown-core/src/assistant-transcript-headers.js";
import { applyConstructFallbacks } from "../../../packages/markdown-core/src/construct-fallbacks.js";
import type { FormatCapabilityProfile } from "../../../packages/markdown-core/src/format-capabilities.js";
import {
  applyMarkdownTextEdits,
  type MarkdownTextEdit,
} from "../../../packages/markdown-core/src/ir-spans.js";
import { markdownToIR, type MarkdownIR } from "../../../packages/markdown-core/src/ir.js";
import { stripHtmlFromMarkdown } from "../../../packages/markdown-core/src/strip-html.js";

type StripMarkdownOptions = {
  assistantTranscriptRoleHeaders?: boolean;
  assistantTranscriptRolePrefix?: string;
  linkStyle?: "label" | "label-and-url";
  mode?: "plain-text" | "speech";
  stripHtml?: boolean;
};

function collectAssistantTranscriptRoleInsertions(
  source: string | MarkdownIR,
  options: StripMarkdownOptions,
): MarkdownTextEdit[] {
  if (options.assistantTranscriptRoleHeaders !== true) {
    return [];
  }
  const prefix = options.assistantTranscriptRolePrefix ?? "[assistant-authored transcript] ";
  if (!prefix) {
    return [];
  }
  const spans =
    typeof source === "string"
      ? findAssistantTranscriptRoleHeaderSpans(source)
      : (source.annotations ?? []).filter(
          (annotation) => annotation.type === "assistant_transcript_role",
        );
  return spans.map((span) => ({ start: span.start, end: span.start, text: prefix }));
}

function cleanSpeechText(text: string): string {
  return text
    .split("\n")
    .map((line) => {
      if (/^[\p{P}\p{S}\s]+$/u.test(line)) {
        return "";
      }
      return line
        .replace(/^[•◦▪‣⁃]\s+/u, "")
        .replace(/(?:[\p{So}\p{Sk}]\s*){2,}/gu, " ")
        .replace(/\.{4,}/g, "...")
        .replace(/([!?,;:])\1+/g, "$1")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    })
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function stripMarkdown(
  text: string,
  options: StripMarkdownOptions = {},
  profile?: FormatCapabilityProfile,
): string {
  const ir = markdownToIR(options.stripHtml ? stripHtmlFromMarkdown(text) : text, {
    assistantTranscriptRoleHeaders: options.assistantTranscriptRoleHeaders,
    autolink: false,
    blockquotePrefix: "",
    enableHtmlUnderline: profile !== undefined,
    enableTaskLists: profile !== undefined,
    headingStyle: "none",
    horizontalRuleText: "",
    linkify: false,
    preserveSourceBlockSpacing: true,
    tableMode: "bullets",
  });
  const effectiveProfile =
    profile && options.linkStyle === "label"
      ? { ...profile, constructs: { ...profile.constructs, linkLabel: "strip" as const } }
      : profile;
  const projectedIr = effectiveProfile ? applyConstructFallbacks(ir, effectiveProfile) : ir;
  const insertions: MarkdownTextEdit[] = [];
  if ((options.linkStyle ?? "label-and-url") === "label-and-url") {
    for (const link of projectedIr.links) {
      const href = link.href.trim();
      const label = projectedIr.text.slice(link.start, link.end).trim();
      const comparableHref = href.startsWith("mailto:") ? href.slice("mailto:".length) : href;
      if (href && label && label !== href && label !== comparableHref) {
        insertions.push({ start: link.end, end: link.end, text: ` (${href})` });
      }
    }
  }
  const expanded = applyMarkdownTextEdits(projectedIr.text, [
    ...insertions,
    ...collectAssistantTranscriptRoleInsertions(projectedIr, options),
  ]);
  const body = expanded.text.trimEnd();
  const plainText = body.trimStart();
  const projected = applyMarkdownTextEdits(
    plainText,
    collectAssistantTranscriptRoleInsertions(plainText, options),
  ).text.trim();
  if (options.mode === "speech") {
    return cleanSpeechText(projected);
  }
  const lastCode = projectedIr.styles.findLast((span) => span.style === "code");
  return lastCode
    ? projected + expanded.text.slice(body.length, expanded.mapOffset(lastCode.end))
    : projected;
}
