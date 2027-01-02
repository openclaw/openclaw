import { splitSkillFrontmatter } from "openclaw/plugin-sdk/skill-authoring-runtime";

const MAX_DESCRIPTION_BYTES = 160;
const MAX_BODY_LINES = 250;
export const MAX_BODY_BYTES = 12_000;
const MIN_NEGATION_LINES = 3;
const MAX_ADVISORIES = 3;

const NO_OP_WORDS =
  /\b(?:powerful|comprehensive|robust|seamless(?:ly)?|cutting-edge|state-of-the-art|be thorough|make sure to)\b/gi;
const SHOUTING = /\bIMPORTANT\b/g;
const NEGATION_LINE = /^(?:[-*+]|\d+[.)])?\s*(?:\*\*)?(?:never|don['’]t|do not)\b/i;
const NARRATIVE_LINE = /^(?:[-*+]\s*)?(?:\*\*)?(?:UPDATE|NOTE|EDIT)\b|\b20\d\d-\d\d-\d\d\b/;
const INTERNAL_HARNESS_WRAPPER = /\b(?:openclaw_direct__[a-z0-9_]+|functions\.exec)\b/gi;

function countInternalHarnessWrappers(
  content: string,
): Map<string, { raw: string; count: number }> {
  const counts = new Map<string, { raw: string; count: number }>();
  for (const match of content.matchAll(INTERNAL_HARNESS_WRAPPER)) {
    const raw = match[0];
    const key = raw.toLowerCase();
    const existing = counts.get(key);
    counts.set(key, { raw: existing?.raw ?? raw, count: (existing?.count ?? 0) + 1 });
  }
  return counts;
}

export function findBlockingSkillLintErrorInBundle(
  contents: readonly string[],
  previousContent = "",
): string | undefined {
  const previousCounts = previousContent
    ? countInternalHarnessWrappers(previousContent)
    : undefined;
  const totalCounts = new Map<string, { raw: string; count: number }>();
  for (const content of contents) {
    for (const [key, { raw, count }] of countInternalHarnessWrappers(content)) {
      const existing = totalCounts.get(key);
      totalCounts.set(key, { raw: existing?.raw ?? raw, count: (existing?.count ?? 0) + count });
    }
  }
  for (const [key, { raw, count }] of totalCounts) {
    if (count > (previousCounts?.get(key)?.count ?? 0)) {
      return `Skill references internal harness wrapper "${raw}"; name the portable tool or CLI command instead.`;
    }
  }
  return undefined;
}

export function findBlockingSkillLintError(
  content: string,
  previousContent = "",
): string | undefined {
  return findBlockingSkillLintErrorInBundle([content], previousContent);
}

function lintSkillMarkdown(content: string): { rule: string; message: string }[] {
  const { frontmatter, body } = splitSkillFrontmatter(content);
  const description = (frontmatter.description ?? "").trim();
  const prose = body
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]*`/g, "")
    .split("\n")
    .map((line) => line.trim());
  const descriptionBytes = Buffer.byteLength(description);
  const bodyLines = body.split("\n").length;
  const bodyBytes = Buffer.byteLength(body);
  const styled = [description, ...prose].join("\n");
  const noOps = [
    ...new Set([...(styled.match(NO_OP_WORDS) ?? []), ...(styled.match(SHOUTING) ?? [])]),
  ];
  const negations = prose.filter((line) => NEGATION_LINE.test(line)).length;
  const checks: Array<[rule: string, message: string | false]> = [
    [
      "description-length",
      descriptionBytes > MAX_DESCRIPTION_BYTES &&
        `description is ${descriptionBytes} bytes; trim it to ≤${MAX_DESCRIPTION_BYTES} with the trigger first.`,
    ],
    [
      "description-identity",
      /^(?:this|a|the) skill\b/i.test(description) &&
        'description opens with "This skill"; open with the situation that triggers it.',
    ],
    [
      "sprawl",
      (bodyLines > MAX_BODY_LINES || bodyBytes > MAX_BODY_BYTES) &&
        `SKILL.md body is ${bodyLines} lines (${bodyBytes} bytes); move reference only some runs need into references/ and point to it from its step.`,
    ],
    [
      "no-op",
      noOps.length > 0 &&
        `cut no-op emphasis (${noOps.slice(0, 3).join(", ")}); plain steps carry the same weight.`,
    ],
    [
      "negation",
      negations >= MIN_NEGATION_LINES &&
        `${negations} lines start with Never/Don't; state the behavior to produce instead.`,
    ],
    [
      "narrative",
      prose.some((line) => NARRATIVE_LINE.test(line)) &&
        "found an update note or date; fold the lesson into the step it changes.",
    ],
  ];
  return checks.flatMap(([rule, message]) => (message ? [{ rule, message }] : []));
}

export function skillWriteAdvisories(before: string, after: string): string[] {
  const standing = new Set(lintSkillMarkdown(before).map((finding) => finding.rule));
  return lintSkillMarkdown(after)
    .filter((finding) => !standing.has(finding.rule))
    .slice(0, MAX_ADVISORIES)
    .map((finding) => `Advisory (not blocking): ${finding.message} Fix with action=patch.`);
}
