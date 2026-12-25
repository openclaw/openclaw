import type { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { searchKeywordWithFallback } from "./manager-search-keyword.js";
import { createMemorySearchDb, insertKeywordFixture } from "./manager-search.test-support.js";

const OPTIONS = {
  ftsTokenizer: "unicode61" as const,
  limit: 10,
  snippetMaxChars: 200,
  sourceFilter: { sql: "", params: [] },
  boostFallbackRanking: true,
};

function search(db: DatabaseSync, query: string, ranking?: { legacyKeywordFallback?: boolean }) {
  return searchKeywordWithFallback({
    db,
    body: { ...OPTIONS, query, ftsTable: "memory_index_chunks_fts" },
    path: { ...OPTIONS, query, pathFtsTable: "memory_index_paths_fts" },
    ...(ranking ? { ranking } : {}),
  });
}

function seed() {
  const { db, schema } = createMemorySearchDb();
  if (!schema.ftsAvailable) {
    db.close();
    return undefined;
  }
  insertKeywordFixture(db, {
    id: "quad",
    path: "memory/hosts/quad.md",
    text: "quad handles the primary build queue and runner dispatch",
  });
  insertKeywordFixture(db, {
    id: "hydra",
    path: "memory/hosts/hydra.md",
    text: "hydra handles the secondary build queue",
  });
  return db;
}

describe("lexical-priority keyword fallback", () => {
  it("does not add per-term probes under current semantics", async () => {
    const db = seed();
    if (!db) {
      return;
    }
    try {
      // Natural-language query: strict body returns rows for every term only.
      const result = await search(db, "what does quad do?");
      const strictIds = result.body.rows.map((row) => row.id);
      expect(strictIds).not.toContain("hydra");
      const current = await search(db, "what does quad do?", {});
      expect(current.body.rows.map((row) => row.id).toSorted()).toEqual(strictIds.toSorted());
    } finally {
      db.close();
    }
  });

  it("adds per-term probes when the non-exact pool is thin", async () => {
    const db = seed();
    if (!db) {
      return;
    }
    try {
      const result = await search(db, "quad hydra", { legacyKeywordFallback: true });
      const ids = result.body.rows.map((row) => row.id);
      expect(ids).toContain("quad");
      expect(ids).toContain("hydra");
    } finally {
      db.close();
    }
  });

  it("routes fallback-boost matchers and exact-path routing to the original query", async () => {
    const db = seed();
    if (!db) {
      return;
    }
    try {
      // Probe "quad" is per-term; original query still drives exact-path
      // specificity and the boost matchers, so the per-term body row keeps
      // the original query's ranking semantics.
      const result = await search(db, "what does quad do?", {
        legacyKeywordFallback: true,
      });
      const quad = result.body.rows.find((row) => row.id === "quad");
      expect(quad).toBeDefined();
      expect(quad?.textScore).toBeGreaterThan(0);
      // The body probe used the original query as rankingQuery. For the
      // fixture text, the original tokens overlap 1/4 query terms and 1/9
      // unique text tokens; only "quad" occurs in the path; the text length
      // term is capped at 0.18. Assert the exact 168651 headroom-preserving
      // formula so removing the boost fails this test.
      const lexicalBoost = 0.25 * 0.45 + (1 / 9) * 0.2 + 0.18 + 0.18;
      const expectedScore = (quad!.textScore + lexicalBoost) / (1 + lexicalBoost);
      expect(quad!.score).toBeCloseTo(expectedScore, 12);
      expect(quad!.score).toBeGreaterThan(quad!.textScore);
      // Path exact-path routing uses the original query, not a probe term.
      const exact = result.path.rows.find((row) => row.id === "quad");
      if (exact) {
        expect(exact.exactPathSpecificity).toBe(0);
      }
    } finally {
      db.close();
    }
  });

  it("keeps exact path probes on the original query's exact-path routing", async () => {
    const db = seed();
    if (!db) {
      return;
    }
    try {
      insertKeywordFixture(db, {
        id: "project",
        path: "memory/projects/quad.md",
        text: "unrelated body",
      });
      const result = await search(db, "quad", { legacyKeywordFallback: true });
      // "quad" original query matches the basename stem of memory/hosts/quad.md
      // and memory/projects/quad.md -> specificity 1.
      const host = result.path.rows.find((row) => row.id === "quad");
      expect(host?.exactPathSpecificity).toBe(1);
    } finally {
      db.close();
    }
  });
});
