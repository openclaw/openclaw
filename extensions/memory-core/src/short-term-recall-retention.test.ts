// Memory Core covers recall-store retention when nightly staging overflows the
// 512-entry window: rows with interactive recall evidence keep a bounded,
// age-limited set of slots, so the deep phase still has something to rank.
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readStore } from "./short-term-promotion-store.js";
import type { ShortTermRecallEntry, ShortTermRecallStore } from "./short-term-promotion-types.js";
import {
  DEFAULT_PROMOTION_MIN_RECALL_COUNT,
  DEFAULT_PROMOTION_MIN_SCORE,
  DEFAULT_PROMOTION_MIN_UNIQUE_QUERIES,
} from "./short-term-promotion-types.js";
import {
  enforceShortTermRecallStoreRetention,
  SHORT_TERM_RECALL_MAX_ENTRIES,
} from "./short-term-promotion-utils.js";
import {
  rankShortTermPromotionCandidates,
  recordShortTermRecalls,
} from "./short-term-promotion.js";
import { applyShortTermPromotionsForTests, createMemoryCoreTestHarness } from "./test-helpers.js";

const { createTempWorkspace } = createMemoryCoreTestHarness();
// Protection is capped at a quarter of the window.
const MAX_PROTECTED_RECALL_ENTRIES = SHORT_TERM_RECALL_MAX_ENTRIES / 4;

const STAGED_AT = "2026-10-02T03:00:00.000Z";
const NOW_MS = Date.parse(STAGED_AT);
const RECALLED_AT = "2026-10-01T10:00:00.000Z";
// Past the shipped 30-day deep-phase age ceiling at NOW_MS.
const OLD_RECALL_AT = "2026-08-01T10:00:00.000Z";

function stagedEntry(key: string): ShortTermRecallEntry {
  return {
    key,
    path: "memory/2026-10-02.md",
    startLine: 1,
    endLine: 1,
    source: "memory",
    snippet: `Staged note ${key}.`,
    recallCount: 0,
    dailyCount: 1,
    groundedCount: 0,
    totalScore: 0.58,
    maxScore: 0.58,
    firstRecalledAt: STAGED_AT,
    lastRecalledAt: STAGED_AT,
    queryHashes: [],
    recallDays: [],
    conceptTags: [],
  };
}

function recalledEntry(
  key: string,
  overrides: Partial<ShortTermRecallEntry> = {},
): ShortTermRecallEntry {
  const queryHashes = [`q-${key}-1`, `q-${key}-2`, `q-${key}-3`];
  return {
    key,
    path: "memory/2026-10-01.md",
    startLine: 1,
    endLine: 1,
    source: "memory",
    snippet: `Recalled claim ${key}.`,
    recallCount: 3,
    dailyCount: 0,
    groundedCount: 0,
    totalScore: 2.7,
    maxScore: 0.91,
    firstRecalledAt: RECALLED_AT,
    lastRecalledAt: RECALLED_AT,
    queryHashes,
    userQueryHashes: queryHashes,
    recallDays: ["2026-10-01"],
    conceptTags: [],
    ...overrides,
  };
}

function buildStore(entries: ShortTermRecallEntry[]): ShortTermRecallStore {
  return {
    version: 1,
    updatedAt: STAGED_AT,
    entries: Object.fromEntries(entries.map((entry) => [entry.key, entry])),
  };
}

function staged(count: number, prefix = "staged"): ShortTermRecallEntry[] {
  return Array.from({ length: count }, (_, index) => stagedEntry(`${prefix}-${index}`));
}

