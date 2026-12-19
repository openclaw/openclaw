import fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { ensureMemoryIndexSchema } from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { useAutoCleanupTempDirTracker } from "openclaw/plugin-sdk/test-env";
import { afterEach, describe, expect, it, type TestContext, vi } from "vitest";
import { bm25RankToScore } from "./keyword-query.js";
import { bindKeywordSearch } from "./manager-keyword-fixture.test-support.js";
import { insertKeywordFixture } from "./manager-search.test-support.js";
import { hasTrigramTokenizerForTests } from "./unicode-query.test-support.js";

type Tokenizer = "unicode61" | "trigram";
type Document = { id: string; text: string; source?: "memory" | "sessions" };

const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const hasTrigram = hasTrigramTokenizerForTests();

function skipUnsupportedTokenizer(tokenizer: Tokenizer, context: TestContext) {
  if (tokenizer === "trigram" && !hasTrigram) {
    context.skip("SQLite does not provide the optional trigram tokenizer");
  }
}

function openIndex(ftsTokenizer: Tokenizer, documents: Document[], databasePath = ":memory:") {
  let db = new DatabaseSync(databasePath);
  try {
    const schema = ensureMemoryIndexSchema({
      db,
      cacheEnabled: false,
      ftsEnabled: true,
      ftsTokenizer,
    });
    expect(schema.ftsAvailable).toBe(true);
    for (const document of documents) {
      insertKeywordFixture(db, {
        ...document,
        path: `memory/${document.id}.md`,
        model: "fts-only",
        endLine: 1,
      });
    }
    if (databasePath !== ":memory:") {
      db.close();
      db = new DatabaseSync(databasePath, { readOnly: true });
    }
    return { db, search: bindKeywordSearch(db, ftsTokenizer), [Symbol.dispose]: () => db.close() };
  } catch (error) {
    db.close();
    throw error;
  }
}

const tokenizers = ["unicode61", "trigram"] as const;
const forms = ["NFC", "NFD"] as const;

