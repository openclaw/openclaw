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

function messageExcerpt(snippet: string, search: string, archived = false) {
  const row: GatewaySessionRow = {
    key: "agent:main:photos",
    kind: "direct",
    updatedAt: 1,
    archived,
  };
  const page = {
    results: [
      {
        sessionId: "photos",
        sessionKey: row.key,
        messageId: "match",
        role: "assistant" as const,
        score: 1,
        snippet,
        timestamp: 1,
      },
    ],
    sessions: archived ? [row] : [],
  };
  const [item] = buildCommandPaletteSessionItems({
    visibleRows: archived ? [] : [row],
    visibleKeys: new Set(archived ? [] : [row.key]),
    transcriptResult: archived ? null : page,
    archivedMessages: archived ? page : null,
    search,
  });
  return item?.description;
}

it("keeps the matched word in the shown part of a long excerpt", () => {
  const description = messageExcerpt(
    "… 3. **Monthly restore test.** Pick ten random photos and open them from the copy.\n\n## The nightly job\n\n```bash\n#!/usr/bin/env bash\nset -euo pipefail\nsrc=/volume1/photos\ndst=/volume2/backup/photos\nrestic -r backup --tag nightly …",
    "restic",
  );
  expect(description).toContain("restic");
  expect(description?.startsWith("… ")).toBe(true);
  expect(description!.length).toBeLessThanOrEqual(160);
  expect(description!.indexOf("restic")).toBeLessThanOrEqual(22);
});

it("keeps the start when the matched word already fits early in a long excerpt", () => {
  const description = messageExcerpt(
    `Start with restic notes before continuing ${"filler ".repeat(30)}end.`,
    "restic",
  );
  expect(description?.startsWith("Start with restic notes")).toBe(true);
  expect(description?.endsWith("…")).toBe(true);
  expect(description!.length).toBe(160);
});

it("keeps the start for the first valid prefix match instead of jumping to a later exact word", () => {
  const description = messageExcerpt(
    `restic backup notes ${"filler ".repeat(30)}take a rest later.`,
    "rest",
  );
  expect(description?.startsWith("restic backup notes")).toBe(true);
  expect(description?.endsWith("…")).toBe(true);
});

it("keeps the start when a multi-word prefix match starts within the early window", () => {
  const snippet =
    "The copperfinch observatory uses cross-agent message routing beside the violet lantern.";
  expect(messageExcerpt(snippet, "cross agent message rout")).toBe(snippet);
});

it.each([
  ["prefix", `${"filler ".repeat(30)}communication settings`, "communi", "communication"],
  [
    "multi-word prefix",
    `Early session note. ${"filler ".repeat(30)}Session communication starts Monday.`,
    "session communi",
    "Session communication",
  ],
  ["accented query", `${"filler ".repeat(30)}meet at the cafe later`, "café", "cafe"],
  [
    "decomposed accent",
    `${"filler ".repeat(30)}Mu\u0308nchen travel guide`,
    "München",
    "Mu\u0308nchen",
  ],
  ["Greek sigma", `${"filler ".repeat(30)}περίοδος ος`, "οσ", "ος"],
  ["case expansion before match", `${"İstanbul ".repeat(25)}restic backup`, "restic", "restic"],
  [
    "partial words",
    `Court fees earlier. ${"filler ".repeat(30)}courtyard deposit due`,
    "court dep",
    "courtyard deposit",
  ],
  [
    "typo fallback",
    `Early context here. ${"filler ".repeat(30)}communication guide`,
    "communicatoin",
    "communication",
  ],
  [
    "exact over typo",
    `A rustic cabin note. ${"filler ".repeat(30)}restic nightly backup`,
    "restic",
    "restic",
  ],
  ["CJK substring", `${"filler ".repeat(30)}前置き日本語テスト完了`, "テスト", "テスト"],
  ["narrow viewport match", `${"word ".repeat(20)}restic backup`, "restic", "restic"],
  ["wide letters ending at 70", `${"W".repeat(63)} restic backup`, "restic", "restic"],
  [
    "spaced wide letters ending at 70",
    `${"WWWW ".repeat(12)}WWW restic backup`,
    "restic",
    "restic",
  ],
])("shifts the excerpt window for %s", (_label, snippet, search, expected) => {
  const description = messageExcerpt(snippet, search);
  expect(description).toContain(expected);
  expect(description!.indexOf(expected)).toBeLessThanOrEqual(22);
});

it("applies the same excerpt window to archived message hits", () => {
  const description = messageExcerpt(
    `${"filler ".repeat(30)}restic archive verification`,
    "restic",
    true,
  );
  expect(description).toContain("restic");
  expect(description!.indexOf("restic")).toBeLessThanOrEqual(22);
});

it("never splits surrogate pairs when cropping either end of an excerpt", () => {
  const aroundStart = messageExcerpt(`${"😀".repeat(100)}restic${"🚀".repeat(100)}`, "restic");
  expect(aroundStart).toContain("restic");
  expect(aroundStart!.isWellFormed()).toBe(true);
  expect(aroundStart!.length).toBeLessThanOrEqual(160);
});
