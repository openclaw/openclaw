// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { SlashCommandDef } from "./commands.ts";
import {
  readComposerSkillReferences,
  readLeadingSkillCommand,
  transcriptSkillReferences,
} from "./skill-references.ts";

const skill = (name: string, label: string, extra: Partial<SlashCommandDef> = {}) =>
  ({
    key: name,
    name,
    description: label,
    source: "skill",
    skillReferenceable: true,
    skillDisplayName: label,
    ...extra,
  }) satisfies SlashCommandDef;

const commands: SlashCommandDef[] = [
  skill("review-pr", "Review PR", { aliases: ["rpr"] }),
  skill("technical_documentation", "Technical Docs"),
  skill("bundle_review", "Bundle Review", { skillReferenceable: false }),
  { key: "new", name: "new", description: "New session", source: "native" },
  { key: "model", name: "model", description: "Model", source: "native", args: "<model>" },
  { key: "canvas", name: "canvas", description: "Canvas", source: "plugin" },
];

const spans = (value: string, editingAt?: number) =>
  readComposerSkillReferences(value, editingAt, commands).map(({ start, end, label }) => [
    value.slice(start, end),
    label,
  ]);

describe("readLeadingSkillCommand", () => {
  it.each([
    ["/review-pr fix the tests", "/review-pr", 0],
    ["/review-pr", "/review-pr", 0],
    ["/review-pr: fix", "/review-pr", 0],
    ["/review-pr:fix", "/review-pr", 0],
    ["  /review-pr\nmore", "/review-pr", 2],
    ["/REVIEW-PR now", "/REVIEW-PR", 0],
    ["/technical_documentation", "/technical_documentation", 0],
    ["/bundle_review", "/bundle_review", 0],
  ])("pills the leading skill token in %j", (value, literal, invocation) => {
    const reference = readLeadingSkillCommand(value, commands);
    expect(reference && value.slice(reference.start, reference.end)).toBe(literal);
    expect(reference?.invocation).toBe(invocation);
  });

  it.each([
    ["/skill review-pr x", "review-pr", "Review PR"],
    ["/skill review_pr", "review_pr", "Review PR"],
    ["/skill:review-pr now", "review-pr", "Review PR"],
    ["/skill : review-pr", "review-pr", "Review PR"],
    ["/SKILL\ttechnical-documentation please", "technical-documentation", "Technical Docs"],
    ["/skill\nreview-pr", "review-pr", "Review PR"],
    ["/skill\u00a0review-pr", "review-pr", "Review PR"],
  ])("pills only the skill name of %j", (value, literal, label) => {
    const reference = readLeadingSkillCommand(value, commands);
    expect(reference && value.slice(reference.start, reference.end)).toBe(literal);
    expect(reference).toMatchObject({ label, invocation: 0 });
  });

  it("resolves exact names before folded names and only unique Library slugs", () => {
    const catalog = [
      skill("task_one", "Folded", { librarySlug: "guide" }),
      skill("pinned", "Title", { skillName: "task-one", librarySlug: "guide" }),
      skill("another", "Manual", { skillName: "Long Name", librarySlug: "user-guide" }),
    ];
    const label = (text: string) => readLeadingSkillCommand(text, catalog)?.label;
    expect(label("/skill TASK-ONE")).toBe("Title");
    expect(label("/skill long__name")).toBe("Manual");
    expect(label("/skill user_guide")).toBe("Manual");
    expect(label("/skill guide")).toBeUndefined();
    expect(label("/skill Title")).toBeUndefined();
    expect(label("/task-one")).toBeUndefined();
  });

  it.each([
    "/usr/local/bin",
    "/tmp/x",
    "/review-pr/x",
    "/skill review-pr: fix",
    "/skill\n:review-pr",
    "/skill:review-pr/path",
    "/review-pr.",
    "and/or",
    "https://x/y",
    "fix /review-pr",
    "x\n/review-pr",
    "/unknown",
    "/new",
    "/model gpt",
    "/canvas",
    "/",
    "/ review-pr",
    "/skill",
    "/skill ",
    "/skill unknown",
    "/skill new",
    "/rpr",
    "/skill rpr",
    "/technical-documentation",
    "/skill /review-pr",
    "\\/review-pr",
    "`/review-pr`",
  ])("leaves %j literal", (value) => {
    expect(readLeadingSkillCommand(value, commands)).toBeUndefined();
  });
});

describe("readComposerSkillReferences", () => {
  it("returns the leading slash pill and keeps $ references in command arguments literal", () => {
    expect(spans("/review-pr fix $technical_documentation")).toEqual([["/review-pr", "Review PR"]]);
    expect(spans("/skill review-pr with $technical_documentation")).toEqual([
      ["review-pr", "Review PR"],
    ]);
    expect(spans("/new $technical_documentation")).toEqual([]);
    expect(spans("/usr/local/bin $technical_documentation")).toEqual([]);
  });

  it("keeps inline $ references outside slash commands", () => {
    expect(spans("Use $review-pr and $technical_documentation: now")).toEqual([
      ["$review-pr", "Review PR"],
      ["$technical_documentation", "Technical Docs"],
    ]);
    expect(spans("Then /review-pr with $review-pr")).toEqual([["$review-pr", "Review PR"]]);
  });

  it.each([
    "$100",
    "$HOME",
    "\\$review-pr",
    "`$review-pr`",
    "```\n$review-pr\n```",
    "$unknown",
    "$bundle_review",
    "    /review-pr indented code",
    "```\n/review-pr\n```",
    "`/review-pr` fix",
    "Paths like /usr/local/bin and/or https://x/y",
  ])("leaves %j literal", (value) => {
    expect(spans(value)).toEqual([]);
  });

  it("defers a leading token while the caret is still typing it", () => {
    expect(spans("/review-pr", 10)).toEqual([]);
    expect(spans("/review-pr ", 11)).toEqual([["/review-pr", "Review PR"]]);
    expect(spans("/review-pr", 0)).toEqual([["/review-pr", "Review PR"]]);
    expect(spans("/skill review-pr", 16)).toEqual([]);
    expect(spans("/skill review-pr", 6)).toEqual([["review-pr", "Review PR"]]);
  });
});

describe("transcriptSkillReferences", () => {
  it("anchors leading invocations with their slash prefix and $ references by literal", () => {
    expect(transcriptSkillReferences("/review-pr fix it", commands)).toEqual([
      ["/review-pr", "Review PR"],
    ]);
    expect(transcriptSkillReferences("  /skill review_pr fix", commands)).toEqual([
      ["/skill review_pr", "Review PR"],
    ]);
    expect(transcriptSkillReferences("Use $review-pr", commands)).toEqual([
      ["$review-pr", "Review PR"],
    ]);
    expect(transcriptSkillReferences("/new $review-pr", commands)).toEqual([]);
    expect(transcriptSkillReferences("/review-pr", undefined)).toBeUndefined();
  });
});
