import { execFile } from "node:child_process";
import { chmod, readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { boundToolResult } from "../../../src/agents/embedded-agent-runner/tool-result-bound.js";
import { renderToolSearchControlText } from "../../../src/agents/tool-search-control-result.js";
import { useTestTempDirs } from "./test-support.js";

// Every fixture is synthetic: invented IDs, titles, paths, URLs and text, in the shapes the
// read-only spike recorded. The notice strings are Notion's own.

const tempDirs = useTestTempDirs();
const scripts = fileURLToPath(
  new URL("../skills/knowledge-source-ingest/scripts/", import.meta.url),
);
const script = path.join(scripts, "notion-read-normalize.mjs");

type Answer = { code: number; stdout: string; stderr: string; json: Record<string, any> };

// Titles, paths and text of the fixtures. No output of the script may hold any of them.
const PRIVATE = [
  "Fixture page alpha",
  "Fixture row beta",
  "Fixture hit",
  "Fixture Space",
  "Fixture Folder",
  "Fixture Tracker",
  "Fixture DB",
  "Fixture paragraph",
  "Fixture row body",
  "Fixture heading",
  "Fixture link",
  "Fixture no id",
  "Fixture notes",
  "Fixture secret",
  "CREATE TABLE",
];
const expectPrivate = (text: string) => {
  for (const secret of PRIVATE) {
    expect(text).not.toContain(secret);
  }
};

/** Runs the script; every answer is checked for page content on the way. */
async function cli(args: string[]): Promise<Answer> {
  const answer = await new Promise<Answer>((resolve) => {
    execFile(process.execPath, [script, ...args], { encoding: "utf8" }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
      let json: Record<string, any> = {};
      try {
        json = JSON.parse(stdout);
      } catch {
        // help text or nothing
      }
      resolve({ code, stdout, stderr, json });
    });
  });
  expectPrivate(answer.stdout + answer.stderr);
  return answer;
}

const NOW = "2026-04-10T09:00:00Z";
const DAY = 86_400_000;
const addDays = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const days = (start: string, end: string) =>
  Math.round((Date.parse(`${end}T00:00:00Z`) - Date.parse(`${start}T00:00:00Z`)) / DAY) + 1;
const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`;
const asText = (result: object) => `structuredContent:\n${JSON.stringify(result)}`;
const searchFile = (dir: string, start: string, end: string) =>
  path.join(dir, `search-${start}_${end}.json`);
const saveSearch = (dir: string, start: string, end: string, result: object) =>
  writeFile(searchFile(dir, start, end), asText(result));

let counter = 0;
/** A search hit for an ordinary page, last edited at `timestamp`. */
const hit = (timestamp: string, id = uuid(++counter), extra: object = {}) => ({
  highlight: "",
  id,
  path: "Fixture Space / Fixture Folder",
  timestamp,
  title: `Fixture hit ${counter}`,
  type: "page",
  url: `https://app.notion.com/p/${id.replaceAll("-", "")}?pvs=204`,
  verification: { state: "unverified" },
  ...extra,
});
/** `count` page hits spread over the window's dates. */
const hits = (start: string, end: string, count: number) =>
  Array.from({ length: count }, (_, i) =>
    hit(`${addDays(start, i % days(start, end))}T10:${String(i % 60).padStart(2, "0")}:00.000Z`),
  );
const workspaceSearch = (results: unknown[], notices?: string[]) => ({
  ...(notices ? { notices } : {}),
  results,
  type: "workspace_search",
});

const candidates = (
  coverage: string,
  from: string,
  through: string,
  dir: string,
  more: string[] = [],
) =>
  cli([
    "candidates",
    "--coverage",
    coverage,
    "--from",
    from,
    "--through",
    through,
    "--dir",
    dir,
    "--changed-after",
    "2025-12-01T00:00Z",
    "--now",
    NOW,
    ...more,
  ]);

// Notion's notices (spike §4); the upsell link's IDs are invented.
const OMITTED =
  "These Business-plan options were omitted: filters.edited_by_user_ids, filters.last_edited_date_range. Results may be broader and use relevance sorting. Multi-teamspace options are removed from both teamspace fields. These search options require a Business or Enterprise plan. https://app.notion.com/notion-mcp?source=mcp_tool_upsell&tool=search&product=business&mcpRequestId=00000000-0000-4000-8000-000000000001&mcpUpsellOpportunityId=00000000-0000-4000-8000-000000000002&mcpClickSource=markdown_link&spaceId=00000000-0000-4000-8000-000000000003&notionAccountId=00000000-0000-4000-8000-000000000004";
const NO_SEARCH =
  "No search was run because no supported constraints remain. Retry with a non-empty query or a supported filter.";
const NO_RESULTS =
  "No results matched. Search matches keywords, so try 1–3 distinctive terms or fewer filters. If a simpler query also finds nothing, the content is probably not available to this search; stop searching for it.";

