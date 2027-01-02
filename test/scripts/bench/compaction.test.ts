import { assert, describe, expect, it } from "vitest";
import { findCutPoint } from "../../../packages/agent-core/src/harness/compaction/compaction-cut-point.js";
import { createMessageEntry } from "../../../packages/agent-core/src/harness/compaction/compaction.test-support.js";
import {
  assistant,
  user,
} from "../../../packages/agent-core/src/harness/compaction/shard-fixtures.test-support.js";
import { pack, replay, sweep, workload } from "../../../scripts/bench/compaction.js";
import { fitColdHistory } from "../../../src/agents/sessions/compaction/checkpoint.js";
import {
  estimateMessageTokenPressure,
  SAFETY_MARGIN,
} from "../../../src/agents/sessions/context-token-pressure.js";

describe("checkpoint budget replay", () => {
  it("keeps only whole recent decisions across repeated checkpoints", () => {
    const lines = ["aaa\n", "bbb\n", "ccc\n"];
    expect(pack(lines, 2)).toBe("bbb\nccc\n");
    expect(pack(lines, 0)).toBe("");
    const { turns } = workload();
    expect(replay(turns, 0, 250_000, 8_000).events.every(({ survived }) => survived === 0)).toBe(
      true,
    );
  });

  it("balances foreground input, checkpoint and cache charges even without a cut", () => {
    const { turns } = workload();
    const first = replay(turns.slice(0, 2), 6_000, 250_000, 20_000);
    expect(first.read).toBe(1_980 + turns[0]!.inputTokens);
    expect(first.written).toBe(1_980 + turns[0]!.inputTokens + 120 + turns[1]!.inputTokens);
    expect(first.generated).toBe(240);
    expect(first.rewarm).toBe(0);
    expect(first.checkpointInput).toBe(0);
    expect(first.survivors).toBe(2);
  });

  it("matches complete-turn cuts and conserves decisions and charges across the sweep", () => {
    const { turns, reply } = workload();
    const messages = turns.flatMap(({ input }) => [user(input), assistant(reply)]);
    const entries = messages.map(createMessageEntry);
    const rows = sweep();
    expect(new Set(rows.map((row) => `${row.target}/${row.trigger}/${row.tail}`)).size).toBe(27);
    for (const row of rows) {
      expect(row.events.length).toBeGreaterThan(0);
      let lost = 0;
      let rebuilt = 0;
      let demand = 0;
      let context = 1_980;
      for (const [index, turn] of turns.entries()) {
        demand += context + turn.inputTokens;
        context += turn.size;
        const cut = row.events.find(({ end }) => end === index + 1);
        if (cut) {
          expect(cut.pressure).toBe(context);
          context = 1_980 + cut.size + cut.kept;
        }
      }
      expect(row.read + row.written).toBe(demand);
      for (const event of row.events) {
        const cut = findCutPoint(entries, 2 * event.start, 2 * event.end, row.tail);
        expect(cut.firstKeptEntryIndex).toBe(2 * event.cut);
        expect(event.pressure).toBeGreaterThanOrEqual(row.trigger);
        expect(event.kept).toBeGreaterThanOrEqual(row.tail);
        expect(event.size).toBeLessThanOrEqual(row.target);
        expect(event.prefixBytes).toBeGreaterThanOrEqual(7_920);
        expect(event.cut - event.survived).toBeGreaterThanOrEqual(lost);
        lost = event.cut - event.survived;
        rebuilt += event.kept + event.size;
      }
      expect(row.survivors).toBe(120 - lost);
      expect(row.rewarm).toBe(rebuilt);
      expect(row.total).toBeCloseTo(
        (row.written + row.checkpointInput + row.read / 10 + 4 * row.generated) / 1e6,
        10,
      );
    }
    const largest = rows.find((row) => row.trigger === 850_000);
    assert(largest && largest.events[0]);
    const history = messages.slice(0, 2 * largest.events[0].end);
    const source = history.map((message) => ({ message }));
    const pressure = history.reduce(
      (sum, message) => sum + estimateMessageTokenPressure(message),
      0,
    );
    const guarded = Math.floor((1_048_576 - 20_000 - 1_980) / SAFETY_MARGIN) - 500;
    expect(pressure).toBe(largest.firstColdPressure);
    expect(pressure).toBeGreaterThan(guarded);
    const trimmed = fitColdHistory(source, guarded);
    expect(trimmed.messages.some((message, index) => message !== history[index])).toBe(true);
    const fitted = fitColdHistory(source, 1_048_576 - 16_000 - 1_980 - 500);
    expect(fitted.messages).toEqual(history);
    expect(fitted.dropped).toBe(false);
  });
});
