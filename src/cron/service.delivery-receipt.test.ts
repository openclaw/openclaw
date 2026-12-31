import { setTimeout as delay } from "node:timers/promises";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { advanceCronActiveJobGeneration } from "./active-jobs.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { dispatchCronDelivery } from "./isolated-agent/delivery-dispatch.js";
import { makeBaseParams } from "./isolated-agent/delivery-dispatch.test-fixtures.js";
import { readCronRunHistoryPageForTests } from "./run-history.test-support.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import { setupCronServiceSuite } from "./service.test-harness.js";
import { timeoutErrorMessage } from "./service/execution-errors.js";
import type { CronServiceDeps } from "./service/state.js";
import { cronStoreKey } from "./store/key.js";
import type { CronJobCreate } from "./types.js";

const mocks = vi.hoisted(() => ({
  deliver: vi.fn<typeof import("../infra/outbound/deliver.js").deliverOutboundPayloadsInternal>(),
  prepareMedia: vi.fn(async (params: { payloads: unknown[] }) => params.payloads),
}));
vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: mocks.deliver,
  deliverOutboundPayloadsInternal: mocks.deliver,
}));
vi.mock("./isolated-agent/delivery-sandbox-media.runtime.js", () => ({
  prepareSandboxAnnouncementMedia: mocks.prepareMedia,
}));

type Runner = CronServiceDeps["runIsolatedAgentJob"];
type RunnerArgs = Parameters<Runner>[0];

const { makeStorePath } = setupCronServiceSuite({
  prefix: "cron-delivery-receipt-",
  fakeTimers: false,
});
const sent: string[] = [];

beforeEach(() => {
  sent.length = 0;
  mocks.prepareMedia.mockImplementation(async (params) => params.payloads);
  mocks.deliver.mockImplementation(async ({ payloads, onDeliveryBatch }) => {
    sent.push(payloads.map((payload) => payload.text).join("\n"));
    onDeliveryBatch?.(true);
    return [{ channel: "telegram", messageId: `m-${sent.length}` }];
  });
});

const untilAborted = (signal?: AbortSignal) =>
  new Promise<never>((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(new Error("run stopped", { cause: signal.reason })),
      { once: true },
    );
  });

const announce = async (args: RunnerArgs, text: string) => {
  const result = await dispatchCronDelivery({
    ...makeBaseParams({ synthesizedText: text, runStartedAt: args.job.state.runningAtMs }),
    job: args.job,
    abortSignal: args.abortSignal,
    isAborted: () => args.abortSignal?.aborted === true,
    deliveryAttemptFence: args.deliveryAttemptFence,
    onResultReady: () => args.onExecutionPhase?.({ jobId: args.job.id, phase: "result_ready" }),
  });
  return {
    status: "ok" as const,
    summary: text,
    delivered: result.delivered,
    deliveryState: result.deliveryState,
  };
};

async function setup(runner: Runner, overrides: Partial<CronJobCreate> = {}) {
  const { storePath } = await makeStorePath();
  const onEvent = vi.fn();
  const create = (deps: Partial<CronServiceDeps> = {}) =>
    new CronService(cronTestDeps({ storePath, runIsolatedAgentJob: runner, onEvent, ...deps }));
  const cron = create();
  await cron.start();
  const job = await cron.add(
    cronTestInput({
      schedule: { kind: "every", everyMs: 24 * 60 * 60_000 },
      payload: { kind: "agentTurn", message: "report", timeoutSeconds: 1 },
      delivery: { mode: "announce", channel: "telegram", to: "123456" },
      ...overrides,
    }),
  );
  const state = async (owner = cron) => (await owner.readJob(job.id))?.state;
  const history = () =>
    readCronRunHistoryPageForTests({ storeKey: cronStoreKey(storePath), jobId: job.id }).entries;
  const runToEnd = async () => {
    await cron.run(job.id, "force");
    await vi.waitFor(
      () =>
        expect(onEvent).toHaveBeenCalledWith(
          expect.objectContaining({ jobId: job.id, action: "finished" }),
        ),
      { timeout: 10_000 },
    );
  };
  return { cron, create, job, state, history, onEvent, runToEnd };
}

it("sends a finished message once when the run deadline passes before its send starts", async () => {
  mocks.prepareMedia.mockImplementation(async (params) => {
    await delay(1_500);
    return params.payloads;
  });
  const h = await setup(async (args) => {
    args.onExecutionStarted?.();
    return await announce(args, "finished report");
  });
  try {
    await h.runToEnd();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("finished report");
    expect(await h.state()).toMatchObject({
      lastRunStatus: "ok",
      lastDelivered: true,
      lastDeliveryStatus: "delivered",
    });
  } finally {
    h.cron.stop();
  }
});

