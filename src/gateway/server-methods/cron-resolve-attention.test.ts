import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  validateCronResolveAttentionParams,
  validateCronUpdateParams,
} from "../../../packages/gateway-protocol/src/index.js";
import { createCronStoreHarness, writeCronStoreSnapshot } from "../../cron/service.test-harness.js";
import { callCron, createReadService } from "./cron-read.test-support.js";
import { createCronJob } from "./cron.validation.test-support.js";
import type { GatewayRequestContext } from "./types.js";

describe("cron.resolveAttention wire contract", () => {
  it("targets one retained result by its timestamp", () => {
    expect(validateCronResolveAttentionParams({ id: "job-1", resultAtMs: 1_000 })).toBe(true);
    expect(validateCronResolveAttentionParams({ id: "job-1" })).toBe(false);
    expect(validateCronResolveAttentionParams({ id: "job-1", resultAtMs: -1 })).toBe(false);
  });

  it("is not a cron.update runtime-state patch", () => {
    expect(validateCronUpdateParams({ id: "job-1", patch: { resolveAttentionAtMs: 1_000 } })).toBe(
      false,
    );
  });
});

describe("cron.resolveAttention through the Gateway handler", () => {
  const { makeStorePath } = createCronStoreHarness({ prefix: "openclaw-cron-resolve-attention-" });
  const atMs = Date.parse("2026-12-03T01:00:00.000Z");

  async function resolveThroughGateway(resultAtMs: number) {
    const store = await makeStorePath();
    const job = createCronJob({
      id: "blocked-job",
      payload: { kind: "agentTurn", message: "Check the stock API." },
      state: {
        lastRunStatus: "ok",
        lastMeaningfulResult: { outcome: "blocked", summary: "API returned 500", atMs },
      },
    });
    await writeCronStoreSnapshot({ storePath: store.storePath, jobs: [job] });
    const cron = createReadService({
      storePath: store.storePath,
      cronEnabled: true,
      enqueueSystemEvent: vi.fn(),
      runIsolatedAgentJob: vi.fn(async () => ({ status: "ok" as const })),
    });
    onTestFinished(() => cron.stop());
    const context = {
      cron,
      getRuntimeConfig: () => ({}),
      logGateway: { warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
    } as unknown as GatewayRequestContext;
    const respond = await callCron(context, "cron.resolveAttention", { id: job.id, resultAtMs });
    return { respond, stored: cron.getJob(job.id) };
  }

  it("resolves the retained blocker it names", async () => {
    const { respond, stored } = await resolveThroughGateway(atMs);
    expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([true, { resolved: true }]);
    expect(stored?.state.lastMeaningfulResult).toBeUndefined();
  });

  it("leaves a different result in place and says so", async () => {
    const { respond, stored } = await resolveThroughGateway(atMs - 1);
    expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([true, { resolved: false }]);
    expect(stored?.state.lastMeaningfulResult?.atMs).toBe(atMs);
  });
});