describe("memory keyword query Unicode forms", () => {
  it.for(tokenizers)(
    "reads a reopened existing %s index without rewriting it",
    async (tokenizer, context) => {
      skipUnsupportedTokenizer(tokenizer, context);
      const databasePath = join(tempDirs.make("openclaw-memory-existing-index-"), "index.sqlite");
      const documents = [
        { id: "latin", text: "München weather" },
        { id: "korean", text: "한국어 weather".normalize("NFD") },
        { id: "control", text: "quartz handbook" },
      ];
      using index = openIndex(tokenizer, documents, databasePath);
      const { search } = index;
      const originalBytes = fs.readFileSync(databasePath);
      for (const { query, expected } of [
        { query: "München".normalize("NFD"), expected: "latin" },
        { query: "한국어", expected: "korean" },
        { query: "quartz", expected: "control" },
      ]) {
        const ids = (await search(query)).map((hit) => hit.id);
        expect(ids).toEqual([expected]);
      }
      expect(await search("unrecordedword")).toEqual([]);
      expect(fs.readFileSync(databasePath)).toEqual(originalBytes);
    },
  );

  it.for(
    tokenizers.flatMap((tokenizer) =>
      ["München", "ǽ", "ộ", "café東京", "한국어", "Μαΐου", "\u{11315}\u{1134b}"].flatMap((word) =>
        forms.map((stored) => ({ tokenizer, word, stored })),
      ),
    ),
  )(
    "matches $stored $word text with either query form using $tokenizer",
    async ({ tokenizer, word, stored }, context) => {
      skipUnsupportedTokenizer(tokenizer, context);
      const text = `${word} weather`.normalize(stored);
      using index = openIndex(tokenizer, [
        { id: "city", text },
        { id: "control", text: "quartz handbook" },
      ]);
      const { search } = index;
      for (const query of forms) {
        expect((await search(word.normalize(query))).map((hit) => hit.id)).toEqual(["city"]);
      }
    },
  );

  it("recalls a Unicode compatibility alias with unicode61", async () => {
    using index = openIndex("unicode61", [{ id: "cjk", text: "豈 weather" }]);
    const { search } = index;
    expect((await search("豈")).map((hit) => hit.id)).toEqual(["cjk"]);
  });

  it.for(["re\u0340sume\u0301", "re\u0341sume\u0301", "mu\u0344nchen"])(
    "retains canonical alternatives for separator mark query %s",
    async (query) => {
      using index = openIndex("unicode61", [
        { id: "canonical", text: query.normalize("NFC") },
        { id: "control", text: "quartz handbook" },
      ]);
      const { search } = index;
      expect((await search(query)).map((hit) => hit.id)).toEqual(["canonical"]);
    },
  );

  it.for(tokenizers)(
    "does not broaden canonical Latin terms to separator variants with %s",
    async (tokenizer, context) => {
      skipUnsupportedTokenizer(tokenizer, context);
      using index = openIndex(tokenizer, [
        { id: "canonical", text: "München weather".normalize("NFD") },
        { id: "space", text: "Mu nchen weather" },
        { id: "hyphen", text: "Mu-nchen weather" },
      ]);
      const { search } = index;
      for (const form of forms) {
        expect((await search("München".normalize(form))).map((hit) => hit.id)).toEqual([
          "canonical",
        ]);
      }
    },
  );

  it.for(tokenizers)(
    "keeps AND semantics for mixed-form words with %s",
    async (tokenizer, context) => {
      skipUnsupportedTokenizer(tokenizer, context);
      using index = openIndex(tokenizer, [
        { id: "both", text: `München ${"caféteria".normalize("NFD")}` },
        { id: "city", text: "München weather" },
        { id: "lunch", text: "caféteria handbook" },
      ]);
      const { search } = index;
      for (const form of forms) {
        expect((await search("München caféteria".normalize(form))).map((hit) => hit.id)).toEqual([
          "both",
        ]);
      }
      expect(await search("München unrecordedword")).toEqual([]);
    },
  );

  it.skipIf(!hasTrigram)("keeps short canonical trigram terms in substring fallback", async () => {
    using index = openIndex("trigram", [
      { id: "accented", text: "fé noir".normalize("NFD") },
      { id: "plain", text: "fe noir" },
    ]);
    const { search } = index;
    for (const form of forms) {
      const hits = await search("fé".normalize(form));
      expect(hits.map((hit) => hit.id)).toEqual(["accented"]);
      expect(hits[0]?.textScore).toBe(0);
      expect((await search("fé noir".normalize(form))).map((hit) => hit.id)).toEqual(["accented"]);
    }
    expect(await search("\u0308 !!!")).toEqual([]);
  });

  it.for(tokenizers)(
    "preserves scoped ranked limits for canonical %s queries",
    async (tokenizer, context) => {
      skipUnsupportedTokenizer(tokenizer, context);
      const documents: Document[] = Array.from({ length: 64 }, (_, i) => ({
        id: `item-${i}`,
        text: "München weather".normalize(i % 3 === 0 ? "NFD" : "NFC"),
        source: i % 2 === 0 ? "memory" : "sessions",
      }));
      using index = openIndex(tokenizer, documents);
      const { search, db } = index;
      let examined = 0;
      db.function("observe_candidate", () => {
        examined++;
        return 1;
      });
      const hits = await search("München".normalize("NFD"), {
        limit: 3,
        sourceFilter: {
          sql: " AND source = ? AND observe_candidate() = 1",
          params: ["sessions"],
        },
      });
      expect(hits).toHaveLength(3);
      expect(new Set(hits.map((hit) => hit.id)).size).toBe(3);
      expect(hits.every((hit) => hit.source === "sessions")).toBe(true);
      expect(examined).toBeLessThanOrEqual(6);
      expect(await search("München", { limit: 0 })).toEqual([]);
    },
  );

  it.for([
    { tokenizer: "unicode61" as const, word: "München" },
    { tokenizer: "unicode61" as const, word: "café東京" },
    { tokenizer: "unicode61" as const, word: "caféǽ" },
    { tokenizer: "unicode61" as const, word: "Kelvin" },
    { tokenizer: "unicode61" as const, word: "Ωmega" },
    { tokenizer: "unicode61" as const, word: "α\u0301\u0323" },
    { tokenizer: "unicode61" as const, word: "re\u0343sume" },
    { tokenizer: "unicode61" as const, word: "re\u0343\u0343sume" },
    { tokenizer: "trigram" as const, word: "München" },
    { tokenizer: "trigram" as const, word: "Kelvin" },
    { tokenizer: "trigram" as const, word: "Ωmega" },
  ])(
    "does not double-count canonical $tokenizer $word phrases",
    async ({ tokenizer, word }, context) => {
      skipUnsupportedTokenizer(tokenizer, context);
      using index = openIndex(tokenizer, [
        { id: "city", text: `${word} weather`.normalize("NFD") },
        { id: "control", text: "quartz handbook" },
      ]);
      const { search, db } = index;
      const literal = db
        .prepare(
          "SELECT bm25(memory_index_chunks_fts) AS rank FROM memory_index_chunks_fts WHERE memory_index_chunks_fts MATCH ?",
        )
        .get(`"${word.normalize("NFD")}"`) as { rank: number };
      for (const query of new Set([word, word.normalize("NFD")])) {
        const canonical = await search(query);
        expect(canonical.map((hit) => hit.id)).toEqual(["city"]);
        expect(canonical[0]?.textScore).toBe(bm25RankToScore(literal.rank));
        expect(await search(`${query} ${query}`)).toEqual(canonical);
      }
    },
  );

  it("preserves whole Unicode words in MATCH-error fallback", async () => {
    using index = openIndex("unicode61", [
      { id: "city", text: "München weather" },
      { id: "split", text: "Mu nchen weather" },
    ]);
    const { search, db } = index;
    const prepare = vi.spyOn(db, "prepare").mockImplementationOnce(() => {
      throw new Error("FTS5 MATCH failed");
    });
    try {
      const hits = await search("München".normalize("NFD"));
      expect(hits.map((hit) => hit.id)).toEqual(["city"]);
      expect(hits[0]?.textScore).toBe(0);
    } finally {
      prepare.mockRestore();
    }
  });
});
