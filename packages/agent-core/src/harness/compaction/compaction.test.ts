import { assert, describe, expect, expectTypeOf, it } from "vitest";
import type { Usage } from "../../llm.js";
import type { AgentMessage } from "../../types.js";
import type { SessionTreeEntry } from "../types.js";
import type { CompactionRetentionConstraints } from "./compaction-cut-point.js";
import {
  calculateContextTokens,
  estimateContextTokens,
  estimateTokens,
  findCutPoint,
  getLastAssistantUsage,
  prepareCompaction,
  type CompactionSettings,
} from "./compaction.js";
import {
  createContextUsage as createUsage,
  createMessageEntry,
} from "./compaction.test-support.js";
import {
  assistant,
  bash,
  text,
  toolCall,
  toolResult,
  user,
} from "./shard-fixtures.test-support.js";
import { compactionEntry, userEntry } from "./summary-capture.test-support.js";

function prepare(
  entries: SessionTreeEntry[],
  settings = { enabled: true, reserveTokens: 0, keepRecentTokens: 1 },
  requestState?: "unresolved",
) {
  const result = prepareCompaction(entries, settings, requestState);
  assert(result.ok && result.value, "expected compactable history");
  return result.value;
}

function resetEntry(index: number, firstKeptEntryId?: string): SessionTreeEntry {
  return {
    type: "reset",
    id: `entry-${index}`,
    parentId: `entry-${index - 1}`,
    timestamp: new Date(index + 1).toISOString(),
    reason: "new",
    ...(firstKeptEntryId ? { firstKeptEntryId } : {}),
  };
}

function createAssistant(value: string, usage: Usage, timestamp: number) {
  return assistant(value, { usage, timestamp });
}

function assistantEntry(value: string, index: number, tokens = 2) {
  return createMessageEntry(createAssistant(value, createUsage(tokens), index + 1), index);
}

function createBashMessage(output: string, timestamp: number, excludeFromContext: boolean) {
  return bash(output, { command: "print output", timestamp, excludeFromContext });
}

function createProjectedEntry(
  type: "custom_message" | "branch_summary",
  index: number,
  content: string,
): SessionTreeEntry {
  const common = {
    id: `entry-${index}`,
    parentId: index === 0 ? null : `entry-${index - 1}`,
    timestamp: new Date(index + 1).toISOString(),
  };
  return type === "custom_message"
    ? { ...common, type, customType: "test", content, display: true }
    : { ...common, type, fromId: common.parentId ?? common.id, summary: content };
}

