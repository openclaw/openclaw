import { afterEach, describe, expect, it, vi } from "vitest";
import { createDueIsolatedJob } from "../../test/helpers/cron/service-regression-fixtures.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { CronStoredJob } from "../cron/types.js";
import type { GatewayRequestContext } from "./server-methods/types.js";

const fork = vi.hoisted(() => vi.fn());
const candidates = vi.hoisted(() => vi.fn());
vi.mock("../agents/session-fork-run.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../agents/session-fork-run.js")>()),
  forkSessionLatestTurn: fork,
}));
const work = vi.hoisted((): Promise<void>[] => []);
vi.mock("../process/gateway-work-admission.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process/gateway-work-admission.js")>();
  return {
    ...actual,
    runWithGatewayDetachedWorkContinuation: <T>(run: () => Promise<T>, name: string) => {
      const review = actual.runWithGatewayDetachedWorkContinuation(run, name);
      const settle = () =>
        new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      work.push(review.then(settle, settle));
      return review;
    },
  };
});
vi.mock("../cron/store/read-only.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cron/store/read-only.js")>()),
  readCronRunHistoryCandidates: candidates,
  readCronRunHistoryRecords: async (_storeKey: string, ids: string[]) =>
    ids.map((id, index) => ({
      id,
      jobId: "disk",
      createdAt: index + 1,
      status: "succeeded",
      detail: {
        kind: "cron-run",
        status: "ok",
        summary: `run ${id}`,
        usage: { total_tokens: 1_000 },
      },
    })),
}));
vi.mock("./session-utils-store-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./session-utils-store-worker.js")>()),
  loadGatewaySessionEntryReadOnlyInWorker: async ({ key }: { key: string }) => ({
    canonicalKey: key,
    storePath: "/tmp/sessions",
    ...(key === "agent:main:cron:disk" ? { entry: { sessionId: "run-session" } } : {}),
  }),
}));

const { startCronRunReview } = await import("./server-cron-review.js");

function setup(
  params: {
    runs?: number;
    otherJobs?: CronStoredJob[];
    currentRecorded?: boolean;
    completedMessage?: string;
    cfg?: OpenClawConfig;
  } = {},
) {
  const job: CronStoredJob = {
    ...createDueIsolatedJob({ id: "disk", nowMs: 0, nextRunAtMs: 0 }),
    agentId: "main",
    schedule: { kind: "every", everyMs: 3_600_000, anchorMs: 0 },
    payload: { kind: "agentTurn", message: "Check disk usage." },
  };
  candidates.mockResolvedValue({
    records: Array.from({ length: params.runs ?? 4 }, (_, index) => ({
      id: `r${index}`,
      createdAt: index + 1,
      ...(params.currentRecorded && index === 0
        ? { sessionKey: "agent:main:cron:disk:run:1" }
        : {}),
    })),
  });
  const recordReview = vi.fn(async () => {});
  const context = {
    cronStorePath: "/tmp/cron.json",
    getRuntimeConfig: () => ({}),
    cron: {
      getJob: () => job,
      list: async () => [job, ...(params.otherJobs ?? [])],
      getDefaultAgentId: () => "main",
      getStoreKey: () => "store",
      acceptsScriptPayload: () => true,
      recordReview,
    },
  } as unknown as GatewayRequestContext;
  const completed: CronStoredJob = params.completedMessage
    ? { ...job, payload: { kind: "agentTurn", message: params.completedMessage } }
    : job;
  const runOnce = () => {
    startCronRunReview(
      {
        job: completed,
        cfg: params.cfg ?? {},
        agentId: "main",
        agentSessionKey: "agent:main:cron:disk",
        runSessionKey: "agent:main:cron:disk:run:1",
        senderIsOwner: true,
      },
      () => context,
    );
    return { settled: Promise.all(work) };
  };
  return { recordReview, ...runOnce(), runAgain: runOnce };
}

function reply(outcome: unknown) {
  fork.mockImplementation(async (input: { onSettled: (outcome: unknown) => unknown }) => ({
    status: "settled",
    value: await input.onSettled(outcome),
  }));
}

afterEach(async () => {
  await Promise.all(work.splice(0));
  fork.mockReset();
  candidates.mockReset();
});