// notion-fetch results (spike §4).
const PAGE_TEXT = [
  'Here is the result of "fetch" for the Page with URL https://app.notion.com/p/a1111111222243338444555555555555 as of 2026-03-14T09:26:41.512Z:',
  '<page url="https://app.notion.com/p/a1111111222243338444555555555555" icon="🧪">',
  "<ancestor-path>",
  '<ancestor-1-page url="https://app.notion.com/p/12121212343456567878909090909090" title="Fixture Folder"/>',
  '<ancestor-2-page url="https://app.notion.com/p/abababababababababababababababab" title="Fixture Space"/>',
  "</ancestor-path>",
  "<properties>",
  '{"title":"Fixture page alpha"}',
  "</properties>",
  '<iconMetadata>{"type":"emoji","emoji":"🧪"}</iconMetadata>',
  "<content>",
  "Fixture paragraph one.",
  "",
  "## Fixture heading",
  "",
  "- Fixture bullet",
  "</content>",
  "</page>",
].join("\n");
const pageResult = (overrides: Record<string, unknown> = {}) => ({
  cover: null,
  full_width: false,
  icon: { emoji: "🧪", type: "emoji" },
  metadata: { type: "page" },
  page_last_edited_at: "2026-03-14T09:26:41.512Z",
  path: "Fixture Space / Fixture Folder",
  small_text: false,
  text: PAGE_TEXT,
  title: "Fixture page alpha",
  url: "https://app.notion.com/p/a1111111222243338444555555555555?pvs=204",
  verification: { state: "unverified" },
  ...overrides,
});
const ROW_TEXT = [
  'Here is the result of "fetch" for the Page with URL https://app.notion.com/p/66666666777748889999aaaaaaaaaaaa as of 2026-03-14T21:05:17.004Z:',
  '<page url="https://app.notion.com/p/66666666777748889999aaaaaaaaaaaa">',
  "<ancestor-path>",
  '<parent-data-source url="collection://bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" name="Fixture DB"/>',
  '<ancestor-2-database url="https://app.notion.com/p/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd" title=""/>',
  '<ancestor-3-page url="https://app.notion.com/p/efefefefefefefefefefefefefefefef" title="Fixture Tracker"/>',
  '<ancestor-4-page url="https://app.notion.com/p/abababababababababababababababab" title="Fixture Space"/>',
  "</ancestor-path>",
  "<properties>",
  '{"Name":"Fixture row beta","Status":"Not started","date:Due:end":null,"date:Due:is_datetime":0,"date:Due:start":"2026-03-20","url":"https://app.notion.com/p/66666666777748889999aaaaaaaaaaaa"}',
  "</properties>",
  "<iconMetadata>null</iconMetadata>",
  "<content>",
  "Fixture row body.",
  "</content>",
  "</page>",
  "",
  '<parent-data-source-schema url="collection://bbbbbbbb-cccc-4ddd-8eee-ffffffffffff">',
  "The SQLite table definition for this page's parent data source. Use these column names and option values to set this page's properties, create sibling pages, or query the data source.",
  "Rows mode can also query it: it takes structured filters and sorts, returns up to 100 rows, and keeps mentions, links, and formatting in property values.",
  "<sqlite-table>",
  'CREATE TABLE IF NOT EXISTS "collection://bbbbbbbb-cccc-4ddd-8eee-ffffffffffff" (',
  "\turl TEXT UNIQUE,",
  "\tcreatedTime TEXT, -- ISO-8601 datetime string, automatically set. This is the canonical time for when the page was created.",
  '\t"Status" TEXT, -- one of ["Not started", "Done"] Default: "Not started".',
  '\t"Name" TEXT',
  ")",
  "</sqlite-table>",
  "</parent-data-source-schema>",
].join("\n");
const rowResult = (overrides: Record<string, unknown> = {}) => ({
  cover: null,
  full_width: false,
  icon: null,
  metadata: { type: "page" },
  page_last_edited_at: "2026-03-14T21:05:17.004Z",
  path: "Fixture Space / Fixture Tracker / Fixture DB",
  small_text: false,
  text: ROW_TEXT,
  title: "Fixture row beta",
  url: "https://app.notion.com/p/66666666777748889999aaaaaaaaaaaa?pvs=204",
  verification: { state: "unverified" },
  ...overrides,
});
const PAGE_ID = "a1111111-2222-4333-8444-555555555555";
const ROW_ID = "66666666-7777-4888-9999-aaaaaaaaaaaa";
const EDITED_MS = Date.parse("2026-03-14T09:26:41.512Z");

async function readPage(dir: string, name: string, result: object | string, more: string[] = []) {
  const input = path.join(dir, `${name}.json`);
  const output = path.join(dir, `${name}.md`);
  await writeFile(input, typeof result === "string" ? result : asText(result));
  const answer = await cli(["page", "--input", input, "--output", output, ...more]);
  const document = await readFile(output, "utf8").catch(() => null);
  return { ...answer, document, output };
}

it("1: plans windows that tile the dates, with the exact search input, in each mode's order", async () => {
  const dir = tempDirs.make("notion-candidates-");
  const [edited, created] = await Promise.all([
    candidates("edited", "2026-01-01", "2026-02-14", dir),
    candidates("created", "2026-01-01", "2026-02-14", dir),
  ]);
  const args = (filters: object) => ({
    query: "",
    filters,
    page_size: 50,
    max_highlight_length: 0,
  });
  expect(edited.code).toBe(0);
  expect(edited.json.pending).toStrictEqual([
    {
      start: "2026-01-01",
      end: "2026-01-30",
      file: "search-2026-01-01_2026-01-30.json",
      args: args({
        edited_by_user_ids: ["me"],
        last_edited_date_range: { start_date: "2026-01-01", end_date: "2026-01-30" },
      }),
    },
    {
      start: "2026-01-31",
      end: "2026-02-14",
      file: "search-2026-01-31_2026-02-14.json",
      args: args({
        edited_by_user_ids: ["me"],
        last_edited_date_range: { start_date: "2026-01-31", end_date: "2026-02-14" },
      }),
    },
  ]);
  expect(
    created.json.pending.map((window: any) => [window.start, window.end, window.args]),
  ).toStrictEqual([
    [
      "2026-01-31",
      "2026-02-14",
      args({
        created_by_user_ids: ["me"],
        created_date_range: { start_date: "2026-01-31", end_date: "2026-02-14" },
      }),
    ],
    [
      "2026-01-01",
      "2026-01-30",
      args({
        created_by_user_ids: ["me"],
        created_date_range: { start_date: "2026-01-01", end_date: "2026-01-30" },
      }),
    ],
  ]);
  for (const answer of [edited, created]) {
    expect(answer.json).toMatchObject({
      ok: true,
      complete: false,
      over_budget: false,
      listed_at: NOW,
      listed_through: null,
      covered: null,
      truncated: [],
      candidates: [],
    });
    expect(answer.json.counts.searches).toBe(0);
  }
});

it("2: splits a window with 50 results into halves, and a two-date window into its dates", async () => {
  // A listing as a run starts it: through two days after today.
  const dir = tempDirs.make("notion-split-");
  await saveSearch(
    dir,
    "2026-03-14",
    "2026-04-12",
    workspaceSearch(hits("2026-03-14", "2026-04-12", 50)),
  );
  const split = await candidates("edited", "2026-03-14", "2026-04-12", dir);
  expect(split.json.pending.map((window: any) => [window.start, window.end])).toStrictEqual([
    ["2026-03-14", "2026-03-28"],
    ["2026-03-29", "2026-04-12"],
  ]);
  expect(split.json.counts.searches).toBe(1);
  await saveSearch(
    dir,
    "2026-03-14",
    "2026-03-28",
    workspaceSearch(hits("2026-03-14", "2026-03-28", 2)),
  );
  await saveSearch(
    dir,
    "2026-03-29",
    "2026-04-12",
    workspaceSearch(hits("2026-03-29", "2026-04-09", 3)),
  );
  const done = await candidates("edited", "2026-03-14", "2026-04-12", dir);
  expect(done.json).toMatchObject({
    complete: true,
    over_budget: false,
    covered: { start: "2026-03-14", end: "2026-04-12" },
    listed_through: "2026-04-09T09:00Z",
    pending: [],
  });
  // The split window's 50 hits are not used; its halves list the pages again.
  expect(done.json.counts).toMatchObject({ searches: 3, results: 5, pages: 5 });
  expect(done.json.candidates).toHaveLength(5);

  const two = tempDirs.make("notion-split-two-");
  await saveSearch(
    two,
    "2026-01-01",
    "2026-01-02",
    workspaceSearch(hits("2026-01-01", "2026-01-02", 50)),
  );
  const [edited, created] = await Promise.all([
    candidates("edited", "2026-01-01", "2026-01-02", two),
    candidates("created", "2026-01-01", "2026-01-02", two),
  ]);
  expect(edited.json.pending.map((window: any) => [window.start, window.end])).toStrictEqual([
    ["2026-01-01", "2026-01-01"],
    ["2026-01-02", "2026-01-02"],
  ]);
  expect(created.json.pending.map((window: any) => [window.start, window.end])).toStrictEqual([
    ["2026-01-02", "2026-01-02"],
    ["2026-01-01", "2026-01-01"],
  ]);
  // A complete edited listing of past dates settles edits only up to the day before its last date.
  await saveSearch(two, "2026-01-01", "2026-01-01", workspaceSearch([]));
  await saveSearch(two, "2026-01-02", "2026-01-02", workspaceSearch([]));
  const [past, pastCreated] = await Promise.all([
    candidates("edited", "2026-01-01", "2026-01-02", two),
    candidates("created", "2026-01-01", "2026-01-02", two),
  ]);
  expect(past.json).toMatchObject({ complete: true, listed_through: "2026-01-01T00:00Z" });
  expect(pastCreated.json).toMatchObject({ complete: true, listed_through: "2026-04-09T09:00Z" });

  // A cut edited listing never settles less than --changed-after already did.
  const cut = tempDirs.make("notion-split-cut-");
  await saveSearch(cut, "2026-01-01", "2026-01-30", workspaceSearch([]));
  const listing = (after: string) =>
    cli([
      "candidates",
      "--coverage",
      "edited",
      "--from",
      "2026-01-01",
      "--through",
      "2026-01-31",
      "--dir",
      cut,
      "--changed-after",
      after,
      "--now",
      NOW,
    ]);
  const [early, late] = await Promise.all([
    listing("2026-01-01T00:00Z"),
    listing("2026-01-29T12:00Z"),
  ]);
  expect(early.json).toMatchObject({ complete: false, listed_through: "2026-01-29T00:00Z" });
  expect(late.json).toMatchObject({ complete: false, listed_through: "2026-01-29T12:00Z" });
});

