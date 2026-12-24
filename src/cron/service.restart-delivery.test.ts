import { afterEach, expect, it, vi, type Mock } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { createFollowupRunner } from "../auto-reply/reply/followup-runner.js";
import { createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  readLatestSessionTranscriptReport,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { sendGatewayCronWebhook } from "../gateway/server-cron-notifications.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../state/openclaw-state-worker-context.js";
import {
  createGatewaySchedulerClock,
  createTestGatewayScheduler,
} from "../test-utils/gateway-scheduler-clock.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  advanceCronActiveJobGeneration,
  clearCronJobActive,
  markCronJobActive,
  requestActiveCronJobCancellation,
} from "./active-jobs.js";
import { sendCronAnnouncePayloadStrict } from "./delivery.js";
import { makeCronJob } from "./delivery.test-helpers.js";
import { CRON_EXTRAS_LEFT_OUT } from "./execution-error-constants.js";
import { readCronRunHistoryPageForTests } from "./run-history.test-support.js";
import { TEST_SCHEDULED_TURN } from "./scheduled-occurrence.test-support.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { CronService } from "./service.js";
import {
  createCronServiceWithStateForTest,
  setupCronServiceSuite,
} from "./service.test-harness.js";
import { abortActiveCronTaskRuns } from "./service/active-run-cancellation.js";
import { createCronCompletionDeliveryFence } from "./service/delivery-attempt-fence.js";
import * as runtimeMutations from "./service/runtime-mutation.js";
import type { CronServiceDeps } from "./service/state.js";
import { executeJobCoreWithTimeout } from "./service/timer-job-runner.js";
import { onTimer } from "./service/timer.test-support.js";
import { saveCronStore } from "./store.js";
import { cronStoreKey } from "./store/key.js";
import {
  claimCronRunReceiptForTest,
  inspectActiveCronRunReceipt,
} from "./store/run-receipt-store.test-support.js";

const transports = vi.hoisted(() => ({
  deliverOutboundPayloads:
    vi.fn<typeof import("../infra/outbound/deliver.js").deliverOutboundPayloadsInternal>(),
}));

vi.mock("./isolated-agent/delivery-target.js", () => ({
  resolveDeliveryTarget: async () => ({
    ok: true,
    channel: "telegram",
    to: "123",
    mode: "implicit",
  }),
}));
vi.mock("../infra/outbound/deliver.js", () => ({
  deliverOutboundPayloads: transports.deliverOutboundPayloads,
  deliverOutboundPayloadsInternal: transports.deliverOutboundPayloads,
}));

const { makeStorePath } = setupCronServiceSuite({ prefix: "cron-restart-delivery-" });

afterEach(() => vi.unstubAllGlobals());

