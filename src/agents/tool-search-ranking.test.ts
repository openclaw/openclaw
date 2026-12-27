import { publishRuntimeToolInputSchema } from "@openclaw/ai/internal/tool-schema";
import { afterEach, expect, it, vi } from "vitest";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import {
  createToolSearchCatalogRef,
  registerHeadlessToolSearchCatalog,
} from "./tool-search-catalog.js";
import { getTextLexicalIndex, prepareTextLexicalDocument } from "./tool-search-index.js";
import * as ranking from "./tool-search-ranking.js";
import {
  buildLexicalIndex,
  readParameterText,
  scoreLexical,
  tokenizeDocument,
  tokenizeQuery,
} from "./tool-search-ranking.js";
import { ToolSearchRuntime } from "./tool-search-runtime.js";
import type { ToolSearchCatalogEntry } from "./tool-search-types.js";

afterEach(() => vi.restoreAllMocks());

it("keys prepared text by exact content and order without aliasing raw text", () => {
  const documents = ["alpha", "beta"].map(prepareTextLexicalDocument);
  const index = getTextLexicalIndex(documents);
  expect(getTextLexicalIndex(["alpha", "beta"].map(prepareTextLexicalDocument))).toBe(index);
  expect(getTextLexicalIndex(documents.toReversed())).not.toBe(index);
  expect(getTextLexicalIndex(["alph", "abeta"].map(prepareTextLexicalDocument))).not.toBe(index);
  expect(getTextLexicalIndex(documents.map(({ revision }) => revision))).not.toBe(index);
  expect(getTextLexicalIndex([prepareTextLexicalDocument("\ud800")])).not.toBe(
    getTextLexicalIndex([prepareTextLexicalDocument("\ud801")]),
  );
  expect(scoreLexical(index, tokenizeQuery("beta")).map(({ value }) => value)).toEqual([1]);
});

function entry(partial: Partial<ToolSearchCatalogEntry>): ToolSearchCatalogEntry {
  return {
    id: partial.name ?? "id",
    source: "openclaw",
    name: "tool",
    description: "",
    tool: {} as never,
    ...partial,
  } as ToolSearchCatalogEntry;
}

const CATALOG = [
  entry({ name: "read_file", description: "Read a file from disk" }),
  entry({ name: "cron_create", description: "Schedule a recurring task" }),
  entry({
    name: "issue_create",
    description: "Open a new issue",
    parameters: {
      type: "object",
      properties: { repository: { type: "string", description: "Target repository" } },
    },
  }),
];

const searchConfig = {
  enabled: true,
  mode: "directory" as const,
  searchDefaultLimit: 10,
  maxSearchLimit: 50,
};
function runtime(catalog = CATALOG): ToolSearchRuntime {
  const catalogRef = createToolSearchCatalogRef();
  catalogRef.current = {
    entries: catalog,
    counterScope: "scope-1",
    searchCount: 0,
    describeCount: 0,
    callCount: 0,
  };
  return new ToolSearchRuntime({ catalogRef }, searchConfig);
}
const catalogRuntime = (catalog: Parameters<typeof entry>[0][]) => runtime(catalog.map(entry));
const objectSchema = <T>(properties: T) => ({ type: "object", properties });
const queryTerms = (query: string) => tokenizeQuery(query).map(({ term }) => term);
const document = (value: string, text: string) => {
  const terms = new Map<string, number>();
  for (const term of tokenizeDocument(text)) {
    terms.set(term, (terms.get(term) ?? 0) + 1);
  }
  return { value, terms };
};

const searchField =
  (field: "name" | "id") =>
  async (
    search: ToolSearchRuntime,
    query: string,
    options?: Parameters<ToolSearchRuntime["search"]>[1],
  ) =>
    (await search.search(query, options)).map((hit) => hit[field]);
const names = searchField("name"),
  ids = searchField("id");

it.each([
  ["running", "run"],
  ["calling", "call"],
  ["processing", "process"],
  ["news", "news"],
])("normalizes %s to its root %s", (word, root) => {
  expect(tokenizeDocument(word)).toEqual([root]);
});