describe("startCronRunReview", () => {
  it("forks the automation's chat and records the offer it returns", async () => {
    fork.mockImplementation(async (input: { onSettled: (outcome: unknown) => unknown }) => ({
      status: "settled",
      value: await input.onSettled({
        ok: true,
        text: '{"kind":"script","script":"return {};","reason":"Same steps every run."}',
      }),
    }));
    const { recordReview, settled } = setup();
    await settled;
    expect(fork).toHaveBeenCalledTimes(1);
    expect(fork.mock.calls[0]?.[0]).toMatchObject({
      owner: "cron:automation-review",
      tools: ["exec"],
      session: { key: "agent:main:cron:disk", sessionId: "run-session" },
      senderIsOwner: true,
    });
    expect(fork.mock.calls[0]?.[0].prompt).toContain("run r3");
    expect(recordReview).toHaveBeenCalledWith("disk", {
      reviewedAtMs: expect.any(Number),
      configRevision: expect.any(String),
      offer: {
        kind: "script",
        script: "return {};",
        reason: "Same steps every run.",
        tokensPerRun: 1_000,
      },
    });
  });

  it("retries without exec when the fork refuses it", async () => {
    fork
      .mockResolvedValueOnce({ status: "refused", reason: "tool_policy" })
      .mockImplementationOnce(async (input: { onSettled: (outcome: unknown) => unknown }) => ({
        status: "settled",
        value: await input.onSettled({ ok: true, text: '{"kind":"none","reason":"Fine."}' }),
      }));
    const { recordReview, settled } = setup();
    await settled;
    expect(fork.mock.calls.map(([input]) => input.tools)).toEqual([["exec"], []]);
    expect(recordReview).toHaveBeenCalledWith("disk", {
      reviewedAtMs: expect.any(Number),
      configRevision: expect.any(String),
    });
  });

  it("records nothing when the review fails, and counts the attempt against the daily window", async () => {
    reply({ ok: false, error: new Error("provider down") });
    const { recordReview, settled, runAgain } = setup();
    await settled;
    await runAgain().settled;
    expect(fork).toHaveBeenCalledTimes(1);
    expect(recordReview).not.toHaveBeenCalled();
  });

  it("reviews with the default model's pinned auth profile", async () => {
    reply({ ok: true, text: '{"kind":"none","reason":"Fine."}' });
    const { settled } = setup({
      cfg: { agents: { defaults: { model: "openai/gpt-test@work" } } } as OpenClawConfig,
    });
    await settled;
    expect(fork.mock.calls[0]?.[0].override).toEqual({
      provider: "openai",
      model: "gpt-test@work",
    });
  });

  it("leaves the definition unreviewed when the reply is unreadable", async () => {
    reply({ ok: true, text: "Looks good to me." });
    const { recordReview, settled } = setup();
    await settled;
    expect(fork).toHaveBeenCalledTimes(1);
    expect(recordReview).not.toHaveBeenCalled();
  });

  it("skips a run whose automation was edited before the review started", async () => {
    reply({ ok: true, text: '{"kind":"none","reason":"Fine."}' });
    const { recordReview, settled } = setup({ completedMessage: "Check memory usage." });
    await settled;
    expect(fork).not.toHaveBeenCalled();
    expect(recordReview).not.toHaveBeenCalled();
  });

  it("waits for five runs, counting the finished run once, and for the agent's daily window", async () => {
    const early = setup({ runs: 3 });
    await early.settled;
    const counted = setup({ runs: 4, currentRecorded: true });
    await counted.settled;
    expect(counted.recordReview).not.toHaveBeenCalled();
    const recent = {
      ...createDueIsolatedJob({ id: "other", nowMs: 0, nextRunAtMs: 0 }),
      agentId: "main",
      state: { review: { reviewedAtMs: Date.now() - 60_000, configRevision: "r" } },
    };
    const capped = setup({ otherJobs: [recent] });
    await capped.settled;
    expect(fork).not.toHaveBeenCalled();
    expect(early.recordReview).not.toHaveBeenCalled();
    expect(capped.recordReview).not.toHaveBeenCalled();
  });
});