const result = "scheduled result";
const interruptedError = "cron: job interrupted by gateway restart";
it.for([
  ["announce", "after-acceptance", "at", 0],
  ["webhook", "after-acceptance", "at", 0],
  ["announce", "before-delivery", "at", 0],
  ["webhook", "before-delivery", "at", 0],
  ["announce", "legacy-unknown", "at", 0],
  ["webhook", "legacy-unknown", "at", 0],
  ["announce", "before-delivery", "every", 0],
  ["announce", "before-delivery", "every", 5],
] as const)(
  "recovers %s interrupted %s (%s, %i prior failures) without duplicating its completion",
  async ([mode, interrupted, scheduleKind, priorErrors], { signal }) => {
    const { storePath } = await makeStorePath();
    const clock = createGatewaySchedulerClock(Date.now());
    const reachedInterruption = createTestCheckpoint();
    const acknowledgment = createDeferred();
    const received: string[] = [];
    const receive = async (text: string) => {
      received.push(text);
      if (interrupted !== "before-delivery" && received.length === 1) {
        reachedInterruption.resolve();
        await acknowledgment.promise;
      }
    };
    transports.deliverOutboundPayloads.mockImplementation(async ({ payloads, onDeliveryBatch }) => {
      await receive(payloads.map((payload) => payload.text).join("\n"));
      onDeliveryBatch?.(true);
      return [{ channel: "telegram", messageId: `completion-${received.length}` }];
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof fetch>(async (_url, init) => {
        const body = init?.body;
        if (typeof body !== "string") {
          throw new Error("Expected JSON webhook body");
        }
        const event: { summary: string } = JSON.parse(body);
        await receive(event.summary);
        return new Response(null, { status: 204 });
      }),
    );
    let executionCount = 0;
    const runIsolatedAgentJob: CronServiceDeps["runIsolatedAgentJob"] = async ({
      job,
      abortSignal,
      deliveryAttemptFence,
    }) => {
      executionCount += 1;
      if (interrupted === "before-delivery" && executionCount === 1) {
        reachedInterruption.resolve();
        await acknowledgment.promise;
        return { status: "skipped" };
      }
      if (mode === "announce") {
        await deliveryAttemptFence?.beforeAttempt();
        await sendCronAnnouncePayloadStrict({
          deps: {},
          cfg: {},
          agentId: "main",
          jobId: job.id,
          target: { channel: "telegram", to: "123" },
          payload: { text: result },
          omissionWarning: CRON_EXTRAS_LEFT_OUT,
          abortSignal: abortSignal!,
          completion: {
            job,
            runStartedAt: job.state.runningAtMs!,
            deliveryAttemptFence,
          },
        });
      }
      return { status: "ok", summary: result, delivered: mode === "announce" };
    };
    const deps = cronTestDeps({
      storePath,
      runIsolatedAgentJob,
      sendCronWebhook: async (params) =>
        await sendGatewayCronWebhook({
          ...params,
          ssrfPolicy: { allowedHostnames: ["127.0.0.1"] },
        }),
    });
    const createOwner = (ownerClock: typeof clock) => ({
      ...createCronServiceWithStateForTest({
        ...deps,
        scheduler: createTestGatewayScheduler(ownerClock.clock),
        nowMs: ownerClock.clock.now,
      }),
      clock: ownerClock,
    });
    const first = createOwner(clock);
    const replacement = createOwner(createGatewaySchedulerClock(Date.now() + 60_000));
    const secondReplacement = createOwner(createGatewaySchedulerClock(Date.now() + 240_000));
    const restart = async (previous: typeof first, next: typeof first, jobId: string) => {
      previous.cron.stop();
      advanceCronActiveJobGeneration();
      if (previous !== first) {
        next.clock.setTime(previous.clock.clock.now() + 60_000);
      }
      await next.cron.start();
      if (previous === first && interrupted === "before-delivery") {
        const recovered = await next.cron.readJob(jobId);
        const retryAtMs = recovered?.state.nextRunAtMs;
        expect(recovered?.state.consecutiveErrors).toBe(priorErrors);
        expect(retryAtMs).toBeGreaterThan(next.clock.clock.now());
        await next.clock.advanceTo(retryAtMs!);
      } else {
        await next.clock.advanceBy(120_000);
      }
      await onTimer(next.state);
    };
    const expectedDeliveries = interrupted === "before-delivery" ? [] : [result];
    const expectRecoveredOnce = () => {
      expect(received).toEqual([result]);
      expect(executionCount).toBe(interrupted === "before-delivery" ? 2 : 1);
    };
    let tick: Promise<void> | undefined;
    let settled: PromiseSettledResult<void>[];
    try {
      await first.cron.start();
      const job = await first.cron.add(
        cronTestInput({
          ...(interrupted === "before-delivery" ? { deleteAfterRun: false } : {}),
          schedule:
            scheduleKind === "at"
              ? { kind: "at", at: new Date(clock.clock.now() + 1_000).toISOString() }
              : {
                  kind: "every",
                  everyMs: 24 * 60 * 60_000,
                  anchorMs: clock.clock.now() + 1_000,
                },
          state: { consecutiveErrors: priorErrors },
          delivery:
            mode === "announce"
              ? { mode, channel: "telegram", to: "123" }
              : { mode, to: "http://127.0.0.1/completion" },
        }),
      );
      clock.setTime(job.state.nextRunAtMs!);
      tick = onTimer(first.state);
      await reachedInterruption.waitBefore(
        tick,
        "Cron run settled before reaching the interruption",
        signal,
      );
      expect(received).toEqual(expectedDeliveries);
      const receipt = inspectActiveCronRunReceipt({ storePath, jobId: job.id });
      expect(receipt).toBeDefined();
      expect((await first.cron.readJob(job.id))?.state.runningReceiptId).toBe(receipt?.receiptId);
      if (interrupted === "legacy-unknown") {
        openOpenClawStateDatabase()
          .db.prepare(
            "UPDATE cron_run_receipts SET delivery_attempt_state = 'unknown' WHERE receipt_id = ?",
          )
          .run(receipt!.receiptId);
      }

      await restart(first, replacement, job.id);
      expectRecoveredOnce();
      const recovered = await replacement.cron.readJob(job.id);
      expect(recovered).toMatchObject({
        enabled: scheduleKind !== "at",
        state: {
          lastRunStatus: interrupted === "before-delivery" ? "ok" : "error",
          ...(interrupted !== "before-delivery"
            ? { lastError: interruptedError, lastDeliveryStatus: "unknown" }
            : { lastDeliveryStatus: "delivered" }),
        },
      });
      if (scheduleKind === "at") {
        expect(recovered?.state.nextRunAtMs).toBeUndefined();
      } else {
        expect(recovered?.state.nextRunAtMs).toBeGreaterThan(replacement.clock.clock.now());
      }
      expect(recovered?.state.startupCatchupAtMs).toBeUndefined();
      expect(inspectActiveCronRunReceipt({ storePath, jobId: job.id })).toBeUndefined();
      if (interrupted !== "before-delivery") {
        expect(recovered?.deleteAfterRun).toBe(true);
      }
      const readHistory = () =>
        readCronRunHistoryPageForTests({ storeKey: cronStoreKey(storePath), jobId: job.id })
          .entries;
      const history = readHistory();
      expect(history).toHaveLength(interrupted === "before-delivery" ? 2 : 1);
      expect(history).toContainEqual(
        expect.objectContaining({
          status: "error",
          error: interruptedError,
          runAtMs: receipt?.startedAtMs,
          deliveryStatus: "unknown",
        }),
      );
      const warnings = history.flatMap(
        ({ diagnostics }) => diagnostics?.entries.map(({ message }) => message) ?? [],
      );
      expect(warnings).toEqual(
        mode === "announce" && interrupted !== "before-delivery" ? [CRON_EXTRAS_LEFT_OUT] : [],
      );
      expect(
        openOpenClawStateDatabase()
          .db.prepare("SELECT status FROM cron_run_receipts WHERE receipt_id = ?")
          .get(receipt!.receiptId),
      ).toMatchObject({ status: "interrupted" });

      await restart(replacement, secondReplacement, job.id);
      expectRecoveredOnce();
      expect(await secondReplacement.cron.readJob(job.id)).toEqual(recovered);
      expect(readHistory()).toEqual(history);
    } finally {
      const owners = [first, replacement, secondReplacement];
      for (const owner of owners) {
        owner.cron.stop();
      }
      acknowledgment.resolve();
      settled = await Promise.allSettled([
        tick,
        ...owners.map((owner) => owner.cron.waitForIdle()),
      ]);
    }
    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        throw outcome.reason;
      }
    }
  },
);

