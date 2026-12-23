import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createKeywordSearch } from "./manager-keyword-fixture.test-support.js";
import { searchKeywordWithFallback } from "./manager-search-keyword.js";
import { createMemorySearchDb, insertKeywordFixture } from "./manager-search.test-support.js";
import { applyTemporalDecayToHybridResults } from "./temporal-decay.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function searchBodyAndPath(db: DatabaseSync, query: string, ftsTokenizer: "unicode61" | "trigram") {
  const options = {
    query,
    ftsTokenizer,
    limit: 10,
    snippetMaxChars: 200,
    sourceFilter: { sql: "", params: [] },
  };
  return searchKeywordWithFallback({
    db,
    body: { ...options, ftsTable: "memory_index_chunks_fts" },
    path: { ...options, pathFtsTable: "memory_index_paths_fts" },
  });
}

function supportsFts(ftsTokenizer: "unicode61" | "trigram" = "unicode61"): boolean {
  const { db, schema } = createMemorySearchDb({ ftsTokenizer });
  try {
    return schema.ftsAvailable;
  } finally {
    db.close();
  }
}

const itWithTrigramFts = supportsFts("trigram") ? it : it.skip;

itWithTrigramFts("ranks whole-word trigram hits before limiting candidates", async () => {
  const { db, search } = createKeywordSearch("trigram");
  insertKeywordFixture(db, { id: "mail", path: "MEMORY.md", text: "İşlem: Project email" });
  insertKeywordFixture(db, {
    id: "project",
    path: "MEMORY.md",
    text:
      "İş: ✈️AI project for Ukraine users filing VAT; printer network port number 9100. " +
      "Keep this setting in the device configuration when adding a workstation. Check the paper tray before sending a document. ".repeat(
        8,
      ),
  });
  insertKeywordFixture(db, {
    id: "region",
    path: "MEMORY.md",
    text: "UK US private email; Support network ticket number 123",
  });

  for (let index = 0; index < 8; index++) {
    insertKeywordFixture(db, {
      id: `other-${index}`,
      path: "MEMORY.md",
      text: "The supplier confirmed delivery for the morning route.",
    });
  }
  const first = async (query: string, matchAny = false) =>
    (await search(query, { limit: 1, boostFallbackRanking: true, matchAny })).toSorted(
      (left, right) => (right.orderingScore ?? right.score) - (left.orderingScore ?? left.score),
    )[0]?.id;
  for (const query of ["port", "port number", "network port number"]) {
    expect(await first(query)).toBe("project");
  }
  expect(await first("xy port number", true)).toBe("project");
  for (const query of ["VAT", "AI project"]) {
    expect(
      (await search(query, { limit: 1, boostFallbackRanking: true })).map((hit) => hit.id),
    ).toEqual(["project"]);
  }
  expect(await first("AI")).toBe("project");
  expect(await first("İş")).toBe("project");
  expect(await first("AI ai Ai UK US")).toBe("region");
});

itWithTrigramFts("preserves strict whole-word selection with short CJK terms", async () => {
  const { db, search } = createKeywordSearch("trigram");
  insertKeywordFixture(db, {
    id: "whole",
    path: "memory/answer.md",
    text: "port 退款 " + "other ".repeat(100),
  });
  insertKeywordFixture(db, {
    id: "embedded",
    path: "memory/paragraph.md",
    text: "port 客户退款申请已经处理。",
  });
  const results = await search("port 退款", { limit: 1, boostFallbackRanking: true });
  expect(results.map((entry) => entry.id)).toEqual(["whole"]);
});

itWithTrigramFts("keeps substring backfill outside both retained MATCH pools", async () => {
  const { db, search } = createKeywordSearch("trigram");
  for (const row of [
    { id: "native", path: "memory/ticket.md", text: "Support 退款" },
    { id: "preferred-a", path: "memory/a.md", text: "port number " + "other ".repeat(100) },
    { id: "preferred-b", path: "memory/b.md", text: "port number " + "other ".repeat(100) },
    { id: "refund", path: "memory/port-退款.md", text: "退款" },
  ]) {
    insertKeywordFixture(db, row);
  }
  const results = await search("退款 port number", {
    limit: 1,
    boostFallbackRanking: true,
    matchAny: true,
  });
  expect(
    results.map((entry) => (entry.id.startsWith("preferred") ? "literal" : entry.id)).toSorted(),
  ).toEqual(["literal", "native", "refund"]);
  expect(results.find((entry) => entry.id === "refund")?.textScore).toBe(0);
  expect(results.find((entry) => entry.id === "native")?.textScore).toBeGreaterThan(0);
});