it("3: lists a one-date window with 50 results as truncated and uses its hits", async () => {
  const dir = tempDirs.make("notion-truncated-");
  await saveSearch(
    dir,
    "2026-01-05",
    "2026-01-05",
    workspaceSearch(hits("2026-01-05", "2026-01-05", 50)),
  );
  const answer = await candidates("created", "2026-01-05", "2026-01-05", dir);
  expect(answer.json).toMatchObject({ complete: true, truncated: ["2026-01-05"] });
  expect(answer.json.candidates).toHaveLength(50);
});

it("4: stops on notices that drop a filter or run no search, and goes on past the empty-window notice", async () => {
  const omittedDir = tempDirs.make("notion-notices-omitted-");
  const noSearchDir = tempDirs.make("notion-notices-no-search-");
  const droppedDir = tempDirs.make("notion-notices-dropped-");
  const emptyDir = tempDirs.make("notion-notices-empty-");
  const objectDir = tempDirs.make("notion-notices-object-");
  const window = ["2026-03-14", "2026-03-14"] as const;
  await saveSearch(omittedDir, ...window, workspaceSearch([], [OMITTED]));
  await saveSearch(noSearchDir, ...window, workspaceSearch([], [NO_SEARCH]));
  await saveSearch(
    droppedDir,
    ...window,
    workspaceSearch(
      [],
      [
        OMITTED.replace(
          "filters.edited_by_user_ids, filters.last_edited_date_range",
          "filters.created_by_user_ids, filters.created_date_range",
        ),
      ],
    ),
  );
  await saveSearch(emptyDir, ...window, workspaceSearch([], [NO_RESULTS]));
  // A notice in another shape still stops the listing when it names a filter.
  await saveSearch(objectDir, ...window, {
    notices: [{ message: OMITTED }],
    results: [],
    type: "workspace_search",
  });
  const objectNotice = await candidates("edited", ...window, objectDir);
  expect(objectNotice.json).toMatchObject({ ok: false, problem: "plan-unsupported" });
  expect(objectNotice.stdout).not.toContain("https://");
  const [omitted, noSearch, dropped, empty] = await Promise.all([
    candidates("edited", ...window, omittedDir),
    candidates("edited", ...window, noSearchDir),
    candidates("created", ...window, droppedDir),
    candidates("created", ...window, emptyDir),
  ]);
  for (const answer of [omitted, noSearch]) {
    expect(answer.code).toBe(2);
    expect(answer.json).toMatchObject({
      ok: false,
      problem: "plan-unsupported",
      file: "search-2026-03-14_2026-03-14.json",
    });
  }
  expect(dropped.code).toBe(2);
  expect(dropped.json.problem).toBe("filter-dropped");
  for (const answer of [omitted, dropped]) {
    expect(answer.json.detail).toContain("were omitted");
    expect(answer.stdout).not.toContain("https://");
    expect(answer.stdout).not.toContain("00000000-0000-4000-8000-00000000000");
  }
  expect(empty.code).toBe(0);
  expect(empty.json).toMatchObject({ complete: true, candidates: [] });
  expect(empty.json.counts.notices_ignored).toBe(1);
});

it("5: keeps ordinary pages once each, oldest first, and counts what it leaves out", async () => {
  const dir = tempDirs.make("notion-hits-");
  const alpha = "a1111111-2222-4333-8444-555555555555";
  const offset = uuid(9001);
  const results = [
    hit("2026-03-14T09:26:00.000Z", alpha, { title: "Fixture page alpha" }),
    {
      highlight: "",
      id: "66666666-7777-4888-9999-aaaaaaaaaaaa",
      parent_data_source_url: "collection://bbbbbbbb-cccc-4ddd-8eee-ffffffffffff",
      path: "Fixture Space / Fixture Tracker / Fixture DB",
      timestamp: "2026-03-14T21:05:00.000Z",
      title: "Fixture row beta",
      type: "page",
      url: "https://app.notion.com/p/66666666777748889999aaaaaaaaaaaa?pvs=204",
      verification: { state: "unverified" },
    },
    {
      id: uuid(9002),
      title: "Fixture DB",
      type: "database",
      timestamp: "2026-03-14T08:00:00.000Z",
    },
    { highlight: "", timestamp: "2026-03-14T08:00:00.000Z", title: "Fixture no id", type: "page" },
    hit("yesterday", uuid(9003)),
    null,
    "Fixture no id",
    hit("2026-03-14T08:00:00+01:00", offset),
  ];
  // 31 dates: the windows are [02-13, 03-14] and [03-15, 03-15].
  await saveSearch(dir, "2026-02-13", "2026-03-14", workspaceSearch(results));
  // The same page again in the next window, edited later: the newer time wins.
  await saveSearch(
    dir,
    "2026-03-15",
    "2026-03-15",
    workspaceSearch([hit("2026-03-15T10:30:00.000Z", alpha)]),
  );
  const answer = await candidates("edited", "2026-02-13", "2026-03-15", dir);
  expect(answer.code).toBe(0);
  expect(answer.json.counts).toStrictEqual({
    searches: 2,
    results: 9,
    pages: 5,
    database_rows: 1,
    databases: 1,
    unchanged_before: 0,
    unreadable_hits: 4,
    outside_covered: 0,
    notices_ignored: 0,
  });
  expect(answer.json.candidates).toStrictEqual([
    { id: offset, key: `notion:${offset}`, last_edited_at: "2026-03-14T07:00Z" },
    { id: alpha, key: `notion:${alpha}`, last_edited_at: "2026-03-15T10:30Z" },
  ]);
});