it.for([
  ["settled", 0, 2],
  ["cold original", 1, 2],
  ["cold replacement", 2, 2],
  ["explicit cancel", 0, 1],
  ["unattributed abort", 0, 1],
  ["settled in-flight edit", 0, 1],
  ["cold in-flight edit", 1, 1],
  ["changed definition", 0, 1],
  ["metadata edit", 0, 2],
  ["manual before retry", 0, 2],
  ["provider backoff", 0, 3],
  ["cold provider backoff", 3, 3],
  ["paused provider backoff", 0, 3],
  ["cold paused provider backoff", 3, 3],
  ["paused provider backoff, hours before resume", 0, 3],
  ["paused provider backoff, hours after resume", 0, 3],
  ["paused provider backoff, clear idle after resume", 0, 3],
] as const)(
  "bounds one-shot restart recovery: %s",
  async ([scenario, coldAt, expectedRuns], { signal }) => {
    const { storePath } = await makeStorePath();
    const clock = createGatewaySchedulerClock(Date.now());
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const cancel = scenario === "explicit cancel";
    const editInFlight = scenario.endsWith("in-flight edit");
    const restart = scenario !== "unattributed abort";
    const seen: unknown[] = [];
    const run: Mock<CronServiceDeps["runIsolatedAgentJob"]> = vi.fn(async ({ job }) => {
      const m = job.state.restartRetryConsumed;
      seen.push(typeof m === "object" ? m.sessionId : m);
      if (scenario.includes("provider backoff") && run.mock.calls.length === 2) {
        return { status: "error" as const, error: "429 rate limit exceeded" };
      }
      if (
        run.mock.calls.length === coldAt ||
        cancel ||
        (editInFlight && run.mock.calls.length === 1)
      ) {
        entered.resolve();
        await release.promise;
      }
      return {
        status: "error" as const,
        sessionId: `s${run.mock.calls.length}`,
        error: restart ? "Gateway restarting." : "Aborted",
        errorClassification: { kind: "aborted" as const },
        interruptedByRestart: restart,
      };
    });
    const owner = () =>
      createCronServiceWithStateForTest(
        cronTestDeps({
          storePath,
          nowMs: clock.clock.now,
          scheduler: createTestGatewayScheduler(clock.clock),
          runIsolatedAgentJob: run,
        }),
      );
    const first = owner();
    let current = first;
    let abandoned: Promise<void> | undefined;
    try {
      await first.cron.start();
      const clearIdle = scenario.endsWith("clear idle after resume");
      const job = await first.cron.add(
        cronTestInput({
          schedule: { kind: "at", at: new Date(clock.clock.now() + 1000).toISOString() },
          delivery: { mode: "none" },
          ...(clearIdle ? { idleOnly: true } : {}),
        }),
      );
      for (let attempt = 0; attempt <= expectedRuns; attempt++) {
        const due = (await current.cron.readJob(job.id))?.state.nextRunAtMs;
        if (due === undefined) {
          break;
        }
        clock.setTime(due);
        const tick = onTimer(current.state);
        const editNow = editInFlight && attempt === 0;
        if (attempt + 1 === coldAt || cancel || editNow) {
          await entered.waitBefore(tick, "retry did not start", signal);
        }
        if (editNow) {
          await current.cron.update(job.id, {
            payload: { kind: "agentTurn", message: "new task" },
          });
          if (coldAt === 0) {
            release.resolve();
          }
        }
        if (attempt + 1 === coldAt) {
          abandoned = tick;
          current.cron.stop();
          advanceCronActiveJobGeneration();
          current = owner();
        } else {
          if (cancel) {
            requestActiveCronJobCancellation(job.id, "Cancelled by operator.");
            release.resolve();
          }
          await tick;
          if (attempt === 0 && scenario === "changed definition") {
            await current.cron.update(job.id, {
              payload: { kind: "agentTurn", message: "new task" },
            });
          }
          if (attempt === 0 && scenario === "metadata edit") {
            const pending = (await current.cron.readJob(job.id))?.state.nextRunAtMs;
            expect(pending).toBe(clock.clock.now());
            const metadata = {
              name: "renamed job",
              displayName: "new display name",
              description: "updated description",
            };
            await current.cron.update(job.id, metadata);
            expect(await current.cron.readJob(job.id)).toMatchObject({
              ...metadata,
              enabled: true,
              state: { nextRunAtMs: pending },
            });
          }
          if (attempt === 1 && scenario.includes("paused provider backoff")) {
            const retry = (await current.cron.readJob(job.id))?.state.nextRunAtMs;
            expect(retry).toBeGreaterThan(clock.clock.now());
            await current.cron.update(job.id, { enabled: false });
            const activeHours = { start: "00:00", end: "24:00", timezone: "UTC" };
            if (scenario.endsWith("hours before resume")) {
              await current.cron.update(job.id, { activeHours });
            }
            await current.cron.update(job.id, { enabled: true });
            if (scenario.endsWith("hours after resume")) {
              await current.cron.update(job.id, { activeHours });
            }
            if (clearIdle) {
              await current.cron.update(job.id, { idleOnly: null });
            }
            expect((await current.cron.readJob(job.id))?.state.nextRunAtMs).toBe(retry);
          }
          if (attempt === 0 && scenario === "manual before retry") {
            const pending = await current.cron.readJob(job.id);
            expect(pending?.state.nextRunAtMs).toBe(clock.clock.now());
            await expect(current.cron.run(job.id, "force")).resolves.toMatchObject({
              ran: false,
              reason: "already-running",
            });
            expect(await current.cron.readJob(job.id)).toMatchObject({
              enabled: true,
              state: { nextRunAtMs: pending?.state.nextRunAtMs },
            });
          }
          current.cron.stop();
          await current.cron.waitForIdle();
        }
        current.cron.pauseScheduling();
        await current.cron.start();
        current.state.schedulingPaused = false;
      }
      expect(run).toHaveBeenCalledTimes(expectedRuns);
      const ended = await current.cron.readJob(job.id);
      expect(ended).toMatchObject({ enabled: false, state: { oneShotEnded: true } });
      expect(ended?.state.nextRunAtMs).toBeUndefined();
      if (editInFlight) {
        expect(ended?.payload).toMatchObject({ message: "new task" });
        expect(ended?.state.restartRetryConsumed).toBeUndefined();
      }
      const want: Partial<Record<string, unknown[]>> = {
        "manual before retry": [undefined, "s1"],
        "provider backoff": [undefined, "s1", true],
        "cold original": [undefined, true],
      };
      if (want[scenario]) {
        expect(seen).toEqual(want[scenario]);
      }
    } finally {
      current.cron.stop();
      first.cron.stop();
      release.resolve();
      await Promise.all([abandoned, first.cron.waitForIdle(), current.cron.waitForIdle()]);
    }
  },
);