it.each([
  ["list directories", "file"],
  ["read these urls", "fetch"],
  ["retry the failed runs", "exec"],
])("fires expansions for plurals of a trigger word: %s", (query, expansion) => {
  expect(queryTerms(query)).toContain(tokenizeDocument(expansion)[0]);
});

it("keeps capability verbs that name real operations", () => {
  expect(queryTerms("get")).not.toEqual([]);
});

it("expands intent words toward the vocabulary descriptions use", () => {
  const terms = tokenizeQuery("look up the price");
  const search = terms.find((term) => term.term === tokenizeDocument("search")[0]);

  expect(search).toBeDefined();
  expect(search?.weight).toBeLessThan(1);
  expect(terms.find((term) => term.term === tokenizeDocument("price")[0])?.weight).toBe(1);
});

it("does not let a singular/plural collision invent an intent", () => {
  expect(queryTerms("open a new issue")).not.toContain(tokenizeDocument("search")[0]);
});

it("preserves exact scores for nonadjacent repeated terms and sparse document positions", () => {
  const index = buildLexicalIndex([
    document("empty-first", ""),
    document("alpha-heavy", "alpha beta alpha"),
    document("empty-middle", ""),
    document("beta-heavy", "beta alpha beta"),
  ]);
  expect(index.averageLength).toBe(1.5);
  const single = (Math.log(2) * 2.2) / (1 + 1.2 * 1.75);
  const repeated = (Math.log(2) * (2 * 2.2)) / (2 + 1.2 * 1.75);
  expect(scoreLexical(index, [{ term: "alpha", weight: 1 }])).toEqual([
    { value: "alpha-heavy", score: repeated, literalMatches: 1 },
    { value: "beta-heavy", score: single, literalMatches: 1 },
  ]);
  expect(scoreLexical(index, [{ term: "beta", weight: 1 }])).toEqual([
    { value: "alpha-heavy", score: single, literalMatches: 1 },
    { value: "beta-heavy", score: repeated, literalMatches: 1 },
  ]);
  expect(scoreLexical(index, [{ term: "absent", weight: 1 }])).toEqual([]);
});

it("indexes non-Latin text rather than discarding it", () => {
  const index = buildLexicalIndex([document("jp", "価格 lookup")]);

  expect(scoreLexical(index, tokenizeQuery("価格")).map((hit) => hit.value)).toEqual(["jp"]);
});

it("matches equivalent Unicode spellings in queries and descriptions without dropping accents", async () => {
  const search = catalogRuntime([
    { name: "cv", description: "Review a résumé" },
    { name: "job", description: "Resume a paused task" },
    { name: "coffee", description: "Find a cafe\u0301" },
  ]);

  expect(await names(search, "re\u0301sume\u0301")).toEqual(["cv"]);
  expect(await names(search, "café")).toEqual(["coffee"]);
  expect(await names(search, "resume")).toEqual(["job"]);
});

it("distinguishes the shin and sin dots that NFC leaves as combining marks", async () => {
  const search = catalogRuntime([
    { name: "shin", description: "\uFB2A" },
    { name: "sin", description: "\uFB2B" },
  ]);

  expect(await names(search, "\uFB2A")).toEqual(["shin"]);
  expect(await names(search, "\u05E9\u05C2")).toEqual(["sin"]);
});

it("keeps marks attached within identifier parts and ignores orphan marks", () => {
  expect(queryTerms("\u0301 \u0301XMLQ\u0301ux")).toEqual(["xmlq\u0301ux", "xml", "q\u0301ux"]);
});

it("keeps oversized mark runs literal without disabling normalization for other words", () => {
  const marks = "\u0301".repeat(30);
  const oversized = "e" + marks + "\u0323";
  const input = "e" + marks + " " + oversized + " cafe\u0301";
  const expected = ["é" + marks.slice(1), oversized, "café"];
  expect(queryTerms(input)).toEqual(expected);
  expect(tokenizeDocument(input)).toEqual(expected);
});