it("6: keeps a hit from the minute of --changed-after on, in either time form", async () => {
  const dir = tempDirs.make("notion-changed-");
  const same = uuid(9101);
  await saveSearch(
    dir,
    "2026-12-03",
    "2026-12-03",
    workspaceSearch([
      hit("2026-12-03T17:41:00.000Z", uuid(9100)),
      hit("2026-12-03T17:42:00.000Z", same),
    ]),
  );
  const run = (after: string) =>
    cli([
      "candidates",
      "--coverage",
      "edited",
      "--from",
      "2026-12-03",
      "--through",
      "2026-12-03",
      "--dir",
      dir,
      "--changed-after",
      after,
      "--now",
      "2026-12-04T09:00:00Z",
    ]);
  const answers = await Promise.all([run("2026-12-03T17:42Z"), run("2026-12-03T18:42:30+01:00")]);
  for (const answer of answers) {
    expect(answer.json.candidates).toStrictEqual([
      { id: same, key: `notion:${same}`, last_edited_at: "2026-12-03T17:42Z" },
    ]);
    expect(answer.json.counts.unchanged_before).toBe(1);
  }
});

it("7: keeps a listing within 40 searches and uses only the covered run of read windows", async () => {
  // 94 dates. Windows of more than 4 dates hold 50 results, smaller ones 3. Each result of a window
  // that gets split carries a marker page that must never become a candidate.
  const from = "2026-01-01";
  const through = "2026-04-04";
  const markers = new Set<string>();
  const resultFor = (start: string, end: string) => {
    if (days(start, end) <= 4) {
      return workspaceSearch(hits(start, end, 3));
    }
    const marker = uuid(500_000 + markers.size);
    markers.add(marker);
    return workspaceSearch([...hits(start, end, 49), hit(`${start}T12:00:00.000Z`, marker)]);
  };
  const countFiles = async (dir: string) =>
    (await readdir(dir)).filter((name) => name.startsWith("search-")).length;
  const noMarkers = (answer: Answer) =>
    expect(answer.json.candidates.filter((entry: any) => markers.has(entry.id))).toStrictEqual([]);
  const inCovered = (answer: Answer) => {
    for (const entry of answer.json.candidates) {
      const date = entry.last_edited_at.slice(0, 10);
      expect(date >= answer.json.covered.start && date <= answer.json.covered.end).toBe(true);
    }
  };

  // The run ticket 06 describes: search pending in order, and stop at the first result of 50.
  const depthFirst = async (coverage: string) => {
    const dir = tempDirs.make(`notion-budget-${coverage}-`);
    for (;;) {
      const answer = await candidates(coverage, from, through, dir);
      expect(answer.code).toBe(0);
      noMarkers(answer);
      if (!answer.json.pending.length) {
        return { dir, answer };
      }
      for (const window of answer.json.pending) {
        const result = resultFor(window.start, window.end);
        await saveSearch(dir, window.start, window.end, result);
        if (result.results.length >= 50) {
          break;
        }
      }
    }
  };
  // A run that searches every pending window at once still stays within the budget.
  const wholeLevels = async (coverage: string) => {
    const dir = tempDirs.make(`notion-levels-${coverage}-`);
    for (let pass = 0; ; pass++) {
      const answer = await candidates(coverage, from, through, dir);
      noMarkers(answer);
      if (pass === 1 && coverage === "edited") {
        // The 4-date window is read, but the windows before it are not: none of its hits count.
        expect(answer.json.covered).toBeNull();
        expect(answer.json.candidates).toStrictEqual([]);
        expect(answer.json.counts.results).toBe(0);
      }
      if (!answer.json.pending.length) {
        return countFiles(dir);
      }
      await Promise.all(
        answer.json.pending.map((window: any) =>
          saveSearch(dir, window.start, window.end, resultFor(window.start, window.end)),
        ),
      );
    }
  };

  // Created: an older window read while the newest one is split and unread is not covered.
  const gap = tempDirs.make("notion-created-gap-");
  const gapMarker = uuid(700_001);
  await saveSearch(gap, "2026-01-31", "2026-02-14", resultFor("2026-01-31", "2026-02-14"));
  await saveSearch(
    gap,
    "2026-01-01",
    "2026-01-30",
    workspaceSearch([hit("2026-01-05T10:00:00.000Z", gapMarker)]),
  );
  const gapAnswer = await candidates("created", "2026-01-01", "2026-02-14", gap);
  expect(gapAnswer.json).toMatchObject({ covered: null, listed_through: null, candidates: [] });
  expect(gapAnswer.json.counts.searches).toBe(2);
  expect(gapAnswer.json.pending.map((window: any) => window.start)).toStrictEqual([
    "2026-02-08",
    "2026-01-31",
  ]);

  const [edited, created, editedLevels, createdLevels] = await Promise.all([
    depthFirst("edited"),
    depthFirst("created"),
    wholeLevels("edited"),
    wholeLevels("created"),
  ]);
  expect(editedLevels).toBeLessThanOrEqual(40);
  expect(createdLevels).toBeLessThanOrEqual(40);
  for (const { dir, answer } of [edited, created]) {
    expect(await countFiles(dir)).toBe(40);
    expect(answer.json).toMatchObject({ complete: false, over_budget: true });
    expect(answer.json.counts.searches).toBe(40);
    expect(answer.json.covered).not.toBeNull();
    expect(answer.json.candidates.length).toBeGreaterThan(0);
    inCovered(answer);
  }
  expect(edited.answer.json.covered.start).toBe(from);
  expect(edited.answer.json.listed_through).toBe(
    `${addDays(edited.answer.json.covered.end, -1)}T00:00Z`,
  );
  expect(created.answer.json.covered.end).toBe(through);
  expect(created.answer.json.listed_through).toBe("2026-04-09T09:00Z");

  // Edited, cut short: a hit timed three days after the covered dates is left out, one a day
  // after is kept.
  const end = edited.answer.json.covered.end;
  const late = uuid(600_001);
  const soon = uuid(600_002);
  await saveSearch(
    edited.dir,
    "2026-01-01",
    "2026-01-04",
    workspaceSearch([
      ...hits("2026-01-01", "2026-01-04", 3),
      hit(`${addDays(end, 3)}T00:00:00.000Z`, late),
      hit(`${addDays(end, 1)}T12:00:00.000Z`, soon),
    ]),
  );
  const again = await candidates("edited", from, through, edited.dir);
  expect(again.json.counts.outside_covered).toBe(1);
  const ids = again.json.candidates.map((entry: any) => entry.id);
  expect(ids).toContain(soon);
  expect(ids).not.toContain(late);
  // A complete listing has no unlisted dates, so the rule does not apply.
  const whole = tempDirs.make("notion-complete-late-");
  await saveSearch(
    whole,
    "2026-01-01",
    "2026-01-04",
    workspaceSearch([hit("2026-01-09T00:00:00.000Z", late)]),
  );
  const complete = await candidates("edited", "2026-01-01", "2026-01-04", whole);
  expect(complete.json).toMatchObject({ complete: true });
  expect(complete.json.counts.outside_covered).toBe(0);
  expect(complete.json.candidates.map((entry: any) => entry.id)).toStrictEqual([late]);
});