it("records a rejected durable attempt as not delivered before webhook dispatch", async () => {
  const { storePath } = await makeStorePath();
  const sendCronWebhook = vi.fn<NonNullable<CronServiceDeps["sendCronWebhook"]>>();
  const runMutation = runtimeMutations.runCronRuntimeMutation;
  const mutation = vi
    .spyOn(runtimeMutations, "runCronRuntimeMutation")
    .mockImplementation(async (params) => {
      if (params.type === "cron.markDeliveryStarted") {
        throw new Error("delivery attempt could not be committed");
      }
      await runMutation(params);
    });
  const cron = new CronService(
    cronTestDeps({
      storePath,
      runIsolatedAgentJob: async () => ({ status: "ok", summary: result }),
      sendCronWebhook,
    }),
  );
  try {
    await cron.start();
    const job = await cron.add(
      cronTestInput({
        delivery: { mode: "webhook", to: "https://example.invalid/completion" },
      }),
    );
    await cron.run(job.id, "force");
    expect(sendCronWebhook).not.toHaveBeenCalled();
    expect((await cron.readJob(job.id))?.state).toMatchObject({
      lastDelivered: false,
      lastDeliveryStatus: "not-delivered",
      lastDeliveryError: "delivery attempt could not be committed",
    });
  } finally {
    cron.stop();
    await cron.waitForIdle();
    mutation.mockRestore();
  }
});