describe("calculateContextTokens", () => {
  const aggregateUsage: Usage = {
    ...createUsage(927_907),
    input: 12,
    output: 15_104,
    cacheRead: 819_661,
    cacheWrite: 93_130,
    contextUsage: { state: "unavailable" },
  };

  it("prefers the final-iteration context snapshot over aggregate billing usage", () => {
    expect(
      calculateContextTokens({
        ...aggregateUsage,
        contextUsage: { state: "available", promptTokens: 148_874, totalTokens: 163_978 },
      }),
    ).toBe(163_978);
  });

  it("uses the previous exact snapshot and estimates only the unavailable tail", () => {
    const estimate = estimateContextTokens([
      createAssistant(
        "previous",
        {
          ...createUsage(149_874),
          input: 12,
          output: 1_000,
          cacheRead: 148_862,
          contextUsage: { state: "available", promptTokens: 148_874, totalTokens: 149_874 },
        },
        0,
      ),
      { role: "user", content: "next", timestamp: 1 },
      createAssistant("done", aggregateUsage, 2),
    ]);

    expect(estimate).toMatchObject({ usageTokens: 149_874, lastUsageIndex: 0 });
    expect(estimate.tokens).toBeGreaterThan(149_874);
    expect(estimate.tokens).toBeLessThan(927_907);
  });

  it("does not scan past a zero unavailable context marker", () => {
    const messages: AgentMessage[] = [
      createAssistant("old cumulative turn", createUsage(950), 0),
      createAssistant(
        "usage unavailable",
        { ...createUsage(0), contextUsage: { state: "unavailable" } },
        1,
      ),
    ];
    const estimate = estimateContextTokens(messages);

    expect(estimate).toMatchObject({ usageTokens: 0, lastUsageIndex: null });
    expect(estimate.tokens).toBeGreaterThan(0);
    expect(estimate.tokens).toBeLessThan(950);
    expect(getLastAssistantUsage(messages.map(createMessageEntry))).toBeUndefined();
  });

  it("treats legacy CLI usage without context provenance as a barrier", () => {
    const legacyCli = {
      ...createAssistant("legacy CLI", createUsage(950), 1),
      api: "cli",
      usage: { ...createUsage(950), contextUsage: undefined },
    };
    const messages = [createAssistant("old", createUsage(900), 0), legacyCli];

    expect(estimateContextTokens(messages).usageTokens).toBe(0);
    expect(getLastAssistantUsage(messages.map(createMessageEntry))).toBeUndefined();
  });

  it.each(["all-zero", "sparse"] as const)("scans past an %s assistant tail", (kind) => {
    const validUsage = createUsage(20);
    const sparseAssistant = {
      role: "assistant",
      content: [text("seeded without provider usage")],
      api: "test-api",
      provider: "test-provider",
      model: "test-model",
      stopReason: "stop",
      timestamp: 2,
    } as AgentMessage;
    const tail =
      kind === "all-zero"
        ? [user("continue", 2), createAssistant("partial", createUsage(0), 3)]
        : [sparseAssistant];
    const messages = [createAssistant("complete", validUsage, 1), ...tail];
    expect(getLastAssistantUsage(messages.map(createMessageEntry))).toBe(validUsage);
    expect(estimateContextTokens(messages)).toMatchObject({ usageTokens: 20, lastUsageIndex: 0 });
    expect(estimateContextTokens(messages).trailingTokens).toBeGreaterThan(0);
  });
});

