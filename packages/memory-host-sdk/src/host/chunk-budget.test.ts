import { describe, expect, it } from "vitest";
import { chunkMarkdown } from "./markdown-chunks.js";

// Independent weights for the generated alphabet: common/rare/supplementary CJK
// cost 1/3/4 tokens; ASCII and emoji retain their UTF-16 width.
function weightedSize(text: string): number {
  const weights: Record<string, number> = { 中: 4, 㐀: 12, 𠀀: 16 };
  return Array.from(text).reduce(
    (size, character) => size + (weights[character] ?? character.length),
    0,
  );
}

function* documents() {
  for (const tokens of [1, 8, 9, 31, 400]) {
    const budget = Math.max(32, tokens * 4);
    for (const alphabet of ["a", "中", "㐀", "𠀀", "🌸", "a中㐀𠀀🌸"]) {
      for (const size of [budget - 1, budget, budget * 2 + 1]) {
        const text = alphabet.repeat(Math.ceil(size / weightedSize(alphabet)));
        yield { tokens, budget, alphabet, size, text };
      }
    }
  }
}

describe("weighted memory chunk budgets", () => {
  it("preserves heading text and source line spans across weighted splits", () => {
    const seed = 0x306722;
    let state = seed;
    const pick = (count: number) => {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return (state >>> 0) % count;
    };
    const subjects = ["项目进度", "设计评审", "测试计划", "发布说明"];
    const suffixes = [" A", " B2", " (QA)", " v2"];

    for (let sample = 0; sample < 24; sample += 1) {
      const tokens = 8 + pick(6);
      const count = 3 + pick(4);
      const longHeading = pick(count);
      const lines = Array.from({ length: count }, (_, index) => {
        const prefix = "#".repeat(1 + pick(6)) + " ";
        const length =
          index === longHeading ? tokens * 4 - prefix.length + pick(5) - 2 : 2 + pick(6);
        const subject = Array.from({ length: Math.ceil(length / 4) }, () =>
          subjects.at(pick(subjects.length)),
        ).join("");
        return prefix + subject.slice(0, length) + suffixes.at(pick(suffixes.length));
      });
      const content = lines.join("\n");
      const chunks = chunkMarkdown(content, { tokens, overlap: 0 });

      const reconstructed: string[] = [];
      let lastEnd = 0;
      for (const { text, startLine, endLine } of chunks) {
        const context = JSON.stringify({ seed, sample, tokens, content, text, startLine, endLine });
        const parts = text.split("\n");
        expect(startLine, context).toBeGreaterThanOrEqual(1);
        expect([lastEnd, lastEnd + 1], context).toContain(startLine);
        expect(parts, context).toHaveLength(endLine - startLine + 1);
        for (const [offset, line] of parts.entries()) {
          const index = startLine + offset - 1;
          reconstructed[index] = (reconstructed[index] ?? "") + line;
        }
        lastEnd = endLine;
      }
      expect(reconstructed, JSON.stringify({ seed, sample, tokens, content })).toEqual(lines);
    }
  });

  it("preserves generated single lines within their weighted budget without overlap", () => {
    for (const { text, tokens, budget, alphabet, size } of documents()) {
      const context = JSON.stringify({ budget, alphabet, size });
      const chunks = chunkMarkdown(text, { tokens, overlap: 0 });

      expect(chunks.map((chunk) => chunk.text).join(""), context).toBe(text);
      expect(chunks.length, context).toBeGreaterThan(0);
      for (const chunk of chunks) {
        expect(weightedSize(chunk.text), context).toBeLessThanOrEqual(budget);
        expect(chunk.text.isWellFormed(), context).toBe(true);
        expect([chunk.startLine, chunk.endLine], context).toEqual([1, 1]);
      }
    }
  });

  it("keeps generated overlap and incoming lines within one weighted budget", () => {
    // Overlap and the next line share the budget accepted by the embedding provider.
    for (const { text, tokens, budget, alphabet, size } of documents()) {
      const lines = ["intro", text, "", alphabet.repeat(3), text, "outro"];
      for (const overlap of new Set([0, 1, tokens - 1, tokens, tokens + 1, tokens * 2])) {
        const context = JSON.stringify({ budget, overlap, alphabet, size });
        const chunks = chunkMarkdown(lines.join("\n"), { tokens, overlap });

        expect(chunks.length, context).toBeGreaterThan(1);
        expect(chunks[0]?.text.startsWith("intro"), context).toBe(true);
        expect(chunks.at(-1)?.text.endsWith("outro"), context).toBe(true);
        for (const chunk of chunks) {
          expect(weightedSize(chunk.text), context).toBeLessThanOrEqual(budget);
          expect(chunk.text.isWellFormed(), context).toBe(true);
          expect(chunk.startLine, context).toBeGreaterThanOrEqual(1);
          expect(chunk.endLine, context).toBeGreaterThanOrEqual(chunk.startLine);
          expect(chunk.endLine, context).toBeLessThanOrEqual(lines.length);
        }
      }
    }
  });
});
