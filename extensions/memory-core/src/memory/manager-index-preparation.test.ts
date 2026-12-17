import { createHash } from "node:crypto";
import { serialize } from "node:v8";
import { estimateStringChars } from "openclaw/plugin-sdk/text-utility-runtime";
import { describe, expect, it } from "vitest";
import {
  prepareMemoryIndexChunks,
  type MemoryIndexPreparationInput,
} from "./manager-index-preparation.js";

const prepare = (content: string, overrides: Partial<MemoryIndexPreparationInput> = {}) =>
  prepareMemoryIndexChunks({
    entry: { path: "MEMORY.md", mtimeMs: 1 },
    source: "memory",
    content,
    pathClassification: { curatedRoot: true, originClass: "agent" },
    chunking: { tokens: 400, overlap: 80 },
    hardMaxInputTokens: 8192,
    ...overrides,
  });

const prepareHeading = (content: string, overlap = 0) =>
  prepare(content, {
    entry: { path: "memory/notes.md", mtimeMs: 1 },
    pathClassification: { curatedRoot: false, originClass: "agent" },
    chunking: { tokens: 8, overlap },
  });

it("retains invalid scope on an unterminated heading annotation", () => {
  const { chunks } = prepare(
    "# Private <!-- project: alpha-key\n- Global neighbor. <!-- trigger: global -->",
  );
  expect(chunks.map(({ text, projectKey }) => ({ text, projectKey }))).toEqual([
    { text: "# Private <!-- project: alpha-key", projectKey: "!invalid-project-annotation" },
    { text: "- Global neighbor.", projectKey: null },
  ]);
});

it("keeps a heading fragment's curated-entry annotations", () => {
  const { chunks } = prepare(
    "- Scoped entry. <!-- project: alpha-key -->\n  ## Private heading\n- Global neighbor. <!-- trigger: global -->",
    { chunking: { tokens: 8, overlap: 0 } },
  );
  expect(chunks).toMatchObject([
    { text: "- Scoped entry.", projectKey: "alpha-key", triggers: null },
    { text: "  ## Private heading", projectKey: "alpha-key", triggers: null },
    { text: "- Global neighbor.", projectKey: null, triggers: "global" },
  ]);
});

it.each([0, 2])("keeps an over-budget heading with its body when overlap is %s", (overlap) => {
  const content = "# Plan\nThe irrigation starts at dawn.";
  const { chunks } = prepareHeading(content, overlap);
  const hash = createHash("sha256").update(content).digest("hex");
  expect(chunks).toMatchObject([{ startLine: 1, endLine: 2, text: content, hash }]);
});

it("keeps a heading with its body after overlap clips the preceding heading", () => {
  const section = "## Quasar schedule\nSaffron opens the north gate.";
  const { chunks } = prepareHeading(`## Irrigation overview\n${section}`, 2);
  expect(chunks.find((chunk) => chunk.text.includes("Quasar"))?.text).toContain(section);
});

it("preserves a heading continuation sharing the next chunk's source line", () => {
  const { chunks } = prepareHeading(`# ${"a".repeat(32)}\nBody`);
  expect(chunks.map((chunk) => chunk.text).join("")).toBe(`# ${"a".repeat(32)}\nBody`);
});

it("keeps heading-only merges within the chunk character budget", () => {
  const headings = Array.from(
    { length: 400 },
    (_, index) => `###### 14.7.2.1.1.${index + 1} 科目名称 ${index + 1}`,
  );
  const { chunks } = prepare(headings.join("\n\n"), {
    entry: { path: "memory/syllabus.md", mtimeMs: 1 },
    pathClassification: { curatedRoot: false, originClass: "agent" },
    chunking: { tokens: 400, overlap: 80 },
    provider: { id: "openai", maxInputTokens: 8192 },
    hardMaxInputTokens: 8000,
  });

  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((chunk) => chunk.text.length <= 1600)).toBe(true);
  expect(
    chunks.every((chunk) => createHash("sha256").update(chunk.text).digest("hex") === chunk.hash),
  ).toBe(true);
  const preparedHeadings = new Set(
    chunks.flatMap((chunk) => chunk.text.split("\n")).filter((line) => line.startsWith("######")),
  );
  expect(preparedHeadings.size).toBe(headings.length);
  expect(headings.every((heading) => preparedHeadings.has(heading))).toBe(true);
});

