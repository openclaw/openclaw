import { expect, it } from "vitest";
import type { GatewaySessionRow } from "../api/types.ts";
import { pageDestination } from "./command-palette-navigation.ts";
import { buildCommandPaletteSessionItems } from "./command-palette-session-search.ts";

it("opens the current chat for a shared title and the original chat for its own message", () => {
  const source: GatewaySessionRow = {
    key: "agent:main:dashboard:source",
    sessionId: "original",
    displayName: "Birch Ledger",
    kind: "direct",
  };
  const copy: GatewaySessionRow = {
    ...source,
    key: "agent:main:dashboard:current",
    sessionId: "current",
    workflowContinuation: true,
    forkSource: { sessionKey: source.key, sessionId: "original" },
  };
  const fork = {
    ...copy,
    key: "agent:main:dashboard:fork",
    sessionId: "fork",
    workflowContinuation: undefined,
  };
  const visibleRows = [source, copy, fork];
  const visibleKeys = new Set(visibleRows.map((row) => row.key));
  const items = buildCommandPaletteSessionItems({
    visibleRows,
    visibleKeys,
    search: "Birch Ledger",
    transcriptResult: null,
  });
  expect(items.map((item) => item.session?.key)).toEqual([copy.key, fork.key]);
  const [titleOnly] = buildCommandPaletteSessionItems({
    visibleRows: [{ ...source, backgroundChatKey: copy.key }],
    visibleKeys: new Set([source.key]),
    search: "Birch Ledger",
    transcriptResult: null,
  });
  const scope = { basePath: "", defaultAgentId: "main", mainKey: "main" };
  expect(pageDestination(titleOnly!, scope)?.href).toBe("/chat/main/dashboard/current");
  const match = {
    sessionId: "original",
    sessionKey: source.key,
    messageId: "result",
    role: "assistant" as const,
    score: 1,
    snippet: "Birch Ledger shows 214 boxes.",
    timestamp: 1,
  };
  const hits = (results: (typeof match)[]) =>
    buildCommandPaletteSessionItems({
      visibleRows,
      visibleKeys,
      search: "Birch Ledger",
      transcriptResult: { results, sessions: [source, copy] },
    });
  expect(hits([match])).toMatchObject([
    { category: "chats", session: { key: copy.key } },
    { category: "chats", session: { key: fork.key } },
    { category: "messages", messageHit: match, session: { key: source.key } },
  ]);
  const message = { ...titleOnly!, messageHit: match };
  expect(pageDestination(message, scope)?.href).toContain(
    "/chat/main/dashboard/source?message=result",
  );
  const inherited = { ...match, sessionId: "current", sessionKey: copy.key };
  expect(hits([match, inherited]).map((item) => item.session?.key)).toEqual([copy.key, fork.key]);
  const reply = { ...match, messageId: "reply", score: 0.5 };
  expect(hits([match, inherited, reply]).at(-1)?.messageHit).toEqual(reply);
});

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