itWithTrigramFts.each([1, 2])(
  "keeps exact-file passages alongside %i ordinary candidates",
  async (limit) => {
    const { db, search } = createKeywordSearch("trigram");
    for (const row of [
      { id: "intro", path: "memory/port.md", text: "Unrelated introduction." },
      { id: "passage", path: "memory/port.md", text: "Support backup", startLine: 30 },
      ...(limit === 2 ? [{ id: "partial", path: "memory/plain.md", text: "Support" }] : []),
      { id: "literal", path: "memory/device.md", text: "port " + "other ".repeat(80) },
    ]) {
      insertKeywordFixture(db, row);
    }
    const options = { boostFallbackRanking: true };
    const all = await search("port", options);
    const limited = await search("port", { ...options, limit });
    expect(limited.map((row) => row.id).toSorted()).toEqual(
      limit === 1 ? ["literal", "passage"] : ["literal", "partial", "passage"],
    );
    expect(limited.find((row) => row.id === "passage")).toEqual(
      all.find((row) => row.id === "passage"),
    );
    expect(limited.find((row) => row.id === "passage")).toMatchObject({
      startLine: 30,
      snippet: "Support backup",
    });
  },
);

itWithTrigramFts.each([
  { query: "AI UK port", prefix: "UK port ", substringScored: false },
  { query: "AI 退款 port", prefix: "退款 port ", substringScored: true },
  { query: "AI 退款 port number", prefix: "port number ", substringScored: false },
])(
  "preserves scores when candidates move branches for $query",
  async ({ query, prefix, substringScored }) => {
    const { db, search } = createKeywordSearch("trigram");
    for (const row of [
      { id: "a", path: "memory/a.md", text: prefix + "other ".repeat(160) },
      { id: "b", path: "memory/b.md", text: "port ".repeat(20) },
      {
        id: "c",
        path: "memory/ai-port-note.md",
        text: "AI Support Support Support Support. Renumbering.",
      },
    ]) {
      insertKeywordFixture(db, row);
    }
    const options = { matchAny: true, boostFallbackRanking: true };
    const uncapped = (await search(query, { ...options, limit: 3 })).find((hit) => hit.id === "c");
    expect(uncapped?.textScore).toBeGreaterThan(0);
    const limited = await search(query, { ...options, limit: 2 });
    expect(limited.map((hit) => hit.id).toSorted()).toEqual(["a", "b", "c"]);
    expect(limited.find((hit) => hit.id === "c")).toEqual(uncapped);
    const promoted = limited.find((hit) => hit.id === "a");
    if (substringScored) {
      expect(promoted?.textScore).toBe(0);
    } else {
      expect(promoted?.textScore).toBeGreaterThan(0);
    }
  },
);

itWithTrigramFts(
  "keeps whole-word matches from both branches when any-word searches fill the candidates",
  async () => {
    const { db } = createMemorySearchDb({ ftsTokenizer: "trigram" });
    try {
      const fixtures: Array<[id: string, text: string]> = [
        ["zh-worms", "客户话啲蛋有虫，已經安排退款。"],
        ["en-worms", "Customer found worms in the eggs, refund arranged."],
        ["short-note", "AI"],
        ["partial-note", "Support"],
        ["zh-prose", "客户退款申请已经处理，商品问题已经解决。"],
        ["zh-spaced", "退款申请 商品问题"],
        ...Array.from({ length: 8 }, (_, index): [string, string] => [
          `other-${index}`,
          `The supplier confirmed delivery ${index} for the morning route.`,
        ]),
      ];
      for (const [id, text] of fixtures) {
        insertKeywordFixture(db, { id, path: `memory/${id}.md`, text });
      }
      const search = async (query: string, limit: number) => {
        const options = {
          query,
          ftsTokenizer: "trigram" as const,
          limit,
          snippetMaxChars: 200,
          sourceFilter: { sql: "", params: [] },
        };
        const { body } = await searchKeywordWithFallback({
          db,
          body: { ...options, ftsTable: "memory_index_chunks_fts", boostFallbackRanking: true },
          path: { ...options, pathFtsTable: "memory_index_paths_fts" },
        });
        expect(body.error).toBeUndefined();
        expect(body.rows.length).toBeLessThanOrEqual(3 * limit);
        expect(new Set(body.rows.map((row) => row.id)).size).toBe(body.rows.length);
        return body.rows.toSorted((left, right) => right.score - left.score);
      };

      for (const limit of [20, 4]) {
        expect((await search("有虫 退款 supplier", limit))[0]?.id).toBe("zh-worms");
        expect((await search("worms refund supplier", limit))[0]?.id).toBe("en-worms");
      }
      expect((await search("AI port", 1)).map((hit) => hit.id).toSorted()).toEqual([
        "partial-note",
        "short-note",
      ]);
      expect((await search("有虫 退款 eggs", 1)).map((hit) => hit.id)).toEqual([
        "zh-worms",
        "en-worms",
      ]);
      expect((await search("有虫 退款", 4)).map((hit) => hit.id)).toEqual(["zh-worms"]);
      const strict = await search("退款申请 商品问题", 4);
      expect(strict.map((hit) => hit.id).toSorted()).toEqual(["zh-prose", "zh-spaced"]);
      expect(strict.every((hit) => hit.score >= 0.35)).toBe(true);
    } finally {
      db.close();
    }
  },
);