it("records a retired cron follow-up without replay", () =>
  withOpenClawTestState({ label: "withheld-cron-followup" }, async (fixture) => {
    setRuntimeConfigSnapshot({});
    const target = {
      agentId: "main",
      sessionKey: "agent:main:withheld-cron",
      sessionId: "withheld-cron",
    };
    await replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: 1 });
    const storePath = fixture.statePath("cron", "jobs.json");
    const job = makeCronJob({ agentId: target.agentId });
    await saveCronStore(storePath, { version: 1, jobs: [job] });
    const receipt = claimCronRunReceiptForTest(storePath, job, Date.now());
    const { state: cron } = createCronServiceWithStateForTest(cronTestDeps({ storePath }));
    const queued = createQueueTestRun({ prompt: "Continue the cron goal" }, target);
    const marker = markCronJobActive(job.id);
    const fence = createCronCompletionDeliveryFence({
      state: cron,
      job,
      handle: receipt,
      activeJobMarker: marker,
      signal: new AbortController().signal,
    });
    queued.run.scheduledAutomation = {
      ...TEST_SCHEDULED_TURN,
      job,
      deliveryAttemptFence: fence,
    };
    queued.operatorAuthority = createTestOperatorAuthority({
      profileId: "guest",
      scopes: ["operator.write"],
    });
    clearCronJobActive(job.id, marker);

    await createFollowupRunner({
      typingMode: "never",
      defaultModel: "gpt-test",
    })(queued);

    expect(
      readCronRunHistoryPageForTests({ storeKey: receipt.storeKey, jobId: job.id }).entries,
    ).toContainEqual(
      expect.objectContaining({
        status: "error",
        delivered: false,
        deliveryStatus: "not-delivered",
        error: "cron delivery owner retired",
        sessionKey: target.sessionKey,
      }),
    );
    expect(
      await readLatestSessionTranscriptReport(target, ["run-failed-before-reply"]),
    ).toMatchObject({
      ok: true,
      value: {
        content: "withheld: cron delivery owner retired",
      },
    });
    expect(fence.assertCurrent).toThrow("cron delivery owner retired");
  }));

