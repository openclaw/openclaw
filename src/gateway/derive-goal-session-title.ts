import { flattenMarkdownToPlainText } from "@openclaw/normalization-core/markdown-plain-text";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  resolveSessionTitleSource,
  resolveTaskTitleSource,
} from "../sessions/session-title-source.js";

const DERIVED_GOAL_TITLE_MAX_LEN = 60;

const HOST_ENVELOPE_PREFIXES = [
  "# agents.md instructions for ",
  "<environment_context>",
  "<permissions instructions>",
  "<skills_instructions>",
  "<apps_instructions>",
  "<plugins_instructions>",
  "<recommended_plugins>",
  "<external_openclaw_",
  "openclaw runtime context",
] as const;

const TASK_VERBS = new Set([
  "add",
  "analyze",
  "build",
  "check",
  "compare",
  "create",
  "debug",
  "design",
  "draft",
  "explain",
  "find",
  "fix",
  "give",
  "help",
  "implement",
  "investigate",
  "list",
  "make",
  "plan",
  "prepare",
  "recommend",
  "recover",
  "rename",
  "resume",
  "review",
  "summarize",
  "test",
  "update",
  "write",
]);

function truncateTitle(text: string): string {
  if (text.length <= DERIVED_GOAL_TITLE_MAX_LEN) {
    return text;
  }
  const cut = truncateUtf16Safe(text, DERIVED_GOAL_TITLE_MAX_LEN - 1);
  const lastSpace = cut.lastIndexOf(" ");
  if (lastSpace > DERIVED_GOAL_TITLE_MAX_LEN * 0.6) {
    return `${cut.slice(0, lastSpace)}…`;
  }
  return `${cut}…`;
}

function isHostEnvelope(text: string): boolean {
  const folded = text.trimStart().toLowerCase();
  return HOST_ENVELOPE_PREFIXES.some((prefix) => folded.startsWith(prefix));
}

function toSentenceCase(text: string): string {
  if (!text) {
    return text;
  }
  const first = text[0];
  if (!first || first !== first.toLowerCase()) {
    return text;
  }
  return `${first.toUpperCase()}${text.slice(1)}`;
}

const SENTENCE_BOUNDARY = /(?<=[.!?])\s+/;

function pickGoalSentence(normalized: string): string {
  const sentences = normalized.split(SENTENCE_BOUNDARY);
  for (const sentence of sentences) {
    const words = sentence.replace(/^["'`([{]+/, "").split(/\s+/);
    const lead = words[0]?.toLowerCase();
    if (lead && TASK_VERBS.has(lead)) {
      return sentence.trim();
    }
  }
  return normalized;
}

function sessionTitleText(source: string | null): string | undefined {
  const text = source?.replace(/\s+/g, " ").trim();
  return text && !isHostEnvelope(text) ? text : undefined;
}

export function deriveTaskSessionTitle(task: string): string | undefined {
  const source = resolveTaskTitleSource(task);
  const text = sessionTitleText(source?.split(/\n\s*\d+\.\s/, 1)[0] ?? null);
  if (!text) {
    return undefined;
  }
  const [opening = text, next] = text.split(SENTENCE_BOUNDARY, 2);
  return truncateTitle(next && /^\d+\.$/.test(opening) ? `${opening} ${next}` : opening);
}

export function deriveGoalSessionTitle(firstUserMessage?: string | null): string | undefined {
  const source = firstUserMessage ? resolveSessionTitleSource(firstUserMessage) : null;
  // sessionTitleText checks host envelopes against the raw text first; flattening
  // first would strip markers like "# AGENTS.md" that the envelope check keys on.
  const text = sessionTitleText(source);
  if (!text || !source) {
    return undefined;
  }
  // Sidebar titles render as plain text, so drop Markdown syntax. Flatten the
  // unjoined source so list markers are still at line starts. Keep the raw
  // text when flattening leaves nothing (e.g. a message that is only a code fence).
  const flattened = flattenMarkdownToPlainText(source) || text;
  return truncateTitle(toSentenceCase(pickGoalSentence(flattened)));
}