itWithTrigramFts("applies fallback lexical boosts without exceeding bounded scores", async () => {
  const { db, search } = createKeywordSearch("trigram");
  const rows = [
    {
      id: "strong",
      path: "memory/project-memory-notes.md",
      text: "Project memory notes covering workspace context and retrieval behavior.",
    },
    {
      id: "weak",
      path: "memory/notes.md",
      text: "Project memory context.",
    },
  ];
  for (const row of rows) {
    insertKeywordFixture(db, { ...row, endLine: 1 });
  }
  const query = "project memory context";
  const results = await search(query, { boostFallbackRanking: true });
  expect(results.map((row) => row.id)).toEqual(["weak", "strong"]);
  const rawResults = await search(query, { boostFallbackRanking: false });

  const boostedById = new Map(results.map((row) => [row.id, row]));
  const rawById = new Map(rawResults.map((row) => [row.id, row]));
  expect(rawById.get("strong")?.textScore).toBeLessThan(rawById.get("weak")?.textScore ?? 0);
  expect(boostedById.get("strong")?.score).toBeGreaterThan(boostedById.get("weak")?.score ?? 0);
  expect(boostedById.get("strong")?.textScore).toBe(rawById.get("strong")?.textScore);
  expect(boostedById.get("weak")?.textScore).toBe(rawById.get("weak")?.textScore);
  expect(boostedById.get("strong")?.score).toBeLessThanOrEqual(1);
  expect(boostedById.get("weak")?.score).toBeLessThanOrEqual(1);
});
it("preserves unicode61 relevance differences before dated-note decay", async () => {
  const { db, search } = createKeywordSearch();
  const notes = [
    "Quartz compass calibration: coefficient 17. Quartz compass calibration was completed, verified and approved. Record the quartz compass calibration coefficient 17 for future measurements.",
    "We discussed quartz compass calibration in planning. The next meeting will schedule a demonstration; no coefficient or measurement was recorded.",
    "The garden committee reviewed watering schedules, planted new herbs and replaced several flower pots. Volunteers will meet on Saturday to organize tools and prepare fresh soil for the spring beds.",
    "Dinner planning covered a vegetable soup, fresh bread and a fruit dessert. We compared grocery prices and agreed to prepare the meal together after shopping on Friday afternoon.",
    "The walking group selected a route through the forest and checked the weather forecast. Everyone will bring drinking water, comfortable boots and a jacket for the afternoon outing.",
  ];
  for (const [index, text] of notes.entries()) {
    insertKeywordFixture(db, {
      id: String(index),
      path: `memory/2026-10-${index === 0 ? "05" : "06"}-note-${index}.md`,
      text: `user: ${text}`,
    });
  }
  const query = "quartz compass calibration";
  const raw = await search(query);
  const boosted = await search(query, {
    boostFallbackRanking: true,
  });
  await expect(
    search(`quartz quartz ${query}`, {
      boostFallbackRanking: true,
    }),
  ).resolves.toEqual(boosted);
  expect(boosted.map((row) => row.id)).toEqual(["0", "1"]);
  expect(boosted.map((row) => row.textScore)).toEqual(raw.map((row) => row.textScore));
  for (const row of boosted) {
    expect(row.score).toBeGreaterThan(row.textScore);
    expect(row.score).toBeLessThan(1);
  }
  expect(boosted[0]!.score).toBeGreaterThan(boosted[1]!.score);

  const decayed = await applyTemporalDecayToHybridResults({
    results: boosted,
    temporalDecay: { enabled: true, halfLifeDays: 30 },
    nowMs: Date.UTC(2026, 9, 6),
  });
  expect(decayed[0]!.score).toBeLessThan(boosted[0]!.score);
  expect(decayed[0]!.score).toBeGreaterThan(decayed[1]!.score);
});
const itWithFts = supportsFts() ? it : it.skip;