it("keeps heading-only merges within the weighted CJK chunk budget", () => {
  const heading = "# 科科科科科科科";
  const { chunks } = prepareHeading([heading, heading, heading].join("\n"));

  expect(chunks.length).toBeGreaterThan(1);
  expect(chunks.every((chunk) => estimateStringChars(chunk.text) <= 32)).toBe(true);
  expect(chunks.flatMap((chunk) => chunk.text.split("\n"))).toEqual([heading, heading, heading]);
});

it.each(["memory", "sessions"] as const)("preserves a final heading for %s", (source) => {
  const { chunks } = prepare("## Unfinished", { source });
  expect(chunks.map((chunk) => chunk.text)).toEqual(["## Unfinished"]);
});

it.each([undefined, { id: "test", maxInputTokens: 4096 }])(
  "transfers plain text once, including provider-limited fragments (%j)",
  (provider) => {
    const content = "a".repeat(64 * 1024);
    const prepared = prepare(content, {
      entry: { path: "sessions/large.jsonl", mtimeMs: 1 },
      source: "sessions",
      pathClassification: { curatedRoot: false, originClass: "agent" },
      chunking: { tokens: 20_000, overlap: 0 },
      provider,
    });

    expect(prepared.chunks.map((chunk) => chunk.text).join("")).toBe(content);
    expect(serialize(prepared).byteLength).toBeLessThan(80 * 1024);
  },
);

describe("managed dreaming ranges at the indexing boundary", () => {
  const NOTE = [
    "# 2026-10-14",
    "Met with Sam about the launch plan.",
    "<!-- openclaw:dreaming:light:start -->",
    "Dream scratch: a lighthouse made of invoices.",
    "<!-- openclaw:dreaming:light:end -->",
    "Booked the venue for Friday.",
  ].join("\n");

  it("excludes fenced dreaming content and keeps original line numbers", () => {
    const { chunks } = prepareMemoryIndexChunks({
      entry: { path: "memory/2026-10-14.md", mtimeMs: 1 },
      source: "memory",
      content: NOTE,
      pathClassification: { curatedRoot: false, originClass: "agent" },
      chunking: { tokens: 400, overlap: 80 },
      hardMaxInputTokens: 8192,
    });
    const allText = chunks.map((chunk) => chunk.text).join("\n");
    expect(allText).toContain("Met with Sam about the launch plan.");
    expect(allText).toContain("Booked the venue for Friday.");
    expect(allText).not.toContain("lighthouse");
    expect(allText).not.toContain("openclaw:dreaming");
    const booked = chunks.find((chunk) => chunk.text.includes("Booked the venue"));
    expect(booked?.endLine).toBe(6);
  });

  it("does not take recall metadata from annotations inside a dreaming fence", () => {
    const { chunks } = prepareMemoryIndexChunks({
      entry: { path: "MEMORY.md", mtimeMs: 1 },
      source: "memory",
      content: [
        "# 2026-10-14",
        "Met with Sam about the launch plan. <!-- trigger: launch -->",
        "<!-- openclaw:dreaming:light:start -->",
        "Dream scratch. <!-- importance: 9 --> <!-- trigger: scratchword -->",
        "<!-- openclaw:dreaming:light:end -->",
        "Booked the venue for Friday.",
      ].join("\n"),
      pathClassification: { curatedRoot: true, originClass: "agent" },
      chunking: { tokens: 400, overlap: 80 },
      hardMaxInputTokens: 8192,
    });
    expect(chunks.length).toBe(1);
    expect(chunks[0]?.importance).toBeNull();
    expect(chunks[0]?.triggers).toBe("launch");
    expect(chunks[0]?.text).not.toContain("scratchword");
  });

  it("produces no chunks for a note that is only a dreaming fence", () => {
    const { chunks } = prepareMemoryIndexChunks({
      entry: { path: "memory/2026-10-14.md", mtimeMs: 1 },
      source: "memory",
      content: [
        "<!-- openclaw:dreaming:rem:start -->",
        "Dream scratch only.",
        "<!-- openclaw:dreaming:rem:end -->",
      ].join("\n"),
      pathClassification: { curatedRoot: false, originClass: "agent" },
      chunking: { tokens: 400, overlap: 80 },
      hardMaxInputTokens: 8192,
    });
    expect(chunks).toEqual([]);
  });
});