it("names the send step when it runs out of time", () => {
  expect(timeoutErrorMessage({ jobId: "job", phase: "result_ready" })).toContain(
    "last phase: result-ready",
  );
});

it.each<[string, Runner]>([
  [
    "times out",
    async (args) => {
      args.onExecutionStarted?.();
      return await untilAborted(args.abortSignal);
    },
  ],
  [
    "fails",
    async () => {
      throw new Error("model unavailable");
    },
  ],
])("reports no delivery when a run %s before any send starts", async (_name, runner) => {
  const h = await setup(runner);
  try {
    await h.runToEnd();
    expect(sent).toEqual([]);
    expect(await h.state()).toMatchObject({
      lastRunStatus: "error",
      lastDelivered: false,
      lastDeliveryStatus: "not-delivered",
    });
    expect(h.history()).toMatchObject([{ status: "error", deliveryStatus: "not-delivered" }]);
  } finally {
    h.cron.stop();
  }
});

it.each<[string, Runner, number]>([
  [
    "an announcement the channel never answered",
    async (args) => {
      args.onExecutionStarted?.();
      mocks.deliver.mockImplementation(async ({ payloads }) => {
        sent.push(payloads.map((payload) => payload.text).join("\n"));
        return await untilAborted(args.abortSignal);
      });
      await sendCronAnnouncePayloadStrict({
        deps: {},
        cfg: {},
        agentId: "main",
        jobId: args.job.id,
        target: { channel: "telegram", to: "123456" },
        payload: { text: "report" },
        abortSignal: args.abortSignal!,
        completion: {
          job: args.job,
          runStartedAt: args.job.state.runningAtMs!,
          deliveryAttemptFence: args.deliveryAttemptFence,
        },
      });
      return { status: "ok" };
    },
    1,
  ],
  [
    "a message tool send without an answer",
    async (args) => {
      args.onExecutionStarted?.();
      await args.deliveryAttemptFence?.beforeAttempt();
      return await untilAborted(args.abortSignal);
    },
    0,
  ],
  [
    "a shell command that may have posted",
    async (args) => {
      args.onExecutionStarted?.();
      args.onPotentialSideEffects?.();
      return await untilAborted(args.abortSignal);
    },
    0,
  ],
  [
    "a shell command reported while the timed-out run winds down",
    async (args) => {
      args.onExecutionStarted?.();
      return await untilAborted(args.abortSignal).catch(async (error: unknown) => {
        await delay(200);
        args.onPotentialSideEffects?.();
        throw error;
      });
    },
    0,
  ],
  [
    "a shell command in a run that then failed",
    async (args) => {
      args.onPotentialSideEffects?.();
      throw new Error("model unavailable");
    },
    0,
  ],
])("keeps the delivery unknown after %s", async (_name, runner, sends) => {
  const h = await setup(runner);
  try {
    await h.runToEnd();
    expect(sent).toHaveLength(sends);
    expect(await h.state()).toMatchObject({
      lastRunStatus: "error",
      lastDeliveryStatus: "unknown",
    });
  } finally {
    h.cron.stop();
  }
});

it.each([
  ["before any send", false, "not-delivered"],
  ["after a send started", true, "unknown"],
] as const)(
  "settles a manual run interrupted %s across two restarts",
  async (_name, start, status) => {
    const reached = createDeferred();
    const release = createDeferred();
    const runner = vi.fn<Runner>(async (args) => {
      if (start) {
        await args.deliveryAttemptFence?.beforeAttempt();
      }
      reached.resolve();
      await release.promise;
      return { status: "skipped" };
    });
    const h = await setup(runner);
    const owners = [h.cron];
    const run = h.cron.run(h.job.id, "force");
    try {
      await reached.promise;
      for (let restart = 0; restart < 2; restart += 1) {
        owners.at(-1)!.stop();
        advanceCronActiveJobGeneration();
        const next = h.create();
        owners.push(next);
        await next.start();
        expect(await h.state(next)).toMatchObject({
          lastRunStatus: "error",
          lastDelivered: false,
          lastDeliveryStatus: status,
        });
      }
      expect(h.history()).toMatchObject([{ status: "error", deliveryStatus: status }]);
      expect(
        h.onEvent.mock.calls.map(([event]) => event).filter((event) => event.action === "finished"),
      ).toMatchObject([{ deliveryStatus: status }]);
      expect(runner).toHaveBeenCalledTimes(1);
      expect(sent).toEqual([]);
    } finally {
      release.resolve();
      await Promise.allSettled([run]);
      for (const owner of owners) {
        owner.stop();
      }
    }
  },
);