itWithFts("returns FTS hits indexed under a different embedding model", async () => {
  const { db, search } = createKeywordSearch();
  for (const [id, model] of [
    ["clyde-old", "bge-m3"],
    ["clyde-new", "nomic-embed-text"],
  ] as const) {
    insertKeywordFixture(db, {
      text: "Persona notes for Clyde the assistant",
      id,
      model,
      path: "memory/persona.md",
      endLine: 3,
    });
  }
  const results = await search("Clyde");

  expect(results.map((row) => row.id).toSorted()).toEqual(["clyde-new", "clyde-old"]);
});

itWithFts("does not return orphaned old-model FTS rows without a live chunk", async () => {
  const { db, search } = createKeywordSearch();
  insertKeywordFixture(db, {
    text: "Current Clyde notes",
    id: "live-clyde",
    path: "memory/persona.md",
    model: "nomic-embed-text",
    endLine: 3,
  });
  db.prepare(
    "INSERT INTO memory_index_chunks_fts (text, id, path, source, model, start_line, end_line) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "Deleted Clyde notes from an older model",
    "orphan-clyde",
    "memory/persona.md",
    "memory",
    "bge-m3",
    1,
    3,
  );

  const results = await search("Clyde");

  expect(results.map((row) => row.id)).toEqual(["live-clyde"]);
});
it("keeps the answer inside a bounded unicode61 candidate pool", async () => {
  const { db, search } = createKeywordSearch();
  for (let index = 0; index < 202; index += 1) {
    insertKeywordFixture(db, {
      id: `note-${index}`,
      path: `memory/note-${index}.md`,
      text:
        index === 0
          ? "user: Tag v0.78.42.0 is an annotated tag object 0b1698f pointing at the release commit."
          : "user: annotated tag object hash created v0",
    });
  }
  const query = "What is the annotated tag object hash created for v0.78.42.0?";
  const options = { limit: 200, matchAny: true };
  const results = await search(query, options);
  expect(results).toHaveLength(200);
  expect(results[0]?.id).toBe("note-0");
  expect(results[0]?.textScore).toBeGreaterThan(results[1]?.textScore ?? 0);
  await expect(search(query.toUpperCase(), options)).resolves.toEqual(results);
});
it.each(["unicode61", "trigram"] as const)(
  "preserves AND precision and bounds %s retries",
  async (ftsTokenizer) => {
    const { db } = createKeywordSearch(ftsTokenizer);
    for (const row of [
      { id: "full", path: "memory/full.md", text: "alpha beta" },
      { id: "partial", path: "memory/partial.md", text: "alpha" },
      { id: "path", path: "memory/exact.md", text: "unrelated" },
      { id: "dotted", path: "memory/dotted.md", text: "i\u0307" },
    ]) {
      insertKeywordFixture(db, row);
    }
    const prepare = vi.spyOn(db, "prepare");
    const search = (query: string) => searchBodyAndPath(db, query, ftsTokenizer);
    const bodyQueries = () =>
      prepare.mock.calls.filter(([sql]) => /FROM memory_index_chunks_fts\b/.test(sql)).length;

    expect((await search("alpha beta")).body.rows.map((row) => row.id)).toEqual(["full"]);
    expect(bodyQueries()).toBe(1);
    prepare.mockClear();
    const exact = await search("exact.md");
    expect(exact.body.rows).toEqual([]);
    expect(exact.path.rows.map((row) => row.id)).toEqual(["path"]);
    expect(bodyQueries()).toBe(1);
    prepare.mockClear();
    const relaxed = await search("alpha beta missing");
    expect(relaxed.body.error).toBeUndefined();
    expect(relaxed.body.rows.map((row) => row.id).toSorted()).toEqual(["full", "partial"]);
    expect(bodyQueries()).toBe(2);
    prepare.mockClear();
    expect((await search("İ missing")).body.rows.map((row) => row.id)).toEqual(["dotted"]);
  },
);

