import "./session-utils-provider.test-support.js";
import { afterEach, expect, test } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { replaceTranscriptEvents } from "../config/sessions/session-accessor.sqlite-transcript-write.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { buildSessionRowFixture } from "./session-list.test-support.js";
import type { SessionTranscriptUsageSnapshot } from "./session-transcript-derived-readers.js";
import { readRecentSessionUsageFromTranscriptAsync } from "./session-transcript-usage.js";
import { buildSessionListRowMetadataContext } from "./session-utils-projection.js";
import { createModelDefaultsConfig } from "./session-utils.test-support.js";

afterEach(clearRuntimeConfigSnapshot);

function row(transcriptUsage: SessionTranscriptUsageSnapshot | null, lightweightListRow = true) {
  return buildSessionRowFixture({
    cfg: createModelDefaultsConfig({ primary: "ollama/llama3.2" }),
    key: "agent:main:usage",
    store: {},
    storePath: "/unused/sessions.json",
    entry: { sessionId: "usage", updatedAt: 1, totalTokens: 1_124_767, totalTokensFresh: false },
    transcriptUsage,
    rowContext: buildSessionListRowMetadataContext({
      now: 1,
      modelCostPricing: {
        fingerprint: () => "fixture",
        resolve: () => ({ input: 1, output: 1, cacheRead: 1, cacheWrite: 1 }),
      },
    }),
    lightweightListRow,
  });
}

test.each([
  ["available", 0],
  ["available", 40],
  ["unavailable", 0],
  [undefined, 0],
] as const)(
  "projects %s transcript usage (%s) without reviving stale totals",
  (state, totalTokens) => {
    expect(
      row({
        ...(state ? { usageReport: { state } } : {}),
        totalTokens,
        totalTokensFresh: state === "available",
        inputTokens: totalTokens,
        outputTokens: 0,
      }),
    ).toMatchObject({
      totalTokens: state === "available" ? totalTokens : undefined,
      totalTokensFresh: state === "available",
    });
  },
);

test("does not estimate a session cost from a transcript with unpriced turns", () => {
  const usage = { inputTokens: 10, outputTokens: 2, totalTokens: 12, totalTokensFresh: true };
  expect(row({ ...usage, costUsd: 0.25 }, false).estimatedCostUsd).toBe(0.25);
  expect(row({ ...usage, costPartial: true }, false).estimatedCostUsd).toBeUndefined();
});

test("reads selected-agent usage when global session IDs coincide", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {}, work: {} } } });
    const targets = ["main", "work"].map((agentId) => ({
      agentId,
      sessionId: "shared-id",
      sessionKey: "global",
      storePath: state.statePath("agents", agentId, "sessions", "sessions.json"),
    }));
    for (const [index, target] of targets.entries()) {
      await replaceTranscriptEvents(target, [
        {
          type: "message",
          id: "answer",
          message: {
            role: "assistant",
            content: "done",
            usage: { input: index ? 40 : 10, output: 2 },
          },
        },
      ]);
    }
    expect(
      row(await readRecentSessionUsageFromTranscriptAsync(targets[1]!, 256 * 1024)),
    ).toMatchObject({ totalTokens: 42 });
  });
});
