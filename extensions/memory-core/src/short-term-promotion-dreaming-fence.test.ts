// A recall staged by an index that still held fenced dreaming chunks can be
// a marker-free snippet from inside the fence. It must not take a promotion
// slot from an ordinary sibling in preview or apply.
import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("openclaw/plugin-sdk/memory-host-events", () => ({
  appendMemoryHostEvent: vi.fn(async () => {}),
}));

import {
  applyShortTermPromotions,
  rankShortTermPromotionCandidates,
  type ShortTermRecallEntry,
} from "./short-term-promotion.js";
import {
  createMemoryCoreTestHarness,
  createPromotionCandidateForTest,
  shortTermTestState,
} from "./test-helpers.js";

const { createTempWorkspace } = createMemoryCoreTestHarness();
const NOW_MS = Date.parse("2026-04-03T10:00:00.000Z");
const NOTE_PATH = "memory/2026-04-01.md";
const FENCED_SNIPPET = "The velvet quasar ledger hums under the pier at midnight.";
const ORDINARY_SNIPPET = "Glacier backups run nightly and the restore drill passed.";
const THRESHOLDS = { minScore: 0, minRecallCount: 0, minUniqueQueries: 0 } as const;

function recallEntry(
  params: Pick<
    ShortTermRecallEntry,
    "key" | "startLine" | "snippet" | "recallCount" | "totalScore"
  >,
): ShortTermRecallEntry {
  return {
    path: NOTE_PATH,
    endLine: params.startLine,
    source: "memory",
    dailyCount: 0,
    groundedCount: 0,
    maxScore: 0.95,
    firstRecalledAt: "2026-04-01T00:00:00.000Z",
    lastRecalledAt: "2026-04-03T00:00:00.000Z",
    queryHashes: ["a", "b", "c"],
    userQueryHashes: ["a", "b", "c"],
    recallDays: ["2026-04-01", "2026-04-02", "2026-04-03"],
    conceptTags: [],
    ...params,
  };
}

describe("already-staged dreaming fence recalls", () => {
  it("selects the ordinary sibling at limit 1 in preview and apply", async () => {
    const workspaceDir = await createTempWorkspace("promotion-fence-");
    await fs.mkdir(path.join(workspaceDir, "memory"), { recursive: true });
    await fs.writeFile(
      path.join(workspaceDir, NOTE_PATH),
      [
        "# 2026-04-01",
        ORDINARY_SNIPPET,
        "<!-- openclaw:dreaming:light:start -->",
        FENCED_SNIPPET,
        "<!-- openclaw:dreaming:light:end -->",
        "",
      ].join("\n"),
      "utf-8",
    );
    // The fenced row outranks the sibling on every signal and its snippet
    // carries neither marker, so only the live note can disqualify it.
    const fenced = recallEntry({
      key: "fenced",
      startLine: 4,
      snippet: FENCED_SNIPPET,
      recallCount: 9,
      totalScore: 8.55,
    });
    const ordinary = recallEntry({
      key: "ordinary",
      startLine: 2,
      snippet: ORDINARY_SNIPPET,
      recallCount: 3,
      totalScore: 2.4,
    });
    await shortTermTestState.writeRawRecallStore(workspaceDir, {
      version: 1,
      updatedAt: "2026-04-03T00:00:00.000Z",
      entries: { fenced, ordinary },
    });

    const preview = await rankShortTermPromotionCandidates({
      workspaceDir,
      limit: 1,
      nowMs: NOW_MS,
      ...THRESHOLDS,
    });
    expect(preview.map((candidate) => candidate.key)).toEqual(["ordinary"]);

    // Apply also backfills on its own: a candidate list staged before the
    // fence check existed still fills the slot with the sibling.
    const applied = await applyShortTermPromotions({
      workspaceDir,
      limit: 1,
      nowMs: NOW_MS,
      ...THRESHOLDS,
      candidates: [
        createPromotionCandidateForTest({
          key: "fenced",
          path: NOTE_PATH,
          startLine: 4,
          endLine: 4,
          snippet: FENCED_SNIPPET,
          score: 0.95,
        }),
        createPromotionCandidateForTest({
          key: "ordinary",
          path: NOTE_PATH,
          startLine: 2,
          endLine: 2,
          snippet: ORDINARY_SNIPPET,
          score: 0.8,
        }),
      ],
    });
    expect(applied.applied).toBe(1);
    expect(applied.appliedCandidates.map((candidate) => candidate.key)).toEqual(["ordinary"]);
    const memoryText = await fs.readFile(path.join(workspaceDir, "MEMORY.md"), "utf-8");
    expect(memoryText).toContain("Glacier backups run nightly");
    expect(memoryText).not.toContain("velvet quasar");
  });
});