it.each([CRON_EXTRAS_LEFT_OUT, undefined])(
  "keeps the warning %s when a stop interrupts delivery",
  (warning) =>
    withOpenClawTestState({ label: "interrupted-cron-warning" }, async (fixture) => {
      const storePath = fixture.statePath("cron", "jobs.json");
      const job = makeCronJob({ agentId: "main" });
      job.payload = { kind: "agentTurn", message: "Count orders" };
      await saveCronStore(storePath, { version: 1, jobs: [job] });
      const runReceipt = claimCronRunReceiptForTest(storePath, job, Date.now());
      const activeJobMarker = markCronJobActive(job.id);
      const { state } = createCronServiceWithStateForTest(
        cronTestDeps({
          storePath,
          runIsolatedAgentJob: async ({ deliveryAttemptFence }) => {
            await deliveryAttemptFence?.beforeAttempt();
            await deliveryAttemptFence?.beforeAttempt(warning);
            abortActiveCronTaskRuns("Gateway restarting.");
            return { status: "ok" };
          },
        }),
      );
      const stopped = await executeJobCoreWithTimeout(state, job, {
        runReceipt,
        runReceiptContext: captureOpenClawStateWorkerContext(),
        activeJobMarker,
      });
      clearCronJobActive(job.id, activeJobMarker);
      expect(stopped).toMatchObject({ status: "error", error: "Gateway restarting." });
      expect(stopped.diagnostics?.entries.map(({ message }) => message)).toEqual([
        "Gateway restarting.",
        ...(warning ? [warning] : []),
      ]);
    }),
);
