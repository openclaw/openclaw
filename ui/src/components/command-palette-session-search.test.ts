import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import {
  buildCommandPaletteSessionItems,
  searchPaletteWords,
} from "./command-palette-session-search.ts";

it("fills a missing title without replacing the listed session or borrowing an older title", () => {
  const row: GatewaySessionRow = {
    key: "agent:main:dashboard:distant",
    kind: "direct",
    sessionId: "current",
    updatedAt: 2,
  };
  const items = (sessionId: string) =>
    buildCommandPaletteSessionItems({
      visibleRows: [row],
      visibleKeys: new Set([row.key]),
      transcriptResult: {
        results: [
          {
            sessionId,
            sessionKey: row.key,
            messageId: "match",
            role: "user",
            score: 1,
            snippet: "The observatory opens Friday.",
            timestamp: 1,
          },
        ],
        sessions: [{ ...row, sessionId, derivedTitle: "Plan the observatory", updatedAt: 1 }],
      },
      search: "observatory",
    });
  expect(items("current")).toMatchObject([
    {
      label: "Plan the observatory",
      action: `session:${row.key}`,
      category: "messages",
      description: "The observatory opens Friday.",
      session: { updatedAt: 2 },
    },
  ]);
  expect(items("replaced")[0]?.label).not.toBe("Plan the observatory");
});

it.each([
  ["München", "München travel", "Mu\u0308nchen"],
  ["οσ", "ΟΣ travel", "ος"],
])("ranks the equivalent exact title above a newer prefix for %s", (search, prefix, exact) => {
  const visibleRows: GatewaySessionRow[] = [
    { key: "agent:main:prefix", kind: "direct", displayName: prefix, updatedAt: 2 },
    { key: "agent:main:exact", kind: "direct", displayName: exact, updatedAt: 1 },
  ];
  const items = buildCommandPaletteSessionItems({
    visibleRows,
    visibleKeys: new Set(visibleRows.map((row) => row.key)),
    transcriptResult: null,
    search,
  });

  expect(items.map(({ action, label }) => ({ action, label }))).toEqual([
    { action: "session:agent:main:exact", label: exact },
    { action: "session:agent:main:prefix", label: prefix },
  ]);
});

it("ranks sigma-equivalent literal metadata without a matching title", () => {
  const visibleRows: GatewaySessionRow[] = [
    {
      key: "agent:main:prefix",
      kind: "direct",
      displayName: "Newer",
      model: "ΟΣ-more",
      updatedAt: 2,
    },
    { key: "agent:main:exact", kind: "direct", displayName: "Older", model: "ος", updatedAt: 1 },
  ];
  const items = buildCommandPaletteSessionItems({
    visibleRows,
    visibleKeys: new Set(visibleRows.map((row) => row.key)),
    transcriptResult: null,
    search: "οσ",
  });
  expect(items.map((item) => item.action)).toEqual([
    "session:agent:main:exact",
    "session:agent:main:prefix",
  ]);
});

it("orders sessions by exact title, then recency, regardless of where the words fall", () => {
  const visibleRows: GatewaySessionRow[] = [
    { key: "agent:main:old-prefix", kind: "direct", displayName: "Voice notes", updatedAt: 1 },
    {
      key: "agent:main:new-middle",
      kind: "direct",
      displayName: "Fix the voice bug",
      updatedAt: 3,
    },
    { key: "agent:main:exact", kind: "direct", displayName: "Voice", updatedAt: 2 },
  ];
  const items = buildCommandPaletteSessionItems({
    visibleRows,
    visibleKeys: new Set(visibleRows.map((row) => row.key)),
    transcriptResult: null,
    search: "voice",
  });
  expect(items.map((item) => item.label)).toEqual(["Voice", "Fix the voice bug", "Voice notes"]);
});

it("keeps the newest result and a concise title behind a page of recent updates", () => {
  const visibleRows = Array.from({ length: 11 }, (_, index) => ({
    key: `agent:main:${index}`,
    kind: "direct" as const,
    displayName: index === 10 ? "Plan for Orchard" : `Orchard weekly update ${index}`,
    updatedAt: 11 - index,
  }));
  visibleRows.push({
    key: "agent:main:exact",
    kind: "direct",
    displayName: "Orchard",
    updatedAt: 0,
  });
  const items = buildCommandPaletteSessionItems({
    visibleRows,
    visibleKeys: new Set(visibleRows.map((row) => row.key)),
    transcriptResult: null,
    search: "orchard",
  });
  expect(items.slice(0, 4).map((item) => item.label)).toEqual([
    "Orchard",
    "Orchard weekly update 0",
    "Plan for Orchard",
    "Orchard weekly update 1",
  ]);
});

