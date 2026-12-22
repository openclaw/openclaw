import { expect, it, vi } from "vitest";
import { openNodeSqliteDatabase } from "../../infra/node-sqlite.js";
import * as admission from "../../infra/sqlite-database-admission.js";
import { readModelContextNavigationPages } from "./session-model-context-pages.js";
import type { ContextEntry } from "./session-model-context-window.js";

it("reads page receipts only for occupied sparse navigation pages", () => {
  using database = openNodeSqliteDatabase(":memory:");
  const entries: ContextEntry[] = [
    {
      type: "message",
      id: "first",
      parentId: null,
      seq: 1,
      timestamp: new Date(1).toISOString(),
      message: { role: "user", content: "first", timestamp: 1 },
    },
    {
      type: "message",
      id: "last",
      parentId: "first",
      seq: 4_000_000,
      timestamp: new Date(2).toISOString(),
      message: { role: "user", content: "last", timestamp: 2 },
    },
  ];
  const receipts = vi.spyOn(admission, "readSqliteDatabaseScopedWriteToken");
  try {
    const result = readModelContextNavigationPages({
      database,
      sessionId: "sparse",
      generation: "synthetic-generation",
      through: 4_000_000,
      maxEvents: 10,
      readRows: (after, through) =>
        entries
          .filter((entry) => entry.seq > after && entry.seq <= through)
          .map((entry) => ({ entry, bytes: 1, withoutCheckpointBytes: 1 })),
    });
    expect(result.entries.map((entry) => entry.id)).toEqual(["first", "last"]);
    expect(receipts).toHaveBeenCalledTimes(2);
  } finally {
    receipts.mockRestore();
  }
});

it("keeps a forward-linked parent before its child on warm reads and appends", () => {
  using database = openNodeSqliteDatabase(":memory:");
  const timestamp = new Date(1).toISOString();
  const entries: ContextEntry[] = [
    {
      type: "message",
      id: "child",
      parentId: "parent",
      seq: 1,
      timestamp,
      message: { role: "user", content: "first", timestamp: 1 },
    },
    {
      type: "thinking_level_change",
      id: "parent",
      parentId: null,
      appendMode: "side",
      seq: 2,
      timestamp,
      thinkingLevel: "low",
    },
  ];
  const read = () =>
    readModelContextNavigationPages({
      database,
      sessionId: "forward",
      generation: "synthetic-generation",
      through: entries.length,
      maxEvents: 10,
      readRows: (after, through) =>
        entries
          .filter((entry) => entry.seq > after && entry.seq <= through)
          .map((entry) => ({ entry, bytes: 1, withoutCheckpointBytes: 1 })),
    }).entries.map((entry) => entry.id);
  expect(read()).toEqual(["parent", "child"]);
  expect(read()).toEqual(["parent", "child"]);
  entries.push({
    type: "message",
    id: "next",
    parentId: "child",
    seq: 3,
    timestamp,
    message: { role: "user", content: "next", timestamp: 2 },
  });
  expect(read()).toEqual(["parent", "child", "next"]);
});