describe("short-term recall retention", () => {
  it("promotes a recalled memory after nightly staging overflows the store", async () => {
    const workspaceDir = await createTempWorkspace("recall-retention-flow-");
    const memoryPath = "memory/2026-10-01.md";
    const snippet = "Joe plays on the GREEN hockey team.";
    await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, memoryPath), `${snippet}\n`, "utf8");
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "# Memory\n", "utf8");

    // Five interactive recalls on five days: the evidence the ranker scores.
    const queries = ["green hockey", "hockey team", "joe hockey", "green roster", "who plays"];
    const days = ["2026-09-27", "2026-09-28", "2026-09-29", "2026-09-30", "2026-10-01"];
    for (const [index, query] of queries.entries()) {
      await recordShortTermRecalls({
        workspaceDir,
        query,
        nowMs: Date.parse(`${days[index]}T10:00:00.000Z`),
        results: [
          { path: memoryPath, startLine: 1, endLine: 1, score: 1, snippet, source: "memory" },
        ],
      });
    }

    // The nightly ingestion then stages a full window of newer rows.
    await recordShortTermRecalls({
      workspaceDir,
      query: "nightly session ingestion",
      signalType: "daily",
      nowMs: NOW_MS,
      results: Array.from({ length: SHORT_TERM_RECALL_MAX_ENTRIES }, (_, index) => ({
        path: "memory/2026-10-02.md",
        startLine: index + 1,
        endLine: index + 1,
        score: 0.58,
        snippet: `Staged note ${index}.`,
        source: "memory" as const,
      })),
    });

    const store = await readStore(workspaceDir, STAGED_AT);
    const recalled = Object.values(store.entries).filter((entry) => entry.recallCount > 0);
    expect(Object.keys(store.entries)).toHaveLength(SHORT_TERM_RECALL_MAX_ENTRIES);
    expect(recalled).toHaveLength(1);

    // The shipped thresholds, unrelaxed.
    const thresholds = {
      minScore: DEFAULT_PROMOTION_MIN_SCORE,
      minRecallCount: DEFAULT_PROMOTION_MIN_RECALL_COUNT,
      minUniqueQueries: DEFAULT_PROMOTION_MIN_UNIQUE_QUERIES,
      nowMs: NOW_MS,
    };
    const candidates = await rankShortTermPromotionCandidates({ workspaceDir, ...thresholds });
    expect(candidates.map((candidate) => candidate.path)).toEqual([memoryPath]);
    const applied = await applyShortTermPromotionsForTests({
      workspaceDir,
      candidates,
      ...thresholds,
    });
    expect(applied.applied).toBe(1);
    expect(await fs.readFile(path.join(workspaceDir, "MEMORY.md"), "utf8")).toContain(snippet);
  });

  it("keeps a row with a single interactive recall ahead of newer staging", () => {
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
      recalledEntry("once", { recallCount: 1, userQueryHashes: ["q-once"] }),
    ]);
    expect(enforceShortTermRecallStoreRetention(store, { nowMs: NOW_MS })).toBe(1);
    expect(store.entries["once"]).toBeDefined();
  });

  it("does not protect promoted rows or rows without interactive query provenance", () => {
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
      recalledEntry("promoted", { promotedAt: RECALLED_AT }),
      recalledEntry("no-provenance", { userQueryHashes: undefined }),
    ]);
    expect(enforceShortTermRecallStoreRetention(store, { nowMs: NOW_MS })).toBe(2);
    expect(store.entries["promoted"]).toBeUndefined();
    expect(store.entries["no-provenance"]).toBeUndefined();
  });

  it("bounds the protected set so staging keeps a share of the window", () => {
    const store = buildStore([
      ...Array.from({ length: 200 }, (_, index) => recalledEntry(`recalled-${index}`)),
      ...staged(400),
    ]);
    enforceShortTermRecallStoreRetention(store, { nowMs: NOW_MS });
    const kept = Object.values(store.entries);
    expect(kept).toHaveLength(SHORT_TERM_RECALL_MAX_ENTRIES);
    expect(kept.filter((entry) => entry.recallCount > 0)).toHaveLength(
      MAX_PROTECTED_RECALL_ENTRIES,
    );
  });

  it("gives the bounded slots to the strongest evidence, not the most recent", () => {
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
      ...Array.from({ length: MAX_PROTECTED_RECALL_ENTRIES }, (_, index) =>
        recalledEntry(`weak-${index}`, {
          recallCount: 1,
          userQueryHashes: [`q-weak-${index}`],
          lastRecalledAt: "2026-10-01T23:00:00.000Z",
        }),
      ),
      recalledEntry("strong", { recallCount: 5, lastRecalledAt: "2026-09-20T10:00:00.000Z" }),
    ]);
    enforceShortTermRecallStoreRetention(store, { nowMs: NOW_MS });
    expect(store.entries["strong"]).toBeDefined();
    expect(Object.values(store.entries).filter((entry) => entry.recallCount > 0)).toHaveLength(
      MAX_PROTECTED_RECALL_ENTRIES,
    );
  });

  it("stops protecting a row once it is past the deep-phase age ceiling", () => {
    const build = () =>
      buildStore([
        ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
        recalledEntry("old", { lastRecalledAt: OLD_RECALL_AT }),
      ]);
    const shipped = build();
    enforceShortTermRecallStoreRetention(shipped, { nowMs: NOW_MS });
    expect(shipped.entries["old"]).toBeUndefined();

    const unlimited = build();
    enforceShortTermRecallStoreRetention(unlimited, { nowMs: NOW_MS, maxAgeDays: -1 });
    expect(unlimited.entries["old"]).toBeDefined();
  });
});
