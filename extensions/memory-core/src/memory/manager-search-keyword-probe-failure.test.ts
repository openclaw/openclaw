import { describe, expect, it, vi } from "vitest";

const failingQueries = new Set<string>();

vi.mock("./manager-search.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./manager-search.js")>();
  return {
    ...actual,
    searchKeyword: async (params: Parameters<typeof actual.searchKeyword>[0]) => {
      if (failingQueries.has(params.query)) {
        throw new Error("simulated per-term probe failure");
      }
      return actual.searchKeyword(params);
    },
  };
});

import { searchKeywordWithFallback } from "./manager-search-keyword.js";
import { createMemorySearchDb, insertKeywordFixture } from "./manager-search.test-support.js";

const OPTIONS = {
  ftsTokenizer: "unicode61" as const,
  limit: 10,
  snippetMaxChars: 200,
  sourceFilter: { sql: "", params: [] },
  boostFallbackRanking: true,
};

function search(db: Parameters<typeof searchKeywordWithFallback>[0]["db"], query: string) {
  return searchKeywordWithFallback({
    db,
    body: { ...OPTIONS, query, ftsTable: "memory_index_chunks_fts" },
    path: { ...OPTIONS, query, pathFtsTable: "memory_index_paths_fts" },
    ranking: { legacyKeywordFallback: true },
  });
}

describe("lexical-priority supplemental probe failure", () => {
  it("keeps the strict match and sibling probes when one probe fails", async () => {
    const { db, schema } = createMemorySearchDb();
    if (!schema.ftsAvailable) {
      db.close();
      return;
    }
    try {
      // Strict query result, plus a note only the surviving `quad` probe finds.
      insertKeywordFixture(db, {
        id: "strict",
        path: "memory/notes/strict.md",
        text: "what does quad hydra drains cover",
      });
      insertKeywordFixture(db, {
        id: "quadonly",
        path: "memory/notes/quadonly.md",
        text: "quad covers the queue",
      });
      failingQueries.add("drains");

      const result = await search(db, "what does quad hydra drains");
      const ids = result.body.rows.map((row) => row.id);

      // The failed supplemental probe must not discard the strict match...
      expect(result.body.error).toBeUndefined();
      expect(ids).toContain("strict");
      // ...nor the rows that a sibling probe produced.
      expect(ids).toContain("quadonly");
      // The failure is still reported, separately from the primary queries.
      expect(result.supplemental?.errors.join(" ")).toContain("simulated per-term probe failure");
    } finally {
      failingQueries.clear();
      db.close();
    }
  });
});