describe("searchKeywordWithFallback statement reuse", () => {
  it.each(["unicode61", "trigram"] as const)(
    "keeps %s search statements reusable across searches on one connection",
    async (ftsTokenizer) => {
      const createDb = () => {
        const { db } = createMemorySearchDb({ ftsTokenizer });
        for (const row of [
          { id: "alpha", path: "memory/alpha-notes.md", text: "alpha beta release notes" },
          { id: "beta", path: "memory/beta.md", text: "beta rollout checklist" },
          { id: "cafe", path: "memory/café.md", text: "café opening hours" },
        ]) {
          insertKeywordFixture(db, row);
        }
        return db;
      };
      const search = (db: DatabaseSync, query: string) =>
        searchBodyAndPath(db, query, ftsTokenizer);
      const queries = ["alpha beta", "beta.md", "café"] as const;
      const db = createDb();
      try {
        const registerFunction = vi.spyOn(db, "function");
        const prepare = vi.spyOn(db, "prepare");
        const results = [];
        for (const query of queries) {
          results.push(await search(db, query));
        }
        const repeated = await search(db, queries[0]);
        const concurrent = await Promise.all(queries.map((query) => search(db, query)));

        expect
          .soft(registerFunction.mock.calls.map(([name]) => name).toSorted())
          .toEqual([
            "openclaw_memory_exact_path_specificity",
            "openclaw_memory_normalized_contains",
            "openclaw_memory_whole_words",
          ]);
        const searchSql = prepare.mock.calls
          .map(([sql]) => sql)
          .filter((sql) => /\bmemory_index_(?:chunks|paths)_fts\b/.test(sql));
        expect(searchSql.some((sql) => sql.includes("exact_paths AS"))).toBe(true);
        expect(searchSql.some((sql) => sql.includes("retained_paths AS"))).toBe(true);
        expect
          .soft(searchSql.flatMap((sql) => sql.match(/\b(?:LIMIT|LIKE) \?/g) ?? []))
          .toEqual([]);

        expect(results[1]?.path.rows.map((row) => row.id)).toContain("beta");
        expect(results[2]?.path.rows.map((row) => row.id)).toContain("cafe");
        expect(repeated).toEqual(results[0]);
        expect(concurrent).toEqual(results);
        for (const [index, query] of queries.entries()) {
          const fresh = createDb();
          try {
            expect(results[index]).toEqual(await search(fresh, query));
          } finally {
            fresh.close();
          }
        }
      } finally {
        db.close();
      }
    },
  );
});

it("shows a later passage with more distinct query terms in a long body match", async () => {
  const { db, search } = createKeywordSearch();
  const first = "inventory " + "notes ".repeat(16);
  const evidence = "Verified inventory repair with journal drained.";
  insertKeywordFixture(db, {
    id: "two-lines",
    path: "memory/log.md",
    text: first + "\n" + evidence,
  });

  const [hit] = await search("inventory repair journal drained", { snippetMaxChars: 60 });
  expect(hit).toMatchObject({ snippet: evidence, path: "memory/log.md", startLine: 1, endLine: 2 });
  const [tied] = await search("inventory", { snippetMaxChars: 60 });
  expect(tied).toMatchObject({ snippet: first.slice(0, 60) });
});

it("does not credit a query term manufactured by the snippet limit", async () => {
  const { db, search } = createKeywordSearch();
  insertKeywordFixture(db, {
    id: "different-prefix",
    path: "memory/other.md",
    text: "a repairable component\nrepair ok",
  });
  const rows = await search("repair", { snippetMaxChars: 8 });
  expect(rows.find((row) => row.id === "different-prefix")?.snippet).toBe("repair o");
});

it("uses unicode61 term folding when selecting a later excerpt", async () => {
  const { db, search } = createKeywordSearch();
  insertKeywordFixture(db, {
    id: "accent",
    path: "memory/log.md",
    text: "repair " + "parts ".repeat(12) + "\nCafé repair complete.",
  });
  const [hit] = await search("cafe repair", { snippetMaxChars: 30 });
  expect(hit).toMatchObject({ snippet: "Café repair complete." });
});