it("8: reports a rate limit as temporary and a result without results as bad-result", async () => {
  const limitedDir = tempDirs.make("notion-errors-limited-");
  const unavailableDir = tempDirs.make("notion-errors-unavailable-");
  const emptyDir = tempDirs.make("notion-errors-empty-");
  await writeFile(
    searchFile(limitedDir, "2026-03-14", "2026-03-14"),
    asText({
      error: { code: "rate_limited", message: "Too many requests", retry_after_seconds: 30 },
    }),
  );
  await writeFile(
    searchFile(unavailableDir, "2026-03-14", "2026-03-14"),
    JSON.stringify({
      name: "APIResponseError",
      object: "error",
      status: 503,
      code: "service_unavailable",
      message: "Could not save Fixture secret title",
    }),
  );
  await saveSearch(emptyDir, "2026-03-14", "2026-03-14", { type: "workspace_search" });
  const [limited, unavailable, empty] = await Promise.all([
    candidates("created", "2026-03-14", "2026-03-14", limitedDir),
    candidates("created", "2026-03-14", "2026-03-14", unavailableDir),
    candidates("created", "2026-03-14", "2026-03-14", emptyDir),
  ]);
  const file = "search-2026-03-14_2026-03-14.json";
  expect(limited.code).toBe(2);
  expect(limited.json).toMatchObject({
    ok: false,
    problem: "temporary",
    retry_after_seconds: 30,
    file,
  });
  expect(unavailable.json).toMatchObject({
    problem: "temporary",
    detail: "Notion answered service_unavailable (503)",
    file,
  });
  expect(empty.code).toBe(2);
  expect(empty.json).toMatchObject({ ok: false, problem: "bad-result", file });
});

it("9: reads the three accepted file shapes alike and refuses any other", async () => {
  const result = workspaceSearch([hit("2026-03-14T09:26:00.000Z", uuid(9200))]);
  const shapes = [
    JSON.stringify(result),
    JSON.stringify({ content: [{ type: "text", text: "ignored" }], structuredContent: result }),
    asText(result),
  ];
  const others = [
    JSON.stringify([result]),
    `${JSON.stringify(result)}\n${JSON.stringify(result)}\n`,
    "structuredContent:\nnot json",
  ];
  const answers = await Promise.all(
    [...shapes, ...others].map(async (content) => {
      const dir = tempDirs.make("notion-shapes-");
      await writeFile(searchFile(dir, "2026-03-14", "2026-03-14"), content);
      return candidates("created", "2026-03-14", "2026-03-14", dir);
    }),
  );
  const accepted = answers.slice(0, 3);
  expect(accepted.map((answer) => answer.code)).toStrictEqual([0, 0, 0]);
  expect(new Set(accepted.map((answer) => answer.stdout)).size).toBe(1);
  expect(accepted[0]?.json.candidates).toHaveLength(1);
  for (const answer of answers.slice(3)) {
    expect(answer.code).toBe(2);
    expect(answer.json).toMatchObject({
      problem: "bad-result",
      file: "search-2026-03-14_2026-03-14.json",
    });
  }

  const dir = tempDirs.make("notion-page-shapes-");
  const [text, mcp, bare] = await Promise.all([
    readPage(dir, "text", pageResult()),
    readPage(dir, "mcp", JSON.stringify({ content: [], structuredContent: pageResult() })),
    readPage(dir, "bare", JSON.stringify(pageResult())),
  ]);
  expect(mcp.json.sha256).toBe(text.json.sha256);
  expect(bare.json.sha256).toBe(text.json.sha256);
});

it("10: removes signed links, the fetch header, ?pvs=, the cover and every trace of the icon", async () => {
  const dir = tempDirs.make("notion-sanitize-");
  const signed = (n: number) =>
    `https://prod-files-secure.s3.us-west-2.amazonaws.com/fixture/${n}/image(1).png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Signature=${n}abc`;
  const withIcon = (n: number) => {
    const icon = `https://images.example.invalid/icon-${n}.png?exp=1&sig=icon${n}`;
    // The second copy writes the icon element over several lines.
    const iconMetadata =
      n === 1
        ? `<iconMetadata>{"type":"external","external":{"url":"${icon}"}}</iconMetadata>`
        : `  <iconMetadata>{\n"type":"external",\n"external":{"url":"${icon}"}\n}</iconMetadata>`;
    return pageResult({
      cover: {
        type: "external",
        external: { url: `https://images.example.invalid/cover-${n}.jpg?exp=1&sig=c${n}` },
      },
      icon: { type: "external", external: { url: icon } },
      path: `Fixture Space / Fixture Folder ${signed(1)}`,
      title: `Fixture page alpha ${signed(2)}`,
      text: PAGE_TEXT.replace('icon="🧪"', `icon="${icon}"`)
        .replace('<iconMetadata>{"type":"emoji","emoji":"🧪"}</iconMetadata>', iconMetadata)
        .replace(
          "Fixture paragraph one.",
          `Fixture paragraph one. ![](${signed(3)}) (see ${signed(4)}). [Fixture link](https://app.notion.com/p/12121212343456567878909090909090?pvs=25) [Fixture link two](https://app.notion.com/p/abababababababababababababababab?pvs=4&pm=s)\n<image source="https://example-bucket.s3.amazonaws.com/x.png?a=1&amp;X-Amz-Signature=AMPSIG"/>\n<image source="https://www.notion.so/image/https%3A%2F%2Fs3.amazonaws.com%2Fb%2Fk%3FX-Amz-Signature%3DENCSIG"/>\n{\\"cover\\":\\"https://example.invalid/c.png?sig=ESCSIG\\"}`,
        ),
    });
  };
  // An earlier copy readable by others is replaced by a private file.
  await writeFile(path.join(dir, "first.md"), "old");
  await chmod(path.join(dir, "first.md"), 0o644);
  const [first, second] = await Promise.all([
    readPage(dir, "first", withIcon(1)),
    readPage(dir, "second", withIcon(2)),
  ]);
  expect(first.code).toBe(0);
  expect(first.json).toMatchObject({
    ok: true,
    id: PAGE_ID,
    key: `notion:${PAGE_ID}`,
    url: "https://app.notion.com/p/a1111111222243338444555555555555",
    type: "page",
    last_edited_at: "2026-03-14T09:26:41.512Z",
    signed_urls_removed: 7,
    schema_removed: false,
    truncated: false,
    partial: false,
  });
  expect(second.json.sha256).toBe(first.json.sha256);
  const document = first.document ?? "";
  expect(document.match(/\[signed URL removed\]/g)).toHaveLength(7);
  // A link inside escaped JSON keeps the escape after it.
  expect(document).toContain('{\\"cover\\":\\"[signed URL removed]\\"}');
  expect(document).toContain("![]([signed URL removed]) (see [signed URL removed]).");
  for (const gone of [
    "X-Amz",
    "pvs=",
    "Here is the result",
    "as of",
    "icon=",
    "<iconMetadata",
    "icon-1",
    "cover-1",
    "sig=",
    "image(1)",
    "1abc",
    "AMPSIG",
    "ENCSIG",
    "ESCSIG",
  ]) {
    expect(document).not.toContain(gone);
  }
  expect(
    document.startsWith(
      '# Fixture page alpha [signed URL removed]\n\n- Notion source key: notion:a1111111-2222-4333-8444-555555555555\n- URL: https://app.notion.com/p/a1111111222243338444555555555555\n- Path: Fixture Space / Fixture Folder [signed URL removed]\n- Type: page\n- Derivative: sanitized Notion fetch; signed file and cover links, icons and fetch-time headers removed\n\n---\n\n<page url="https://app.notion.com/p/a1111111222243338444555555555555">\n',
    ),
  ).toBe(true);
  expect(document).toContain(
    "[Fixture link](https://app.notion.com/p/12121212343456567878909090909090) [Fixture link two](https://app.notion.com/p/abababababababababababababababab?pm=s)",
  );
  expect(document.endsWith("</content>\n</page>\n")).toBe(true);
  expect((await stat(first.output)).mode & 0o777).toBe(0o600);
  expect(first.json.bytes).toBe(Buffer.byteLength(document));
});

