import { describe, expect, it } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../../test/helpers/promise.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { publishSessionCostUsageUpdated } from "../../infra/session-cost-usage-events.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import {
  loadSessionsUsageSnapshotCached,
  type SessionsUsageSnapshot,
} from "./usage-result-cache.js";
import { runWithUsageRequestBudget } from "./usage-session-loading.js";

const range = { startMs: Date.UTC(2026, 10, 15), endMs: Date.UTC(2026, 11, 15) };

function snapshot(label: string): SessionsUsageSnapshot {
  return {
    updatedAt: 1,
    sessions: [{ key: label } as SessionsUsageSnapshot["sessions"][number]],
    sources: [],
    sessionRevision: 0,
    changeKeys: new Set(),
  };
}

function createReads() {
  const config: OpenClawConfig = {};
  const reads: Array<{ label: string; signal?: AbortSignal; release: () => void }> = [];
  const call = (params: {
    label: string;
    groupingMode?: "family" | "instance";
    fail?: boolean;
  }) => {
    const client = new AbortController();
    const result = runWithUsageRequestBudget(client.signal, () =>
      loadSessionsUsageSnapshotCached({
        configRef: config,
        agentId: "main",
        ...range,
        groupingMode: params.groupingMode ?? "instance",
        specificKey: null,
        includeContextWeight: false,
        projection: "overview",
        includeAllContext: false,
        summedPage: "{}",
        page: { offset: 0, limit: 50 },
        shareRead: true,
        load: async () => {
          const gate = createDeferred();
          reads.push({ label: params.label, signal: getAsyncWorkSignal(), release: gate.resolve });
          await gate.promise;
          if (params.fail) {
            throw new Error(`${params.label} failed`);
          }
          return snapshot(params.label);
        },
      }),
    );
    void result.catch(() => undefined);
    return { result, disconnect: () => client.abort(new Error(`${params.label} left`)) };
  };
  return { reads, call };
}

describe("sessions usage snapshot reads", () => {
  it("joins identical callers to one read while differing inputs read separately", async () => {
    const { reads, call } = createReads();
    const callers = [call({ label: "first" })];
    await nextEventLoopTurn();
    const other = call({ label: "family", groupingMode: "family" });
    for (let index = 1; index < 5; index += 1) {
      publishSessionCostUsageUpdated("main");
      callers.push(call({ label: `joined-${index}` }));
      await nextEventLoopTurn();
    }

    expect(reads.map((read) => read.label)).toEqual(["first", "family"]);

    callers[2]!.disconnect();
    await expect(callers[2]!.result).rejects.toThrow("joined-2 left");
    expect(reads[0]!.signal?.aborted).toBe(false);

    for (const read of reads) {
      read.release();
    }
    const results = await Promise.all(
      callers.filter((_, index) => index !== 2).map((caller) => caller.result),
    );
    expect(results.map((result) => result.sessions[0]?.key)).toEqual([
      "first",
      "first",
      "first",
      "first",
    ]);
    expect((await other.result).sessions[0]?.key).toBe("family");
    expect(reads).toHaveLength(2);
  });

  it("does not cache a joined result under a revision published after its read started", async () => {
    const { reads, call } = createReads();
    const first = call({ label: "before" });
    await nextEventLoopTurn();
    publishSessionCostUsageUpdated("main");
    const joined = call({ label: "after-publication" });
    await nextEventLoopTurn();
    expect(reads.map((read) => read.label)).toEqual(["before"]);
    reads[0]!.release();
    expect((await first.result).sessions[0]?.key).toBe("before");
    expect((await joined.result).sessions[0]?.key).toBe("before");

    const failed = call({ label: "failed", fail: true });
    await nextEventLoopTurn();
    expect(reads.map((read) => read.label)).toEqual(["before", "failed"]);
    reads[1]!.release();
    await expect(failed.result).rejects.toThrow("failed failed");

    const retry = call({ label: "retry" });
    await nextEventLoopTurn();
    expect(reads.map((read) => read.label)).toEqual(["before", "failed", "retry"]);
    reads[2]!.release();
    expect((await retry.result).sessions[0]?.key).toBe("retry");
  });

  it("cancels the shared read only after every waiter disconnects", async () => {
    const { reads, call } = createReads();
    const callers = [call({ label: "first" }), call({ label: "second" })];
    await nextEventLoopTurn();
    expect(reads).toHaveLength(1);

    callers[0]!.disconnect();
    await expect(callers[0]!.result).rejects.toThrow("first left");
    expect(reads[0]!.signal?.aborted).toBe(false);

    callers[1]!.disconnect();
    await expect(callers[1]!.result).rejects.toThrow("second left");
    expect(reads[0]!.signal?.aborted).toBe(true);

    const next = call({ label: "after" });
    await nextEventLoopTurn();
    expect(reads.map((read) => read.label)).toEqual(["first", "after"]);
    reads[1]!.release();
    expect((await next.result).sessions[0]?.key).toBe("after");
  });
});
