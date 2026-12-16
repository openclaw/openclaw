import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { filterLiveShortTermRecallEntries } from "./short-term-promotion-record.js";
import { readStore, writeStore } from "./short-term-promotion-store.js";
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
const MAX_PROTECTED_RECALL_ENTRIES = SHORT_TERM_RECALL_MAX_ENTRIES / 4;

const STAGED_AT = "2026-10-02T03:00:00.000Z";
const NOW_MS = Date.parse(STAGED_AT);
const RECALLED_AT = "2026-10-01T10:00:00.000Z";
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

async function workspaceWithNote(prefix: string, notePath = "memory/2026-10-01.md") {
  const workspaceDir = await createTempWorkspace(prefix);
  await fs.mkdir(path.dirname(path.join(workspaceDir, notePath)), { recursive: true });
  await fs.writeFile(path.join(workspaceDir, notePath), "Recalled claim.\n", "utf8");
  return workspaceDir;
}

const unreadableDirectoriesDenyAccess = process.getuid?.() !== 0;

describe("short-term recall retention", () => {
  it("promotes a recalled memory after nightly staging overflows the store", async () => {
    const workspaceDir = await createTempWorkspace("recall-retention-flow-");
    const memoryPath = "memory/2026-10-01.md";
    const snippet = "Joe plays on the GREEN hockey team.";
    await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, memoryPath), `${snippet}\n`, "utf8");
    await fs.writeFile(path.join(workspaceDir, "MEMORY.md"), "# Memory\n", "utf8");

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
    expect(Object.keys(store.entries)).toHaveLength(SHORT_TERM_RECALL_MAX_ENTRIES + 1);
    expect(recalled).toHaveLength(1);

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

  it("does not protect promoted rows or rows without interactive query provenance", async () => {
    const workspaceDir = await workspaceWithNote("recall-retention-eligible-");
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
      recalledEntry("promoted", { promotedAt: RECALLED_AT }),
      recalledEntry("no-provenance", { userQueryHashes: undefined }),
    ]);
    expect(await enforceShortTermRecallStoreRetention(workspaceDir, store)).toBe(2);
    expect(store.entries["promoted"]).toBeUndefined();
    expect(store.entries["no-provenance"]).toBeUndefined();
  });

  it("keeps every row the newest window holds, including grounded rows without queries", async () => {
    const workspaceDir = await workspaceWithNote("recall-retention-window-");
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES - 1),
      recalledEntry("grounded", {
        recallCount: 0,
        groundedCount: 3,
        userQueryHashes: undefined,
        lastRecalledAt: "2026-10-01T23:00:00.000Z",
      }),
      recalledEntry("once", { recallCount: 1, userQueryHashes: ["q-once"] }),
    ]);
    expect(await enforceShortTermRecallStoreRetention(workspaceDir, store)).toBe(0);
    expect(store.entries["grounded"]).toBeDefined();
    expect(store.entries["once"]).toBeDefined();
  });

  it("keeps a lone recalled row from 62 days ago ahead of newer staging", async () => {
    const workspaceDir = await workspaceWithNote("recall-retention-old-");
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
      recalledEntry("old", {
        recallCount: 1,
        userQueryHashes: ["q-old"],
        lastRecalledAt: OLD_RECALL_AT,
      }),
    ]);
    expect(await enforceShortTermRecallStoreRetention(workspaceDir, store)).toBe(0);
    expect(store.entries["old"]).toBeDefined();
  });

  it("keeps a fresh recalled row when older rows with more recalls fill the protected slots", async () => {
    const workspaceDir = await workspaceWithNote("recall-retention-fresh-");
    const store = buildStore([
      ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
      ...Array.from({ length: MAX_PROTECTED_RECALL_ENTRIES }, (_, index) =>
        recalledEntry(`old-${index}`, { recallCount: 6, lastRecalledAt: OLD_RECALL_AT }),
      ),
      recalledEntry("fresh", { recallCount: 5 }),
    ]);
    expect(await enforceShortTermRecallStoreRetention(workspaceDir, store)).toBe(1);
    expect(store.entries["fresh"]).toBeDefined();
  });

  it("keeps an older live recalled row when newer recalls of a removed note would fill the protected slots", async () => {
    const workspaceDir = await workspaceWithNote(
      "recall-retention-removed-",
      "memory/2026-09-20.md",
    );
    await writeStore(
      workspaceDir,
      buildStore([
        ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
        ...Array.from({ length: MAX_PROTECTED_RECALL_ENTRIES }, (_, index) =>
          recalledEntry(`removed-${index}`, { path: "memory/2026-09-30.md" }),
        ),
        recalledEntry("live", { path: "memory/2026-09-20.md", lastRecalledAt: OLD_RECALL_AT }),
      ]),
    );
    const store = await readStore(workspaceDir, STAGED_AT);
    expect(store.entries["live"]).toBeDefined();
    expect(store.entries["removed-0"]).toBeUndefined();
  });

  it.runIf(unreadableDirectoriesDenyAccess)(
    "does not keep an unreadable recalled row past the window, so the phases' source check still runs",
    async () => {
      const workspaceDir = await workspaceWithNote("recall-retention-unreadable-");
      const lockedDir = path.join(workspaceDir, "memory", "locked");
      await fs.mkdir(lockedDir);
      await fs.writeFile(path.join(lockedDir, "2026-10-01.md"), "Locked claim.\n", "utf8");
      await fs.chmod(lockedDir, 0o000);
      try {
        await writeStore(
          workspaceDir,
          buildStore([
            ...staged(SHORT_TERM_RECALL_MAX_ENTRIES),
            recalledEntry("locked", { path: "memory/locked/2026-10-01.md" }),
            recalledEntry("live", { lastRecalledAt: OLD_RECALL_AT }),
          ]),
        );
        const store = await readStore(workspaceDir, STAGED_AT);
        expect(store.entries["locked"]).toBeUndefined();
        expect(store.entries["live"]).toBeDefined();
        await expect(
          filterLiveShortTermRecallEntries({ workspaceDir, entries: Object.values(store.entries) }),
        ).resolves.toContainEqual(expect.objectContaining({ key: "live" }));
      } finally {
        await fs.chmod(lockedDir, 0o755);
      }
    },
  );
});