describe("session-entry compaction budgeting", () => {
  it("counts visible shell activity while ignoring excluded activity after provider usage", () => {
    const hidden = createBashMessage("x".repeat(80_000), 2, true);
    const visible = createBashMessage("x".repeat(80_000), 2, false);
    const lastAssistant = createAssistant("done", createUsage(42), 1);
    const latest: AgentMessage = { role: "user", content: "continue", timestamp: 3 };

    expect(estimateTokens(hidden)).toBe(0);
    expect(estimateTokens(visible)).toBeGreaterThan(20_000);
    expect(estimateContextTokens([lastAssistant, hidden, latest])).toMatchObject({
      tokens: 44,
      usageTokens: 42,
      trailingTokens: 2,
      lastUsageIndex: 0,
    });
    expect(estimateContextTokens([lastAssistant, visible, latest]).trailingTokens).toBeGreaterThan(
      20_000,
    );
  });

  it("omits private shell history from a genuine split-turn summary prefix", () => {
    const latestRequest = `request-start ${"x".repeat(1_000)} request-end token=FAKEtok12345`;
    const entries: SessionTreeEntry[] = [
      userEntry(latestRequest, 0),
      assistantEntry("earlier work", 1, 10),
      createMessageEntry(createBashMessage("private output ".repeat(6_000), 3, true), 2),
      assistantEntry("latest", 3, 10),
    ];

    expect(findCutPoint(entries, 0, entries.length, 1)).toEqual({
      firstKeptEntryIndex: 3,
      turnStartIndex: 0,
      isSplitTurn: true,
    });

    const preparation = prepare(entries, undefined, "unresolved");
    expect(preparation).toMatchObject({
      firstKeptEntryId: "entry-3",
      isSplitTurn: true,
      tokensBefore: 10,
      turnPrefixMessages: [{ role: "user" }, { role: "assistant" }],
    });
    expect(preparation.latestUnresolvedUserRequest).toHaveLength(800);
    expect(preparation.latestUnresolvedUserRequest).toMatch(
      /^request-start .+\[\.\.\. latest user request truncated \.\.\.\].+ request-end \[redacted\]$/s,
    );
    expect(preparation).not.toHaveProperty("splitTurnCompleted");
    expect(JSON.stringify(preparation)).not.toContain("private output");
    expect(JSON.stringify(entries)).toContain("private output");
  });

  it("retains the latest complete turn when one checkpoint must carry the older history", () => {
    const entries: SessionTreeEntry[] = [
      userEntry("older request", 0),
      assistantEntry("older response", 1),
      userEntry("recent request", 2),
      assistantEntry("recent response", 3),
    ];

    expect(findCutPoint(entries, 0, entries.length, 1, { wholeTurnsOnly: true })).toEqual({
      firstKeptEntryIndex: 2,
      turnStartIndex: -1,
      isSplitTurn: false,
    });
  });

  it("uses CJK-aware token estimates when choosing the retained tail", () => {
    const entries: SessionTreeEntry[] = [
      userEntry("start", 0),
      assistantEntry("ok", 1),
      userEntry("早上好", 2),
      assistantEntry("ok", 3),
      userEntry("你好世界", 4),
    ];

    expect(findCutPoint(entries, 0, entries.length, 4)).toEqual({
      firstKeptEntryIndex: 4,
      turnStartIndex: -1,
      isSplitTurn: false,
    });
  });

  it.each(["custom_message", "branch_summary"] as const)(
    "counts a %s entry that projects into model context",
    (entryType) => {
      const entries: SessionTreeEntry[] = [
        userEntry("hi", 0),
        assistantEntry("hello", 1),
        createProjectedEntry(entryType, 2, "x".repeat(4_000)),
        assistantEntry("ok", 3),
      ];

      expect(findCutPoint(entries, 0, entries.length, 1)).toMatchObject({
        firstKeptEntryIndex: 3,
        turnStartIndex: 2,
        isSplitTurn: true,
      });
      expect(findCutPoint(entries, 0, entries.length, 2)).toEqual({
        firstKeptEntryIndex: 2,
        turnStartIndex: -1,
        isSplitTurn: false,
      });
    },
  );

  it("plans provider-triggered cuts in provider token units", () => {
    const entries = [
      userEntry("first", 0),
      assistantEntry("ok", 1),
      userEntry("second", 2),
      assistantEntry("ok", 3),
      userEntry("latest", 4),
      assistantEntry("done", 5, 170_000),
    ];

    const result = prepare(entries, {
      enabled: true,
      reserveTokens: 16_384,
      keepRecentTokens: 20_000,
    });

    expect(result).toMatchObject({ firstKeptEntryId: "entry-4" });
    expect(result.messagesToSummarize.length).toBeGreaterThan(0);
  });

  const readCall = (timestamp: number) =>
    assistant([toolCall("read", {}, "call-1")], {
      usage: createUsage(2),
      timestamp,
      stopReason: "toolUse",
    });
  it.each([
    {
      name: "orphan-only",
      middle: [
        toolResult("hidden tool result", { timestamp: 3 }),
        createAssistant("kept answer", createUsage(2), 4),
      ],
      kept: [],
      excluded: "hidden tool result",
      checkCut: true,
    },
    {
      name: "occurrence-paired",
      middle: [
        readCall(3),
        toolResult("first result", { timestamp: 4 }),
        readCall(5),
        toolResult("second result", { timestamp: 6 }),
        toolResult("orphan result", { timestamp: 7 }),
      ],
      kept: ["first result", "second result"],
      excluded: "orphan result",
      checkCut: false,
    },
  ])("filters $name reset tool rows before compaction", ({ middle, kept, excluded, checkCut }) => {
    const resetIndex = middle.length + 2;
    const entries = [
      userEntry("discarded", 0),
      userEntry("kept question", 1),
      ...middle.map((message, index) => createMessageEntry(message, index + 2)),
      resetEntry(resetIndex, "entry-1"),
      userEntry("post reset", resetIndex + 1),
      assistantEntry("new answer", resetIndex + 2),
    ];
    const result = prepare(entries);
    const summarized = JSON.stringify(result.messagesToSummarize);
    for (const value of kept) {
      expect(summarized).toContain(value);
    }
    expect(summarized).not.toContain(excluded);
    expect(JSON.stringify(result.turnPrefixMessages)).not.toContain(excluded);
    if (checkCut) {
      expect(["entry-5", "entry-6"]).toContain(result.firstKeptEntryId);
    }
  });

  it("moves the cut earlier when a reset kept-tail prelude consumes the compaction budget", () => {
    const largePrelude = "kept context ".repeat(4_000);
    const buildEntries = (firstKeptEntryId?: string): SessionTreeEntry[] => [
      userEntry(largePrelude, 0),
      resetEntry(1, firstKeptEntryId),
      createMessageEntry(user("post one ".repeat(500), 4), 2),
      createMessageEntry(createAssistant("answer one ".repeat(500), createUsage(2), 5), 3),
      createMessageEntry(user("post two ".repeat(500), 6), 4),
      createMessageEntry(createAssistant("answer two ".repeat(500), createUsage(2), 7), 5),
    ];
    const settings = { enabled: true, reserveTokens: 0, keepRecentTokens: 500 };
    const withoutPrelude = prepare(buildEntries(), settings);
    const withPrelude = prepare(buildEntries("entry-0"), settings);
    const cutIndex = (entryId: string) => Number.parseInt(entryId.slice("entry-".length), 10);
    expect(cutIndex(withPrelude.firstKeptEntryId)).toBeLessThan(
      cutIndex(withoutPrelude.firstKeptEntryId),
    );
  });
});