it("adds at most three archived sessions whose titles match, in their own group", () => {
  const archived = (key: string, displayName: string, updatedAt: number, model?: string) => ({
    key: `agent:main:${key}`,
    kind: "direct" as const,
    displayName,
    updatedAt,
    archived: true,
    ...(model ? { model } : {}),
  });
  const items = buildCommandPaletteSessionItems({
    visibleRows: [],
    visibleKeys: new Set(),
    transcriptResult: null,
    archivedRows: [
      archived("model-only", "Unrelated", 9, "voice-model"),
      archived("older", "Old voice notes", 1),
      archived("newer", "Voice memo", 7),
      archived("newest", "Voice draft", 8),
      archived("exact", "Voice", 2),
    ],
    search: "voice",
  });
  expect(items.map((item) => [item.label, item.category])).toEqual([
    ["Voice", "archived"],
    ["Voice draft", "archived"],
    ["Voice memo", "archived"],
  ]);
});

function messagePage(snippet: string) {
  const row: GatewaySessionRow = { key: "agent:main:chat", kind: "direct", updatedAt: 1 };
  return {
    results: [
      {
        sessionId: "chat",
        sessionKey: row.key,
        messageId: "message",
        role: "user" as const,
        score: 1,
        snippet,
        timestamp: 1,
      },
    ],
    sessions: [row],
  };
}

function excerpts(
  search: string,
  transcriptResult: Parameters<typeof buildCommandPaletteSessionItems>[0]["transcriptResult"],
) {
  const [item] = buildCommandPaletteSessionItems({
    visibleRows: [],
    visibleKeys: new Set(),
    transcriptResult,
    search,
  });
  return { wide: item!.description!, narrow: item!.narrowDescription! };
}

const filler = "review the backup schedule notes ";

it.each([
  ["a late word", "restic", `${filler.repeat(7)}restic tail`, "restic"],
  ["an unfinished word", "rest", `${filler.repeat(7)}restic tail`, "restic"],
  ["an accented word", "cafe", `${filler.repeat(7)}café at noon`, "café"],
  ["a whole phrase", "sync.photos", `photos ${filler.repeat(7)}sync.photos now`, "sync.photos"],
  [
    "a whole word before the last one",
    "car seat",
    `${"scar cargo ".repeat(18)}car seat`,
    "car seat",
  ],
  ["text without spaces", "青森", `${"あ".repeat(165)}青森県完了`, "青森"],
  ["CJK inside spaced text", "青森", `${filler.repeat(7)}前置き青森県完了`, "青森"],
  [
    "a decomposed spelling",
    "レポート",
    `${"あ".repeat(165)}${"レポート".normalize("NFD")}完了`,
    "レポート".normalize("NFD"),
  ],
  [
    "a word inside a link",
    "vault",
    `${filler.repeat(7)}[open the vault](https://example.com)`,
    "vault",
  ],
  ["line breaks", "restic", `${"step\n\n".repeat(40)}restic\nrun`, "restic run"],
  ["a long word", "x".repeat(20), `${filler.repeat(7)}${"x".repeat(300)}`, "x".repeat(60)],
])("shows %s that sits late in a message", (_name, search, snippet, expected) => {
  const shown = excerpts(search, messagePage(snippet));
  for (const text of [shown.wide, shown.narrow]) {
    expect(text.startsWith("…")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(160);
    expect(text).toContain(expected);
    expect(text.indexOf(expected)).toBeLessThanOrEqual(41);
  }
});

it.each([
  ["a visible match", "restic", `restic ${filler.repeat(8)}`],
  ["the earlier of two words", "restic vault", `vault ${filler.repeat(8)}restic`],
  ["CJK inside a word before a whole one", "青森", `県青森 ${filler.repeat(8)}青森`],
  ["the typed part of a long word", "log", `see log${"x".repeat(300)}`],
  ["a word the browser cannot place", "zebra", filler.repeat(8)],
])("keeps the opening for %s", (_name, search, snippet) => {
  const opening = `${snippet.trim().slice(0, 159)}…`;
  expect(excerpts(search, messagePage(snippet))).toEqual({ wide: opening, narrow: opening });
});

it("moves only the narrow excerpt when a wide row already shows the match", () => {
  const snippet = `${filler.repeat(3)}restic ${filler.repeat(8)}`;
  const shown = excerpts("restic", messagePage(snippet));
  expect(shown.wide).toBe(`${snippet.slice(0, 159)}…`);
  expect(shown.narrow).toMatch(/^….{1,40}restic /u);
});

it("keeps an emoji whole where the excerpt starts", () => {
  const family = "👩‍👩‍👧‍👦";
  const shown = excerpts("青森", messagePage(`${family.repeat(40)}青森`));
  expect(shown.narrow).toBe(`…${family.repeat(14)}青森`);
});

it.each([
  [
    "retsic",
    "ret",
    `${filler.repeat(7)}restic ${filler.repeat(4)}retry tomorrow`,
    /^….{1,40}restic /u,
  ],
  ["last ferri", "fer", `ferry tickets ${filler.repeat(7)}last call`, /^ferry tickets /u],
])(
  "finds the mistyped search %s and shows the word it meant",
  async (search, half, snippet, shown) => {
    const page = messagePage(snippet);
    const found = await searchPaletteWords(
      search,
      async () => null,
      async (query) => (query === half ? page : null),
    );
    const { wide, narrow } = excerpts(search, { ...page, ...found!.transcriptResult });
    expect(wide).toMatch(shown);
    expect(narrow).toMatch(shown);
  },
);