it("11: drops a database row's schema block, closed or cut short, and refuses a cut page", async () => {
  const dir = tempDirs.make("notion-row-");
  const cutShort = ROW_TEXT.slice(0, ROW_TEXT.indexOf("</sqlite-table>"));
  const cutPage = PAGE_TEXT.slice(0, PAGE_TEXT.lastIndexOf("\n</page>"));
  const [row, short, cut] = await Promise.all([
    readPage(dir, "row", rowResult()),
    readPage(dir, "short", rowResult({ text: cutShort })),
    readPage(dir, "cut", pageResult({ text: cutPage })),
  ]);
  expect(row.code).toBe(0);
  expect(row.json).toMatchObject({ id: ROW_ID, schema_removed: true });
  for (const gone of ["parent-data-source-schema", "CREATE TABLE", "SQLite"]) {
    expect(row.document).not.toContain(gone);
  }
  expect(row.document?.endsWith("</page>\n")).toBe(true);
  expect(short.json).toMatchObject({ ok: true, schema_removed: true, sha256: row.json.sha256 });
  expect(cut.code).toBe(2);
  expect(cut.json).toMatchObject({ ok: false, problem: "incomplete-copy", file: "cut.json" });
  expect(cut.document).toBeNull();
});

it("12: truncates a long body, marks a page Notion cut, skips what it does not read, and classifies errors", async () => {
  const dir = tempDirs.make("notion-page-kinds-");
  const long = PAGE_TEXT.replace("Fixture paragraph one.", "€".repeat(140_000));
  const undated = pageResult({ page_last_edited_at: undefined });
  const [fallback, noTime] = await Promise.all([
    readPage(dir, "fallback", undated, ["--edited", "2026-03-14T10:26:41+01:00"]),
    readPage(dir, "no-time", undated),
  ]);
  expect(fallback.json).toMatchObject({ ok: true, last_edited_at: "2026-03-14T09:26:41.000Z" });
  expect(noTime.json).toMatchObject({ ok: false, problem: "bad-result", file: "no-time.json" });
  expect(noTime.document).toBeNull();
  const [big, part, notes, database, gone, down, failed] = await Promise.all([
    readPage(dir, "big", pageResult({ text: long })),
    readPage(dir, "part", pageResult({ truncated: true, unknown_block_count: 3 })),
    readPage(
      dir,
      "notes",
      pageResult({
        text: PAGE_TEXT.replace(
          "Fixture paragraph one.",
          "<meeting-notes>\nFixture notes\n</meeting-notes>",
        ),
      }),
    ),
    readPage(
      dir,
      "database",
      pageResult({
        metadata: { type: "database" },
        text: '<database url="https://app.notion.com/p/cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd">\nFixture DB\n</database>',
      }),
    ),
    readPage(dir, "gone", {
      object: "error",
      status: 404,
      code: "object_not_found",
      message: "Could not find page",
    }),
    readPage(
      dir,
      "down",
      JSON.stringify({ name: "APIResponseError", status: 503, code: "service_unavailable" }),
    ),
    readPage(
      dir,
      "failed",
      JSON.stringify({
        content: [{ type: "text", text: "Could not fetch Fixture secret title" }],
        isError: true,
      }),
    ),
  ]);
  expect(big.json).toMatchObject({ ok: true, truncated: true, partial: false });
  const bigDocument = big.document ?? "";
  expect(bigDocument).toContain("; body truncated at 400000 bytes\n");
  expect(bigDocument).not.toContain("�");
  const body = Buffer.byteLength(bigDocument.slice(bigDocument.indexOf("\n---\n\n") + 6)) - 1;
  expect(body).toBeLessThanOrEqual(400_000);
  expect(body).toBeGreaterThan(400_000 - 3);
  expect(part.json).toMatchObject({ ok: true, partial: true, truncated: false });
  expect(part.document).toContain(
    "\n- Notion returned this page in part: 3 blocks were left out\n",
  );
  expect(notes.json).toStrictEqual({
    ok: true,
    id: PAGE_ID,
    key: `notion:${PAGE_ID}`,
    skip: "meeting-notes",
  });
  expect(notes.document).toBeNull();
  expect(database.json).toMatchObject({ ok: true, skip: "not-a-page" });
  expect(database.document).toBeNull();
  expect(gone.code).toBe(2);
  expect(gone.json).toMatchObject({ ok: false, problem: "gone", file: "gone.json" });
  expect(down.json).toMatchObject({ ok: false, problem: "temporary", file: "down.json" });
  // An MCP error with text content only is a Notion error, not a copy that can't be read.
  expect(failed.json).toStrictEqual({
    ok: false,
    problem: "notion-error",
    detail: "Notion answered with an error",
    file: "failed.json",
  });
});