it.each([
  ["한국어 수리", "한국어 수리 완료".normalize("NFD"), "한국어 pending"],
  ["한국어 수리".normalize("NFD"), "한국어 수리 완료", "한국어 pending".normalize("NFD")],
  ["α", "α\u0301 repair", "α pending"],
  ["ά", "α repair", "ά pending"],
])(
  "keeps an equally or more relevant prefix across Unicode spellings: %s",
  async (query, first, later) => {
    const { db, search } = createKeywordSearch();
    const text = [first, "x".repeat(840), later].join("\n");
    insertKeywordFixture(db, { id: "canonical", path: "memory/log.md", text });
    const [hit] = await search(query, { snippetMaxChars: 700 });
    expect(hit).toMatchObject({ snippet: text.slice(0, 700) });
  },
);

it.each([
  ["_repair complete_", "repair complete"],
  ["repair_complete", "repair_complete"],
])("keeps stronger prefix matches separated by underscores: %s", async (prefix, query) => {
  const { db, search } = createKeywordSearch();
  const text = [prefix, "x".repeat(840), "repair pending"].join("\n");
  insertKeywordFixture(db, { id: "delimiters", path: "memory/log.md", text });
  const [hit] = await search(query, { snippetMaxChars: 700 });
  expect(hit).toMatchObject({ snippet: text.slice(0, 700) });
});

it("prefers the ordered phrase matched by a quoted identifier query", async () => {
  const { db, search } = createKeywordSearch();
  const evidence = "Finished repair_complete.";
  const text = ["complete before repair", "x".repeat(840), evidence].join("\n");
  insertKeywordFixture(db, { id: "phrase", path: "memory/log.md", text });
  const [hit] = await search("repair_complete", { snippetMaxChars: 700 });
  expect(hit).toMatchObject({ snippet: evidence });
});

it.each([
  ["repair_complete", "complete before repair", "repair_complete"],
  ["한국어 수리", "한국어 pending", "한국어 수리".normalize("NFD")],
])(
  "locates the stronger %s phrase within its original physical line",
  async (query, first, match) => {
    const { db, search } = createKeywordSearch();
    const text = `${first} ${"notes ".repeat(140)}${match}: verified.\nUnrelated next line.`;
    insertKeywordFixture(db, { id: "deep", path: "memory/log.md", text });
    const [hit] = await search(query, { snippetMaxChars: 700 });
    expect(hit).toMatchObject({
      snippet: text.slice(0, 700),
      displaySnippet: expect.stringContaining(`${match}: verified.`),
    });
    expect(hit?.displaySnippet).not.toContain("\n");
    const [tied] = await search(first.split(" ")[0]!, { snippetMaxChars: 700 });
    expect(tied).not.toHaveProperty("displaySnippet");
  },
);

it("keeps both UTF-16 window boundaries intact for a buried single-line match", async () => {
  const { db, search } = createKeywordSearch();
  const text = "x".repeat(720) + "😀" + " ".repeat(79) + "repair " + ".".repeat(612) + "😺tail";
  insertKeywordFixture(db, { id: "astral", path: "memory/log.md", text });
  const [hit] = await search("repair", { snippetMaxChars: 700 });
  expect(hit).toMatchObject({ snippet: "x".repeat(700), displaySnippet: text.slice(722, 1420) });
});

it.each([
  ["kir", "kır", ""],
  ["kır", "kir", "notes ".repeat(125)],
])(
  "shows the actual %s match when an earlier %s is a different FTS token",
  async (query, decoy, lead) => {
    const { db, search } = createKeywordSearch();
    const text = `${lead}${decoy} pending ${"notes ".repeat(140)}${query} verified`;
    insertKeywordFixture(db, { id: "dotless", path: "memory/log.md", text });
    const [hit] = await search(query, { snippetMaxChars: 700 });
    expect(hit).toMatchObject({
      snippet: text.slice(0, 700),
      displaySnippet: expect.stringContaining(`${query} verified`),
    });
    expect(hit?.displaySnippet).not.toContain(`${decoy} pending`);
  },
);

it("keeps a complete short line ahead of a partial long-line window after a dotless decoy", async () => {
  const { db, search } = createKeywordSearch();
  const text = `kır sır pending ${"notes ".repeat(135)}kir partial\nkir sir verified`;
  insertKeywordFixture(db, { id: "mixed", path: "memory/log.md", text });
  const [hit] = await search("kir sir", { snippetMaxChars: 700 });
  expect(hit).toMatchObject({ snippet: text.slice(0, 700), displaySnippet: "kir sir verified" });
});
