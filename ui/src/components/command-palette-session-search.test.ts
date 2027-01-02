import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { buildCommandPaletteSessionItems } from "./command-palette-session-search.ts";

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

it("keeps a late match inside the message excerpt", () => {
  const row: GatewaySessionRow = {
    key: "agent:main:dashboard:distant",
    kind: "direct",
    sessionId: "current",
    updatedAt: 2,
  };
  const lead = "Run the nightly checklist for the vault, then follow the steps below. ";
  const snippet = `${lead.repeat(3)}restic backup --tag nightly /srv/data${" Keep the restore drill notes next to the schedule.".repeat(2)}`;
  const items = buildCommandPaletteSessionItems({
    visibleRows: [row],
    visibleKeys: new Set([row.key]),
    transcriptResult: {
      results: [
        {
          sessionId: "current",
          sessionKey: row.key,
          messageId: "match",
          role: "assistant",
          score: 1,
          snippet,
          timestamp: 1,
        },
      ],
      sessions: [{ ...row, sessionId: "current", derivedTitle: "Backup checklist", updatedAt: 1 }],
    },
    search: "restic",
  });
  const description = items.find((item) => item.category === "messages")?.description ?? "";
  expect(description).toContain("restic");
  expect(description.length).toBeLessThanOrEqual(160);
  expect(description.startsWith("…")).toBe(true);
});

it("keeps the leading excerpt when the snippet does not contain the query", () => {
  const row: GatewaySessionRow = {
    key: "agent:main:dashboard:distant",
    kind: "direct",
    sessionId: "current",
    updatedAt: 2,
  };
  const snippet = "alpha ".repeat(60).trim();
  const items = buildCommandPaletteSessionItems({
    visibleRows: [row],
    visibleKeys: new Set([row.key]),
    transcriptResult: {
      results: [
        {
          sessionId: "current",
          sessionKey: row.key,
          messageId: "match",
          role: "assistant",
          score: 1,
          snippet,
          timestamp: 1,
        },
      ],
      sessions: [{ ...row, sessionId: "current", updatedAt: 1 }],
    },
    search: "zzzz",
  });
  expect(items.find((item) => item.category === "messages")?.description).toBe(
    `${snippet.slice(0, 159)}…`,
  );
});

function messageDescription(snippet: string, search: string) {
  const row: GatewaySessionRow = {
    key: "agent:main:dashboard:distant",
    kind: "direct",
    sessionId: "current",
    updatedAt: 2,
  };
  const items = buildCommandPaletteSessionItems({
    visibleRows: [row],
    visibleKeys: new Set([row.key]),
    transcriptResult: {
      results: [
        {
          sessionId: "current",
          sessionKey: row.key,
          messageId: "match",
          role: "assistant",
          score: 1,
          snippet,
          timestamp: 1,
        },
      ],
      sessions: [{ ...row, sessionId: "current", updatedAt: 1 }],
    },
    search,
  });
  return items.find((item) => item.category === "messages")?.description ?? "";
}

it("finds an accent-folded match after the leading window", () => {
  const snippet = `${"alpha ".repeat(30)}café opens at noon${" and closes late".repeat(6)}`;
  const description = messageDescription(snippet, "cafe");
  expect(description).toContain("café");
  expect(description.length).toBeLessThanOrEqual(160);
  expect(description.startsWith("…")).toBe(true);
});

it("finds a typo-recovered match after the leading window", () => {
  const snippet = `${"alpha ".repeat(30)}Lisbon trip${" and follow-up notes".repeat(6)}`;
  const description = messageDescription(snippet, "Lisobn");
  expect(description).toContain("Lisbon");
  expect(description.length).toBeLessThanOrEqual(160);
});

it("matches the whole word instead of a longer word containing the query", () => {
  const snippet = `${"alpha ".repeat(30)}scar tissue${" filler words".repeat(5)} car seat${" tail".repeat(6)}`;
  const description = messageDescription(snippet, "car");
  expect(description).toContain("car seat");
  expect(description).not.toContain("scar");
  expect(description.length).toBeLessThanOrEqual(160);
});

it("keeps a match that already fits the leading excerpt", () => {
  const identifier = "x".repeat(159);
  const snippet = `${identifier}${" trailing context".repeat(4)}`;
  expect(messageDescription(snippet, identifier)).toBe(`${identifier}…`);
});