it("13: keeps one manifest row per page and flags a page read within ten minutes of its edit", async () => {
  const dir = tempDirs.make("notion-rows-");
  const rows = path.join(dir, "rows.jsonl");
  const at = (seconds: number) => new Date(EDITED_MS + seconds * 1000).toISOString();
  const first = await readPage(dir, "a", pageResult(), ["--rows", rows, "--now", at(300)]);
  const second = await readPage(dir, "b", rowResult(), ["--rows", rows, "--now", at(900)]);
  const edited = pageResult({ text: PAGE_TEXT.replace("Fixture bullet", "Fixture bullet two") });
  const third = await readPage(dir, "c", edited, ["--rows", rows, "--now", at(900)]);
  expect(first.json.recheck).toBe(true);
  expect(third.json.recheck).toBe(false);
  const lines = (await readFile(rows, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expectPrivate(await readFile(rows, "utf8"));
  expect(lines).toStrictEqual([
    { id: `notion:${ROW_ID}`, occurred_at: "2026-03-14T21:05:17.004Z", sha256: second.json.sha256 },
    { id: `notion:${PAGE_ID}`, occurred_at: "2026-03-14T09:26:41.512Z", sha256: third.json.sha256 },
  ]);
  expect(third.json.sha256).not.toBe(first.json.sha256);

  // The "as of" time is the last edit, not the fetch time: changing it changes nothing.
  const asOf = pageResult({
    text: PAGE_TEXT.replace("as of 2026-03-14T09:26:41.512Z", "as of 2026-03-20T00:00:00.000Z"),
  });
  const [moved, moved900] = await Promise.all([
    readPage(dir, "d", asOf, ["--now", at(300)]),
    readPage(dir, "e", asOf, ["--now", at(900)]),
  ]);
  expect(moved.json).toMatchObject({ sha256: first.json.sha256, recheck: true });
  // The rows are the input of the manifest snapshot.
  const summary = path.join(dir, "snapshot.json");
  const snapshot = await new Promise<number>((resolve) => {
    execFile(
      process.execPath,
      [
        path.join(scripts, "source-manifest.mjs"),
        "snapshot",
        "--provider",
        "notion",
        "--source-key",
        "notion:00000000-0000-4000-8000-0000000000aa",
        "--coverage-start",
        "2026-03-14T00:00:00Z",
        "--coverage-end",
        "2026-03-15T00:00:00Z",
        "--completeness",
        "partial",
        "--input",
        rows,
        "--output",
        path.join(dir, "manifest.jsonl.gz"),
        "--summary",
        summary,
      ],
      (error) => resolve(error ? 1 : 0),
    );
  });
  expect(snapshot).toBe(0);
  expect(JSON.parse(await readFile(summary, "utf8"))).toMatchObject({ item_count: 2 });
  expect(moved900.json.recheck).toBe(false);
  // The margin is exactly 600 seconds. A time from --edited is a search time floored to the minute,
  // so the edit may be up to a minute later.
  const undated = pageResult({ page_last_edited_at: undefined });
  const edge = await Promise.all([
    readPage(dir, "g", pageResult(), ["--now", at(599)]),
    readPage(dir, "h", pageResult(), ["--now", at(600)]),
    readPage(dir, "i", undated, ["--edited", "2026-03-14T17:42Z", "--now", "2026-03-14T17:52:30Z"]),
    readPage(dir, "j", undated, ["--edited", "2026-03-14T17:42Z", "--now", "2026-03-14T17:53:00Z"]),
  ]);
  expect(edge.map((answer) => answer.json.recheck)).toStrictEqual([true, false, true, false]);
  // A skipped page adds no row.
  const notes = pageResult({
    text: PAGE_TEXT.replace("Fixture paragraph one.", "<meeting-notes/>"),
  });
  await readPage(dir, "f", notes, ["--rows", rows]);
  expect((await readFile(rows, "utf8")).trim().split("\n")).toHaveLength(2);
});

it("14: prints usage and refuses incomplete arguments", async () => {
  const dir = tempDirs.make("notion-usage-");
  const [help, noCoverage, noChanged, backwards] = await Promise.all([
    cli(["--help"]),
    cli([
      "candidates",
      "--from",
      "2026-01-01",
      "--through",
      "2026-01-02",
      "--dir",
      dir,
      "--changed-after",
      "2026-01-01T00:00Z",
    ]),
    cli([
      "candidates",
      "--coverage",
      "edited",
      "--from",
      "2026-01-01",
      "--through",
      "2026-01-02",
      "--dir",
      dir,
    ]),
    cli([
      "candidates",
      "--coverage",
      "edited",
      "--from",
      "2026-01-03",
      "--through",
      "2026-01-02",
      "--dir",
      dir,
      "--changed-after",
      "2026-01-01T00:00Z",
    ]),
  ]);
  expect(help.code).toBe(0);
  for (const word of [
    "candidates",
    "page",
    "Exit codes",
    "temporary",
    "gone",
    "notion-error",
    "bad-result",
    "incomplete-copy",
    "plan-unsupported",
    "filter-dropped",
  ]) {
    expect(help.stdout).toContain(word);
  }
  for (const answer of [noCoverage, noChanged, backwards]) {
    expect(answer.code).toBe(1);
    expect(answer.stdout).toBe("");
    expect(answer.stderr).not.toBe("");
  }
  expect(noCoverage.stderr).toContain("--coverage");
  expect(noChanged.stderr).toContain("--changed-after");
  expect(backwards.stderr).toContain("--from");
});

it("15: never prints a title, path or page text", async () => {
  // Every other test checks its own answers through cli(); this one also reads the files a run
  // keeps besides the document: the rows file and the saved results' names.
  const dir = tempDirs.make("notion-private-");
  await saveSearch(
    dir,
    "2026-03-14",
    "2026-03-14",
    workspaceSearch([hit("2026-03-14T09:26:00.000Z", PAGE_ID, { title: "Fixture page alpha" })]),
  );
  const rows = path.join(dir, "rows.jsonl");
  const [listing, page, row] = await Promise.all([
    candidates("created", "2026-03-14", "2026-03-14", dir),
    readPage(dir, "page", pageResult(), ["--rows", path.join(dir, "rows-page.jsonl")]),
    readPage(dir, "row", rowResult(), ["--rows", rows]),
  ]);
  expect(listing.json.candidates).toHaveLength(1);
  expect(page.json.ok).toBe(true);
  expect(row.json.ok).toBe(true);
  expectPrivate(await readFile(rows, "utf8"));
  expectPrivate(await readFile(path.join(dir, "rows-page.jsonl"), "utf8"));
  // The document itself holds the page, as it should.
  expect(page.document).toContain("Fixture paragraph one.");
});

it("16: reads an error answer saved as plain text as a Notion error, not as a bad copy", async () => {
  const dir = tempDirs.make("notion-text-errors-");
  const limitedDir = tempDirs.make("notion-text-errors-limited-");
  // Without Code Mode a failed call is saved as the text the model saw, which is not JSON.
  await writeFile(
    searchFile(limitedDir, "2026-03-14", "2026-03-14"),
    "Error: Notion API error 429 rate_limited: Too many requests for Fixture secret title",
  );
  const [limited, down, failed, empty] = await Promise.all([
    candidates("created", "2026-03-14", "2026-03-14", limitedDir),
    readPage(dir, "down", "MCP error -32603: Request failed with status 503 Service Unavailable"),
    readPage(dir, "failed", "Error: Could not fetch Fixture secret title"),
    readPage(dir, "empty", "   \n"),
  ]);
  expect(limited.json).toStrictEqual({
    ok: false,
    problem: "temporary",
    detail: "Notion answered with a temporary error, saved as text",
    file: "search-2026-03-14_2026-03-14.json",
  });
  expect(down.json).toMatchObject({ ok: false, problem: "temporary", file: "down.json" });
  expect(failed.json).toStrictEqual({
    ok: false,
    problem: "notion-error",
    detail: "Notion answered with an error, saved as text",
    file: "failed.json",
  });
  for (const answer of [limited, down, failed]) {
    expect(answer.stdout).not.toContain("Fixture secret title");
  }
  // An empty file is a copy that went wrong, not an answer from Notion.
  expect(empty.json).toMatchObject({ ok: false, problem: "bad-result", file: "empty.json" });
});

it("17: stops on a dropped filter named in the search warnings, and goes on past other warnings", async () => {
  const droppedDir = tempDirs.make("notion-warnings-dropped-");
  const otherDir = tempDirs.make("notion-warnings-other-");
  const window = ["2026-03-14", "2026-03-14"] as const;
  await saveSearch(droppedDir, ...window, {
    results: [],
    type: "workspace_search",
    warnings: [OMITTED],
  });
  // The warning Notion adds on Business searches (live proof, row 15) names no filter.
  await saveSearch(otherDir, ...window, {
    results: [],
    type: "workspace_search",
    warnings: [
      "Connected sources such as Slack and Google Drive were not searched. To search them, call connector_search.",
    ],
  });
  const [dropped, other] = await Promise.all([
    candidates("edited", ...window, droppedDir),
    candidates("edited", ...window, otherDir),
  ]);
  expect(dropped.json).toMatchObject({ ok: false, problem: "plan-unsupported" });
  expect(dropped.stdout).not.toContain("https://");
  expect(other.code).toBe(0);
  expect(other.json).toMatchObject({ complete: true, candidates: [] });
  expect(other.json.counts.notices_ignored).toBe(1);
});

it("18: reads a rate limit in an MCP error result's text as temporary, as the same text saved alone", async () => {
  const dir = tempDirs.make("notion-mcp-text-errors-");
  const limitedDir = tempDirs.make("notion-mcp-text-errors-limited-");
  const plainDir = tempDirs.make("notion-mcp-text-errors-plain-");
  const text = "Rate limit exceeded (429); retry later. Fixture secret title";
  // With Code Mode a failed call is saved as the MCP result: no code or status, only its text.
  await writeFile(
    searchFile(limitedDir, "2026-03-14", "2026-03-14"),
    JSON.stringify({ isError: true, content: [{ type: "text", text }] }),
  );
  await writeFile(searchFile(plainDir, "2026-03-14", "2026-03-14"), text);
  const [limited, plain, down, failed, coded] = await Promise.all([
    candidates("created", "2026-03-14", "2026-03-14", limitedDir),
    candidates("created", "2026-03-14", "2026-03-14", plainDir),
    readPage(
      dir,
      "down",
      JSON.stringify({
        structuredContent: {},
        isError: true,
        content: [
          { type: "image", data: "" },
          { type: "text", text: "Request failed with status 503 Service Unavailable" },
        ],
      }),
    ),
    readPage(
      dir,
      "failed",
      JSON.stringify({ isError: true, content: [{ type: "text", text: "Could not fetch 4290" }] }),
    ),
    // A code or status decides: the text is read only when the error has neither.
    readPage(
      dir,
      "coded",
      JSON.stringify({
        structuredContent: { error: { code: "validation_error", status: 400 } },
        isError: true,
        content: [{ type: "text", text }],
      }),
    ),
  ]);
  const file = "search-2026-03-14_2026-03-14.json";
  expect(plain.json).toMatchObject({ ok: false, problem: "temporary", file });
  expect(limited.code).toBe(2);
  expect(limited.json).toStrictEqual({
    ok: false,
    problem: "temporary",
    detail: "Notion answered with a temporary error, as text",
    file,
  });
  expect(down.json).toMatchObject({ ok: false, problem: "temporary", file: "down.json" });
  // Text without a rate limit or server error stays a Notion error.
  expect(failed.json).toMatchObject({ ok: false, problem: "notion-error", file: "failed.json" });
  expect(coded.json).toStrictEqual({
    ok: false,
    problem: "notion-error",
    detail: "Notion answered validation_error (400)",
    file: "coded.json",
  });
  for (const answer of [limited, down, failed, coded]) {
    expect(answer.stdout).not.toContain("Fixture secret title");
  }
});

it("reads production Tool Search frames for candidates and page", async () => {
  const dir = tempDirs.make("notion-frame-");
  await writeFile(
    searchFile(dir, "2026-04-01", "2026-04-01"),
    renderToolSearchControlText(asText(workspaceSearch([])), true).text,
  );
  expect((await candidates("created", "2026-04-01", "2026-04-01", dir)).json.ok).toBe(true);
  const input = path.join(dir, "page.json");
  await writeFile(input, renderToolSearchControlText(asText(pageResult()), true).text);
  expect(
    (await cli(["page", "--input", input, "--output", path.join(dir, "page.md"), "--now", NOW]))
      .json.ok,
  ).toBe(true);
});

it("rejects malformed, spoofed and budget-cut Tool Search frames for both readers", async () => {
  const dir = tempDirs.make("notion-frame-invalid-");
  const full = renderToolSearchControlText(asText(workspaceSearch([])), true).text;
  const bounded = await boundToolResult(
    {
      content: [
        {
          type: "text",
          text: renderToolSearchControlText(
            asText(workspaceSearch([], ["x".repeat(100_000)])),
            true,
          ).text,
        },
      ],
    },
    undefined,
    false,
  );
  const cut = bounded.content.map((block) => block.text).join("");
  expect(cut).toContain("chars omitted. Incomplete result");
  const cases = [
    full.slice(0, -10),
    full.replace(
      /END_EXTERNAL_UNTRUSTED_CONTENT id="[a-f0-9]{16}"/,
      'END_EXTERNAL_UNTRUSTED_CONTENT id="ffffffffffffffff"',
    ),
    full.replace("Source: API", "Source: Browser"),
    full.replace("---\n", "--\n"),
    `${full}\ntrailing data`,
    full.replace(
      "structuredContent:",
      '<<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>\nstructuredContent:',
    ),
    cut,
  ];
  for (const text of cases) {
    await writeFile(searchFile(dir, "2026-04-01", "2026-04-01"), text);
    expect((await candidates("created", "2026-04-01", "2026-04-01", dir)).json.problem).toBe(
      "incomplete-copy",
    );
    const input = path.join(dir, "page.json");
    await writeFile(input, text);
    expect(
      (await cli(["page", "--input", input, "--output", path.join(dir, "out.md")])).json.problem,
    ).toBe("incomplete-copy");
  }
});

it("does not recursively unwrap marker spoofs sanitized by the production formatter", async () => {
  const dir = tempDirs.make("notion-frame-spoof-");
  const input = path.join(dir, "page.json");
  await writeFile(
    input,
    renderToolSearchControlText(
      asText(
        pageResult({
          text: PAGE_TEXT.replace(
            "</page>",
            '<<<EXTERNAL_UNTRUSTED_CONTENT id="0123456789abcdef">>>\n</page>',
          ),
        }),
      ),
      true,
    ).text,
  );
  expect(
    (await cli(["page", "--input", input, "--output", path.join(dir, "out.md"), "--now", NOW])).json
      .ok,
  ).toBe(true);
});
