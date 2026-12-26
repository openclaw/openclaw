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
  skill("technical_documentation", "Technical Docs", { skillName: "original_docs" }),
  // Slash-only bundle commands are invocable from the first token, not as `$` references.
  skill("bundle_review", "Bundle Review", { skillReferenceable: false }),
  { key: "new", name: "new", description: "New session", source: "native" },
  { key: "model", name: "model", description: "Model", source: "native", args: "<model>" },
  {
    key: "canvas",
    name: "canvas",
    aliases: ["canvas_show"],
    description: "Canvas",
    source: "plugin",
  },
  { key: "status", name: "status", description: "Show status", source: "native" },
  { key: "loop", name: "loop", description: "Run a loop", source: "native" },
  {
    key: "steer",
    name: "steer",
    description: "Steer",
    source: "native",
    icon: "send",
    args: "<message>",
  },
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
    ["  /review-pr\nmore", "/review-pr", 2],
    ["/REVIEW-PR now", "/REVIEW-PR", 0],
    ["/technical_documentation", "/technical_documentation", 0],
    ["/bundle_review", "/bundle_review", 0],
    // Matches the gateway: `-` and `_` are interchangeable in the generic form.
    ["/review_pr now", "/review_pr", 0],
    ["/technical-documentation", "/technical-documentation", 0],
  ])("pills the leading skill token in %j", (value, literal, invocation) => {
    const reference = readLeadingSkillCommand(value, commands);
    expect(reference && value.slice(reference.start, reference.end)).toBe(literal);
    expect(reference?.invocation).toBe(invocation);
  });

  it.each([
    ["/skill review-pr x", "review-pr", "Review PR"],
    ["/skill review_pr", "review_pr", "Review PR"],
    ["/skill original-docs now", "original-docs", "Technical Docs"],
    ["/SKILL\ttechnical-documentation please", "technical-documentation", "Technical Docs"],
    ["/skill\nreview-pr", "review-pr", "Review PR"],
    ["/skill \n review-pr", "review-pr", "Review PR"],
  ])("pills only the skill name of %j", (value, literal, label) => {
    const reference = readLeadingSkillCommand(value, commands);
    expect(reference && value.slice(reference.start, reference.end)).toBe(literal);
    expect(reference).toMatchObject({ label, invocation: 0 });
  });

  it.each([
    "/usr/local/bin",
    "/tmp/x",
    "/review-pr/x",
    "/review-pr: fix",
    "/review-pr.",
    "and/or",
    "https://x/y",
    "fix /review-pr",
    "x\n/review-pr",
    "/unknown",
    "/rpr",
    "/rpr alias",
    "/new",
    "/model gpt",
    "/canvas",
    "/",
    "/ review-pr",
    "/skill",
    "/skill ",
    "/skill unknown",
    "/skill new",
    "/skill rpr",
    "/skill /review-pr",
    "\\/review-pr",
    "`/review-pr`",
  ])("leaves %j literal", (value) => {
    expect(readLeadingSkillCommand(value, commands)).toBeUndefined();
  });
});

describe("readComposerSkillReferences", () => {
  it.each([
    ["/status", "/status"],
    ["/loop debug and fix all", "/loop"],
    ["/canvas show", "/canvas"],
    ["/canvas_show details", "/canvas_show"],
  ])("pills only the leading registered slash command in %j", (value, token) => {
    expect(spans(value)).toEqual([[token, token]]);
    expect(transcriptSkillReferences(value, commands)).toEqual([[token, token, "terminal"]]);
  });

  it("returns the leading slash pill and keeps $ references in command arguments literal", () => {
    expect(spans("/review-pr fix $technical_documentation")).toEqual([["/review-pr", "Review PR"]]);
    expect(spans("/skill review-pr with $technical_documentation")).toEqual([
      ["review-pr", "Review PR"],
    ]);
    expect(spans("/new $technical_documentation")).toEqual([["/new", "/new"]]);
    expect(spans("/usr/local/bin $technical_documentation")).toEqual([]);
  });

  it("carries the slash menu glyph on every pill: catalog icon or terminal, sparkles for skills", () => {
    const icons = (value: string) =>
      readComposerSkillReferences(value, undefined, commands).map(
        ({ name, icon }) => [name, icon] as const,
      );
    expect(icons("/steer ")).toEqual([["steer", "send"]]);
    expect(icons("/status")).toEqual([["status", "terminal"]]);
    expect(icons("/review-pr now")).toEqual([["review-pr", "sparkles"]]);
    expect(icons("/skill review-pr now")).toEqual([["review-pr", "sparkles"]]);
    expect(icons("Use $review-pr")).toEqual([["review-pr", "sparkles"]]);
  });

  it("keeps inline $ references outside slash commands", () => {
    expect(spans("Use $review-pr and $technical_documentation: now")).toEqual([
      ["$review-pr", "Review PR"],
      ["$technical_documentation", "Technical Docs"],
    ]);
    // Mid-sentence slash tokens are prose, while $ references still resolve.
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
      ["/review-pr", "Review PR", "sparkles"],
    ]);
    expect(transcriptSkillReferences("  /skill review_pr fix", commands)).toEqual([
      ["/skill review_pr", "Review PR", "sparkles"],
    ]);
    expect(transcriptSkillReferences("Use $review-pr", commands)).toEqual([
      ["$review-pr", "Review PR", "sparkles"],
    ]);
    expect(transcriptSkillReferences("/new $review-pr", commands)).toEqual([
      ["/new", "/new", "terminal"],
    ]);
    // The sent pill carries the same glyph the slash menu row shows.
    expect(transcriptSkillReferences("/steer now", commands)).toEqual([
      ["/steer", "/steer", "send"],
    ]);
    expect(transcriptSkillReferences("/review-pr", undefined)).toBeUndefined();
  });
});