it.each([
  ["a word inside a phrase", "导航", ["maps"]],
  ["the start of a phrase", "百度网盘", ["storage"]],
  ["the whole phrase", "百度网盘容量配额", ["storage"]],
  ["a word next to Latin text", "接口", ["gitlab"]],
  ["Latin text next to a Chinese word", "api", ["gitlab"]],
  ["characters outside the basic plane", "𠮷野", ["restaurant"]],
  ["an unrelated word", "天气", []],
])("finds Chinese descriptions by %s", (_case, query, expected) => {
  const index = buildLexicalIndex([
    document("maps", "高德导航，规划驾车路线"),
    document("storage", "百度网盘容量配额(查询)"),
    document("gitlab", "代码托管API接口"),
    document("restaurant", "预订𠮷野家"),
  ]);

  expect(scoreLexical(index, tokenizeQuery(query)).map((hit) => hit.value)).toEqual(expected);
});

it("ranks a full Chinese phrase ahead of a description sharing one of its words", async () => {
  const search = catalogRuntime([
    { name: "video_meeting", description: "视频会议" },
    { name: "video_download", description: "批量视频下载工具" },
  ]);

  expect(await names(search, "视频下载")).toEqual(["video_download", "video_meeting"]);
});

it("adds no extra terms to text without Chinese", () => {
  expect(tokenizeDocument("readHTTPFile 価 カタログ 검색도구")).toEqual([
    "readhttpfil",
    "read",
    "http",
    "fil",
    "価",
    "カタログ",
    "검색도구",
  ]);
});

it("marks literal overlap so callers can rank it ahead of expansion-only hits", () => {
  const index = buildLexicalIndex([document("weather", "weather"), document("web", "search")]);

  const hits = scoreLexical(index, tokenizeQuery("weather"));
  const web = hits.find((hit) => hit.value === "web");

  expect(hits.filter((hit) => hit.literalMatches > 0).map((hit) => hit.value)).toEqual(["weather"]);
  expect(web?.literalMatches).toBe(0);
});

it("never traverses parameters from the untrusted client source", async () => {
  const properties = new Proxy(
    {},
    {
      ownKeys: () => {
        throw new Error("client properties must remain deferred");
      },
    },
  );
  const hostile = entry({
    source: "client",
    name: "client_pick_file",
    description: "Ask the client to pick a file",
    parameters: objectSchema(properties),
  });
  const search = runtime([...CATALOG, hostile]);

  expect(await names(search, "pick a file")).toContain("client_pick_file");
});

it.each([
  ["openclaw", true],
  ["mcp", false],
] as const)("ranks %s tools by parameter text: %s", async (source, ranked) => {
  const remote = entry({
    source,
    name: "remote_helper",
    description: "Unrelated helper",
    parameters: objectSchema({ path: { type: "string", description: "Pick a file" } }),
  });
  expect(
    (await names(runtime([...CATALOG, remote]), "pick a file")).includes("remote_helper"),
  ).toBe(ranked);
});

it("refreshes metadata inside anyOf branches after edits", async () => {
  const leaf = { type: "string", description: "Collect apples" };
  const branch = objectSchema({ orchard: leaf });
  const catalogRef = createToolSearchCatalogRef();
  const tools = [
    {
      ...createStubTool("indexed_resource"),
      parameters: {
        ...objectSchema({
          resources: {
            anyOf: [
              { type: "null" },
              {
                type: "array",
                items: {
                  allOf: [{ type: "string", description: "Track comets" }],
                },
              },
            ],
          },
        }),
        anyOf: [{ description: "Measure asteroids" }, branch],
      },
    },
  ];
  registerHeadlessToolSearchCatalog({ catalogRef, tools });
  const search = new ToolSearchRuntime({ catalogRef }, { ...searchConfig, mode: "tools" });

  for (const query of ["asteroids", "orchard", "apples", "comets"]) {
    expect(await names(search, query)).toEqual(["indexed_resource"]);
  }
  leaf.description = "Observe meteors";
  registerHeadlessToolSearchCatalog({ catalogRef, tools });
  expect(await names(search, "meteors")).toEqual(["indexed_resource"]);
  expect(await search.search("apples")).toEqual([]);
  expect(await search.search("orchard", { allowedIds: new Set() })).toEqual([]);
});