describe("prepareCompaction when the last entry is a compaction record", () => {
  const settings = { enabled: true, reserveTokens: 0, keepRecentTokens: 1 };
  it.each([
    { name: "ordinary", fromHook: false, compactable: true },
    { name: "hook-owned", fromHook: true, compactable: false },
  ])("handles a $name trailing compaction boundary", ({ fromHook, compactable }) => {
    const largeContent = "x".repeat(200_000);
    const entries: SessionTreeEntry[] = [
      userEntry("original request", 0),
      compactionEntry(1, "earlier summary", "entry-0", { id: "compaction-1" }),
      userEntry(largeContent, 2),
      assistantEntry(largeContent, 3, 10),
      userEntry(largeContent, 4),
      assistantEntry("recent reply tail", 5, 10),
      compactionEntry(6, "later summary", "entry-2", { id: "compaction-2", fromHook }),
    ];

    const result = prepareCompaction(entries, settings);

    expect(result.ok).toBe(true);
    expect(Boolean(result.ok && result.value)).toBe(compactable);
    if (!compactable) {
      return;
    }
    assert(result.ok && result.value, "expected compactable trailing boundary");
    expect(result.value.messagesToSummarize.length).toBeGreaterThan(0);
    expect(result.value.previousSummary).toBe("later summary");
    expect(result.value.firstKeptEntryId).not.toBe("entry-2");

    const nextResult = prepareCompaction(
      [
        ...entries,
        compactionEntry(7, "final summary", result.value.firstKeptEntryId, {
          id: "compaction-3",
          parentId: "compaction-2",
          tokensBefore: result.value.tokensBefore,
        }),
      ],
      settings,
    );

    expect(nextResult).toEqual({ ok: true, value: undefined });
  });

  it("ignores missing fields in persisted compaction details", () => {
    const largeContent = "x".repeat(200_000);
    const entries: SessionTreeEntry[] = [
      userEntry("original request", 0),
      compactionEntry(1, "earlier summary", "entry-0", { details: { readFiles: ["src/read.ts"] } }),
      userEntry(largeContent, 2),
      assistantEntry(largeContent, 3, 10),
      userEntry("recent tail", 4),
    ];

    const result = prepare(entries, settings);

    expect(result).toMatchObject({
      previousSummaryDetails: undefined,
      fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    });
  });
});

it("keeps source observers outside the public preparation contract", () => {
  expectTypeOf<Parameters<typeof prepareCompaction>>().toEqualTypeOf<
    [
      pathEntries: SessionTreeEntry[],
      settings: CompactionSettings,
      requestState?: "unresolved",
      constraints?: CompactionRetentionConstraints,
    ]
  >();
});