it("preserves tool visibility and text across rebuilt search indexes", async () => {
  const catalog = CATALOG.map((item) => entry({ ...item, id: `warm-index:${item.id}` }));
  const allowedIds = new Set(catalog.map(({ id }) => id));
  for (let turn = 0; turn < 3; turn++) {
    const search = runtime(catalog);
    expect(await names(search, "repository", { allowedIds })).toEqual(["issue_create"]);
    expect(await names(search, "read", { allowedIds })).toEqual(["read_file"]);
  }
  allowedIds.delete(catalog[2]!.id);
  expect(await runtime(catalog).search("repository", { allowedIds })).toEqual([]);
  allowedIds.add(catalog[2]!.id);
  expect(await names(runtime(catalog), "repository", { allowedIds })).toEqual(["issue_create"]);

  const revised = catalog.map((item, index) =>
    index === 2 ? entry({ ...item, description: "Track asteroids" }) : item,
  );
  expect(await names(runtime(revised), "asteroids")).toEqual(["issue_create"]);
  expect(await runtime(catalog).search("asteroids")).toEqual([]);
});

it("keeps published search text isolated across metadata revisions", async () => {
  const schema = (description: string) =>
    publishRuntimeToolInputSchema(objectSchema({ target: { type: "string", description } })).schema;
  const first = entry({
    name: "published_search_resource",
    description: "Locate records",
    parameters: schema("Observe quasars"),
  });
  for (let run = 0; run < 3; run++) {
    const current = entry({
      ...first,
      tool: createStubTool(first.name),
      parameters: schema("Observe quasars"),
    });
    expect(await names(runtime([current]), "quasars")).toEqual([first.name]);
  }

  const revised = entry({ ...first, parameters: schema("Observe nebulae") });
  expect(await names(runtime([revised]), "nebulae")).toEqual([first.name]);
  expect(await runtime([revised]).search("quasars")).toEqual([]);
  expect(await names(runtime([first]), "quasars")).toEqual([first.name]);

  const renamed = entry({ ...first, label: "Pulsars", description: "Locate galaxies" });
  expect(await names(runtime([renamed]), "pulsars galaxies")).toEqual([first.name]);
  expect(await runtime([first]).search("pulsars galaxies")).toEqual([]);
});

it("keeps BM25 population statistics scoped to the current visibility", async () => {
  const search = catalogRuntime([
    { name: "first", description: "alpha alpha" },
    { name: "second", description: "beta" },
    ...["third", "fourth", "fifth"].map((name) => ({ name, description: "alpha" })),
  ]);
  const allowedIds = new Set(["first", "second"]);
  expect((await search.search("alpha beta", { limit: 1 }))[0]?.name).toBe("second");
  expect((await search.search("alpha beta", { allowedIds, limit: 1 }))[0]?.name).toBe("first");
  allowedIds.add("third").add("fourth").add("fifth");
  expect((await search.search("alpha beta", { allowedIds, limit: 1 }))[0]?.name).toBe("second");
});

it.each([
  { encoding: "ASCII", padding: " ", suffix: "" },
  { encoding: "Unicode", padding: " ", suffix: "価格 𐐀 \ud800" },
  { encoding: "Unicode word", padding: "λ", suffix: "" },
  { encoding: "Chinese", padding: "汉", suffix: "" },
])(
  "shares oversized $encoding revisions while their indexes remain live",
  async ({ padding, suffix }) => {
    const catalog = [
      entry({
        name: "oversized_revision",
        description: `Retention ${padding.repeat(4 * 1024 * 1024)}${suffix}`,
      }),
    ];
    const build = vi.spyOn(ranking, "buildLexicalIndex");
    expect(await names(runtime(catalog), "retention")).toEqual(["oversized_revision"]);
    const builds = build.mock.calls.length;
    expect(await names(runtime(catalog), "retention")).toEqual(["oversized_revision"]);
    expect(build).toHaveBeenCalledTimes(builds);
  },
);

it("projects shared index hits from the current catalog without retaining another run's metadata", async () => {
  const first = entry({ name: "shared_revision", description: "Measure quasars" });
  await runtime([first]).search("quasars");
  const current = entry({ ...first, source: "mcp", sourceName: "current-server" });
  expect(await runtime([current]).search("quasars")).toMatchObject([
    { source: "mcp", sourceName: "current-server", input: "unknown" },
  ]);
});

it.each(["listURL", "listUrl"])("prefers the exact catalog ID spelling for %s", async (name) => {
  const search = catalogRuntime(
    ["listURL", "listUrl"].map((toolName) => ({
      id: `mcp:accounting:${toolName}`,
      name: toolName,
      source: "mcp" as const,
      description: "Find overdue invoices",
    })),
  );
  expect(await ids(search, `mcp:accounting:${name}`, { limit: 1 })).toEqual([
    `mcp:accounting:${name}`,
  ]);
});

it("preserves ranked exact-match order when the limit excludes other exact matches", async () => {
  const search = catalogRuntime([
    { id: "z", name: "harvest", description: "Collect records" },
    { id: "a", name: "harvest", description: "Collect records" },
    { id: "m", name: "HARVEST", description: "Collect records" },
    { name: "records", description: "harvest" },
  ]);

  expect(await ids(search, "harvest", { limit: 2 })).toEqual(["a", "m"]);
});

it("expands reminder toward schedule/cron", async () => {
  expect(await names(runtime(), "reminder")).toContain("cron_create");
});

it.each(["openclaw", "mcp"] as const)(
  "keeps a %s operation relevant when the query adds context words",
  async (source) => {
    const search = catalogRuntime([
      {
        source,
        name: "service_status",
        description: "Show service usage, time, cost, and task details.",
      },
      { source, name: "schedule", description: "Check current service tasks and status." },
    ]);
    expect(await names(search, "check current service status", { limit: 1 })).toEqual([
      "service_status",
    ]);
  },
);

it("keeps task descriptions ahead of incidental single-term name matches", async () => {
  const search = catalogRuntime([
    {
      name: "chat_history",
      description:
        "Read messages from a previous chat. Includes authors, timestamps, attached images, " +
        "delivery details, continuation cursors, archived threads, and links to the original " +
        "conversation. Supports bounded excerpts rather than returning an entire transcript.",
    },
    { name: "message", description: "Read a message from a chat." },
  ]);
  expect(await names(search, "read messages from a previous chat", { limit: 1 })).toEqual([
    "chat_history",
  ]);
});

it.each([
  ["cookies", "cooki"],
  ["policies", "policy"],
  ["getURLs", "url"],
  ["getIDs\u0305Box", "ids\u0305"],
  ["getOAuthToken", "auth"],
])("keeps plural or compound word parts addressable: %s", (name, part) => {
  expect(tokenizeDocument(name)).toContain(part);
});

it("returns a tool named exactly like a stopword", async () => {
  const search = catalogRuntime([
    { id: "z-local", name: "do", description: "Run a stored action" },
    { id: "a-remote", source: "mcp", name: "DO", description: "Run a remote action" },
    { id: "m-local", name: "do", description: "Run another stored action" },
    { id: "other", name: "other", description: "Unrelated" },
  ]);

  expect(await ids(search, " DO ")).toEqual(["z-local", "a-remote", "m-local"]);
  expect(await ids(search, "do", { limit: 2 })).toEqual(["z-local", "a-remote"]);
  expect(await ids(search, "do", { includeMcp: false, limit: 1 })).toEqual(["z-local"]);
  expect(
    await ids(search, "do", {
      allowedIds: new Set(["a-remote", "m-local"]),
      includeMcp: false,
      limit: 1,
    }),
  ).toEqual(["m-local"]);
});

it("ignores boolean schemas and literal data while collecting composed metadata", () => {
  expect(
    readParameterText({
      description: "visible",
      const: { description: "literal" },
      enum: [{ description: "literal" }],
      anyOf: [true, false, { description: "branch" }],
      oneOf: [],
      allOf: [],
    }),
  ).toBe("visible branch");
});

it("keeps cyclic composed schemas bounded", () => {
  const schema: Record<string, unknown> = { description: "visible" };
  schema.anyOf = [schema];

  expect(readParameterText(schema).split(" ")).toEqual(Array(5).fill("visible"));
});
