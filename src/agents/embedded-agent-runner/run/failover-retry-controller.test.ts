import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as diagnosticsTimeline from "../../../infra/diagnostics-timeline.js";
import { classifyFailoverSignalCore } from "../../failover/classify-core.js";

const mocks = vi.hoisted(() => ({
  sleepWithAbort: vi.fn(async (_ms: number, _abortSignal?: AbortSignal): Promise<void> => {}),
  isNetworkOffline: vi.fn(async (..._args: unknown[]): Promise<boolean> => false),
  markAuthProfileFailure: vi.fn(async (_failure: object): Promise<void> => {}),
}));

vi.mock("../../auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auth-profiles.js")>()),
  markAuthProfileFailure: mocks.markAuthProfileFailure,
}));

// mock-isolation: the machine running the tests cannot be taken offline.
vi.mock("../../../infra/net/network-offline.js", () => ({
  isNetworkOffline: mocks.isNetworkOffline,
}));

vi.mock("../logger.js", async () => {
  const actual = await vi.importActual<typeof import("../logger.js")>("../logger.js");
  return { ...actual, log: { ...actual.log, warn: vi.fn(), error: vi.fn() } };
});

vi.mock("../../../infra/backoff.js", async () => {
  const actual = await vi.importActual<typeof import("../../../infra/backoff.js")>(
    "../../../infra/backoff.js",
  );
  return { ...actual, sleepWithAbort: mocks.sleepWithAbort };
});

import { createQueueTestRun } from "../../../auto-reply/reply/queue.test-helpers.js";
import type { Model } from "../../../llm/types.js";
import type { CommandQueueEnqueueFn } from "../../../process/command-queue.types.js";
import { getSessionControllerEntryForOperation } from "../../../sessions/session-controller.identity.js";
import { createReplyOperation } from "../../../sessions/session-controller.js";
import {
  attachSessionControllerInputOperation,
  releaseSessionControllerClaim,
} from "../../../sessions/session-controller.mailbox-claim.js";
import { retireSessionControllerInput } from "../../../sessions/session-controller.mailbox-source.js";
import { reserveSessionControllerSource } from "../../../sessions/session-controller.mailbox.js";
import { attachModelProviderRequestTransport } from "../../provider-request-config.js";
import { log } from "../logger.js";
import { withReleasableExecutionCapacity } from "./execution-capacity.js";
import {
  createRetryController,
  type RetryRunParams,
} from "./failover-retry-controller.test-support.js";
import { createProviderRetryState, type RunModelWorkState } from "./retry-budget.js";

const { sleepWithAbort: sleep } = mocks;

const rotationContext = {
  failoverProvider: "openai",
  failoverModel: "gpt-5.6-luna",
  logFallbackDecision: () => {},
};

const nativeRuntime = {
  snapshot: () => ({ pluginHarnessOwnsTransport: true, agentHarness: { id: "native" } }),
};

function clock(initialMs = 1_000_000) {
  let nowMs = initialMs;
  let wallOffsetMs = 0;
  vi.spyOn(Date, "now").mockImplementation(() => nowMs + wallOffsetMs);
  vi.spyOn(performance, "now").mockImplementation(() => nowMs - initialMs);
  return (ms: number, wallStepMs = 0) => {
    nowMs += ms;
    wallOffsetMs += wallStepMs;
  };
}
function expectNoRetry() {
  expect(sleep).not.toHaveBeenCalled();
  expect(onRetry).not.toHaveBeenCalled();
}
type Controller = ReturnType<typeof createRetryController>;
type RetryInput = Parameters<Controller["maybeRetryTransient"]>[0];
async function checkRetry(input: RetryInput, expected = true) {
  await expect(controller.maybeRetryTransient(input)).resolves.toBe(expected);
}
async function useRealSleep() {
  const actual = await vi.importActual<typeof import("../../../infra/backoff.js")>(
    "../../../infra/backoff.js",
  );
  sleep.mockImplementation(actual.sleepWithAbort);
  vi.useFakeTimers();
}
const rotate = (reason: Parameters<Controller["advanceAuthProfile"]>[0] = "rate_limit") =>
  controller.advanceAuthProfile(reason, rotationContext);

let controller: Controller;
const onRetry = vi.fn<NonNullable<RetryInput["onRetry"]>>();
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

beforeEach(() => {
  controller = createRetryController();
  onRetry.mockReset();
  sleep.mockReset().mockResolvedValue(undefined);
  mocks.isNetworkOffline.mockReset().mockResolvedValue(false);
  mocks.markAuthProfileFailure.mockClear();
});

it.each([
  { delays: [2000, 4000] },
  { delays: [2000, 4000, 8000, 15000, 30000] },
  { delays: [60000] },
])("uses exact scheduled waits and stops at the schedule length: $delays", async ({ delays }) => {
  const random = vi.spyOn(Math, "random");
  const retry = { reason: "server_error", retryDelaysMs: delays, retryAfterMs: 60000 } as const;
  for (const delay of delays) {
    await checkRetry(retry);
    expect(sleep.mock.lastCall?.[0]).toBe(delay);
  }
  await checkRetry(retry, false);
  expect(sleep).toHaveBeenCalledTimes(delays.length);
  expect(random).not.toHaveBeenCalled();
});

it.each([0, 1])("lets user retry budget %s lower the schedule cap", async (budget) => {
  controller.observeAttempt({ providerRetryMaxRetries: budget });
  const retry = { reason: "server_error", retryDelaysMs: [2000, 4000] } as const;
  for (let count = 0; count < budget; count++) {
    await checkRetry(retry);
  }
  await checkRetry(retry, false);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual(budget ? [2000] : []);
});

it.each([
  { cap: 2000, allowed: false },
  { cap: 60000, allowed: true },
  { cap: 0, allowed: true },
])("keeps scheduled rate-limit waits within saved cap $cap", async ({ cap, allowed }) => {
  await checkRetry(
    {
      reason: "rate_limit",
      retryDelaysMs: [60000],
      retryAfterMs: 60000,
      maxRetryDelayMs: cap,
    },
    allowed,
  );
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual(allowed ? [60000] : []);
});

it("honors disabled transient retries even when a provider supplies a schedule", async () => {
  controller = createRetryController({ runParams: { retryTransientErrors: false } });
  await checkRetry({ reason: "server_error", retryDelaysMs: [2000, 4000] }, false);
  expectNoRetry();
});

it("shares the retry index between scheduled and ordinary transient failures", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  await checkRetry({ reason: "timeout" });
  await checkRetry({ reason: "server_error", retryDelaysMs: [2000, 4000, 8000] });
  await checkRetry({ reason: "overloaded", retryDelaysMs: [2000, 4000, 8000] });
  await checkRetry({ reason: "server_error", retryDelaysMs: [2000, 4000] }, false);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([1000, 4000, 8000]);
});

const idleRetry = { reason: "timeout", idleTimedOut: true } satisfies RetryInput;

it.each([
  ["a fallback", { fallbackConfigured: true }, { isFinalFallbackAttempt: false }, 1],
  ["a one-shot CLI run", {}, { oneShotCliRun: true }, 2],
] as const)(
  "keeps idle retries few and separate from earlier server errors with %s",
  async (_label, options, runParams, idleRetries) => {
    controller = createRetryController({ ...options, runParams });
    await checkRetry({ reason: "server_error" });
    await checkRetry({ reason: "server_error" });
    for (let count = 0; count < idleRetries; count += 1) {
      await checkRetry(idleRetry);
    }
    await checkRetry(idleRetry, false);
    expect(controller.transientRetryCount).toBe(2 + idleRetries);
  },
);

it("keeps asking a silent model with growing pauses and says so once", async () => {
  const advance = clock();
  controller = createRetryController({ runParams: { timeoutMs: 3_600_000 } });
  sleep.mockImplementation(async (ms) => advance(ms));
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  const onWait = vi.fn();
  const pauses: number[] = [];
  for (let count = 0; count < 12; count += 1) {
    const before = performance.now();
    await checkRetry({ ...idleRetry, onRetry, onWait });
    pauses.push((performance.now() - before) / 1000);
  }
  expect(pauses).toEqual([1, 2, 4, 8, 16, 32, 64, 128, 256, 300, 300, 300]);
  expect(onWait.mock.calls.filter(([, tellPerson]) => tellPerson)).toHaveLength(1);
  expect(onRetry).not.toHaveBeenCalled();
});

it("tells the person once when the model answers in between two silent periods", async () => {
  const advance = clock();
  controller = createRetryController({ runParams: { timeoutMs: 3_600_000 } });
  sleep.mockImplementation(async (ms) => advance(ms));
  const onWait = vi.fn();
  for (let count = 0; count < 16; count += 1) {
    if (count === 8) {
      controller.observeAttempt({ hasSuccessfulModelResponse: true });
    }
    await checkRetry({ ...idleRetry, onWait });
  }
  expect(onWait.mock.calls.filter(([, tellPerson]) => tellPerson)).toHaveLength(1);
});

it.each([
  { from: "a person", writtenByPerson: true, takesOver: true },
  { from: "a person, held for a command result", writtenByPerson: true, held: true },
  { from: "a person who is deleting it", writtenByPerson: true, withdrawing: true },
  { from: "a person, sent before the running one", writtenByPerson: true, older: true },
  { from: "group chatter or an internal result", writtenByPerson: false },
])("lets only a ready message take over from a silent model: $from", async (message) => {
  const key = `agent:main:takeover-${randomUUID()}`;
  const operation = createReplyOperation({
    sessionKey: key,
    sessionId: randomUUID(),
    resetTriggered: false,
  });
  const reserve = () => reserveSessionControllerSource(key, { policy: { mode: "followup" } });
  const earlier = reserve();
  const later = reserve();
  const [running, input] = message.older ? [later, earlier] : [earlier, later];
  input.custody.enqueued = true;
  input.phase = "waiting";
  input.writtenByPerson = message.writtenByPerson;
  input.chatAwaitsResult = () => message.held === true;
  input.withdrawalHolds = message.withdrawing ? 1 : 0;
  const run = createQueueTestRun({ prompt: "running" }, { sessionKey: key });
  attachSessionControllerInputOperation({ ...run, controllerInput: running }, operation);
  const claim = getSessionControllerEntryForOperation(operation).mailbox!.claim!;
  const advance = clock();
  sleep.mockImplementation(async (ms) => advance(ms));
  controller = createRetryController({
    runParams: {
      timeoutMs: 3_600_000,
      replyOperation: operation,
      abortSignal: operation.abortSignal,
    },
  });
  try {
    await checkRetry(idleRetry);
    const second = controller.maybeRetryTransient(idleRetry);
    await (message.takesOver
      ? expect(second).rejects.toThrow("superseded")
      : expect(second).resolves.toBe(true));
    expect(operation.abortSignal.aborted).toBe(message.takesOver === true);
  } finally {
    input.withdrawalHolds = 0;
    releaseSessionControllerClaim(claim);
    retireSessionControllerInput(input);
    operation.complete();
  }
});

it("keeps the configured retry window for a silent model", async () => {
  controller.observeAttempt({ providerRetryMaxWindowMs: 1 });
  await checkRetry(idleRetry, false);
});

it("keeps a closing request on its account while the model is silent", async () => {
  const advance = clock();
  sleep.mockImplementation(async (ms) => advance(ms));
  const advanceAttemptAuthProfile = vi.fn(async () => true);
  controller = createRetryController({
    fallbackConfigured: true,
    runParams: { isFinalFallbackAttempt: false, timeoutMs: 3_600_000 },
    runtime: { advanceAttemptAuthProfile },
  });
  for (let count = 0; count < 6; count += 1) {
    await checkRetry({ ...idleRetry, closingRequest: true });
  }
  expect(advanceAttemptAuthProfile).not.toHaveBeenCalled();
});

it("stops asking once the model has been silent for the run's time limit", async () => {
  const advance = clock();
  sleep.mockImplementation(async (ms) => advance(ms));
  controller = createRetryController({ runParams: { timeoutMs: 10_000 } });
  advance(70_000);
  await checkRetry(idleRetry);
  sleep.mockImplementationOnce(async () => advance(20_000));
  await checkRetry(idleRetry, false);
  controller = createRetryController({ runParams: { timeoutMs: 10_000 } });
  await checkRetry(idleRetry);
  advance(9_500);
  await checkRetry(idleRetry, false);
});

const connectionRetry = {
  reason: "timeout",
  code: "ECONNREFUSED",
  failoverEligible: true,
  connectionFailureReplaySafe: true,
  maxRetryDelayMs: 60_000,
} satisfies RetryInput;

it.each<[string, Parameters<Controller["observeAttempt"]>[0]]>([
  ["partial output", { assistantTexts: ["Still working"] }],
  ["a settled read", { toolMetas: [{ toolName: "read", replaySafe: true }] }],
  ["a zero-usage response", { hasSuccessfulModelResponse: true }],
])("preserves recovery after %s across runtime refresh", async (_label, work) => {
  const retryState = createProviderRetryState();
  const previous = createRetryController({ retryState });
  previous.observeAttempt(work);
  controller = createRetryController({
    retryState,
    fallbackConfigured: true,
    runParams: { isFinalFallbackAttempt: false },
  });
  controller.observeAttempt({});
  for (let retry = 0; retry < 3; retry += 1) {
    await checkRetry(connectionRetry);
  }
});

it("does not rotate or cool an account when the time budget hands off a refused connection", async () => {
  const advanceTime = clock();
  const advanceAttemptAuthProfile = vi.fn(async () => true);
  controller = createRetryController({
    fallbackConfigured: true,
    runParams: { isFinalFallbackAttempt: false },
    runtime: { advanceAttemptAuthProfile },
  });
  advanceTime(31_000);
  await checkRetry(connectionRetry, false);
  await expect(rotate("timeout")).resolves.toBe(false);
  expect(advanceAttemptAuthProfile).not.toHaveBeenCalled();
  expect(controller.resolveAuthProfileFailureReason("timeout")).toBeNull();
  expectNoRetry();
});

const unboundedFallback = { fallbackConfigured: true, runParams: { timeoutMs: 2_147_483_647 } };

it.each([
  ["no fallback: retries", false, true],
  ["a fallback can take over: moves on", true, false],
] as const)(
  "charges a stalled attempt to the outage window only for fallback (%s)",
  async (_label, fallback, retried) => {
    const advanceTime = clock();
    sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
    controller = createRetryController(fallback ? unboundedFallback : {});
    await checkRetry({ reason: "timeout" });
    advanceTime(134_000);
    await checkRetry({ reason: "timeout" }, retried);
  },
);

it("bounds outage-window waits without a fallback after excluding attempts and stated waits", async () => {
  const advanceTime = clock();
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
  await checkRetry({ reason: "server_error", maxRetryDelayMs: 900_000 });
  advanceTime(300_000);
  await checkRetry({ reason: "overloaded", retryAfterMs: 344_000, maxRetryDelayMs: 900_000 });
  for (let retry = 0; retry < 5; retry += 1) {
    advanceTime(120_000);
    await checkRetry({ reason: "overloaded", maxRetryDelayMs: 900_000 });
  }
  await checkRetry({ reason: "overloaded", maxRetryDelayMs: 900_000 }, false);
  expect(controller.transientRetryCount).toBe(7);
});

it("keeps scheduled waits inside the existing outage window", async () => {
  const advance = clock();
  controller = createRetryController(unboundedFallback);
  await checkRetry({ reason: "server_error", retryDelaysMs: [2000, 4000] });
  advance(88000);
  await checkRetry(
    { reason: "server_error", retryDelaysMs: [2000, 4000], retryAfterMs: 1000 },
    false,
  );
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([2000]);
});

it("does not announce or schedule a retry after the reply watchdog stops the operation", async () => {
  const abort = new AbortController();
  const error = Object.assign(new Error("Reply operation stalled"), {
    name: "AbortError",
    code: "OPENCLAW_SESSION_WATCHDOG",
  });
  controller = createRetryController({ runParams: { abortSignal: abort.signal } });
  abort.abort(error);
  await expect(controller.maybeRetryTransient({ reason: "timeout", onRetry })).rejects.toBe(error);
  expectNoRetry();
});

it("makes one model request for a classified memory failure without scheduling a retry", async () => {
  let requests = 0;
  const request = async () => {
    requests += 1;
    return classifyFailoverSignalCore({
      status: 500,
      message: "model requires more system memory (10.2 GiB) than is available (5.1 GiB)",
    });
  };
  for (;;) {
    const classification = await request();
    if (classification?.kind !== "reason") {
      throw new Error("Expected a classified provider failure");
    }
    if (!(await controller.maybeRetryTransient({ reason: classification.reason, onRetry }))) {
      break;
    }
  }
  expect(requests).toBe(1);
  expectNoRetry();
});

it("reports the one output-limit continuation independently of transient attempts", async () => {
  const advanceTime = clock();
  controller = createRetryController({ fallbackConfigured: true });
  await controller.maybeRetryTransient({ reason: "server_error" });
  advanceTime(60_000);
  expect(await controller.maybeRetryTransient({ reason: "output_limit", onRetry })).toBe(true);
  expect(onRetry).toHaveBeenCalledWith(
    expect.objectContaining({ attempt: 1, maxRetries: 1, reason: "output_limit" }),
  );
  expect(await controller.maybeRetryTransient({ reason: "output_limit" })).toBe(false);
});

it("omits provider and credential metadata from retry decisions", async () => {
  const emit = vi.spyOn(diagnosticsTimeline, "emitDiagnosticsTimelineEvent");
  await checkRetry({ reason: "auth", message: "private-error", retryAfterMs: 1000 }, false);
  const events = emit.mock.calls
    .map(([event]) => event)
    .filter((event) => event.name === "model.retry.decision");
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toMatch(/private-error|openai:p1|modelId|provider|sessionId/);
});

it.each([
  [0, [500, 1000, 2000, 4000, 8000, 16000], 30000],
  [0.999, [1499, 2998, 5996, 11992, 23984, 47968], 60000],
] as const)(
  "caps sixteen-attempt rate-limit backoff (jitter=%s)",
  async (jitter, initialDelays, cap) => {
    vi.spyOn(Math, "random").mockReturnValue(jitter);
    for (let attempt = 2; attempt <= 16; attempt++) {
      await checkRetry({ reason: "rate_limit", retryAfterMs: 200 });
    }
    await checkRetry({ reason: "rate_limit" }, false);
    expect(controller.rateLimitRetriesExhausted).toBe(15);
    expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([
      ...initialDelays,
      ...Array.from({ length: 9 }, () => cap),
    ]);
  },
);

it.each([
  [undefined, 3, 15],
  [3, 0, 3],
  [30, 0, 15],
  [0, 0, 0],
] as const)(
  "shares retry ceilings (budget=%s, prior=%s, limit=%s)",
  async (budget, prior, limit) => {
    controller.observeAttempt({ providerRetryMaxRetries: budget });
    for (let retry = 0; retry < limit; retry++) {
      await checkRetry({ reason: retry < prior ? "server_error" : "rate_limit", onRetry });
    }
    await checkRetry({ reason: "rate_limit" }, false);
    expect(controller.rateLimitRetriesExhausted).toBe(limit);
    await checkRetry({ reason: "server_error" }, false);
    if (limit) {
      expect(onRetry).toHaveBeenLastCalledWith(expect.objectContaining({ maxRetries: limit }));
    } else {
      expectNoRetry();
    }
  },
);

it("retains the non-rate retry window after a long rate-limit wait", async () => {
  const advanceTime = clock();
  sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
  await checkRetry({ reason: "rate_limit", retryAfterMs: 120000 });
  expect(sleep).toHaveBeenCalledWith(120000, undefined);
  await checkRetry({ reason: "server_error" }, false);
});

it.each([
  [
    true,
    3,
    'HTTP 400: {"type":"error","error":{"type":"invalid_request_error","message":"You have reached your specified API usage limits. You will regain access on 2026-11-01 at 00:00 UTC."}}',
  ],
  [false, undefined, "429 daily request limit reached"],
] as const)("rejects exhausted usage windows (%s, %s, %s)", async (fallback, budget, message) => {
  controller = createRetryController({ fallbackConfigured: fallback });
  controller.observeAttempt({ providerRetryMaxRetries: budget });
  await checkRetry({ reason: "rate_limit", message, onRetry }, false);
  expectNoRetry();
});

it("waits for the provider floor before exhausting recovery and rotating credentials", async () => {
  const advance = vi.fn(async () => true);
  controller = createRetryController({
    runtime: { advanceAttemptAuthProfile: advance },
    fallbackConfigured: true,
  });
  controller.observeAttempt({ providerRetryMaxRetries: 1 });
  const retry = { reason: "rate_limit" as const, retryAfterMs: 2000 };
  await checkRetry(retry);
  expect(sleep).toHaveBeenCalledExactlyOnceWith(2000, undefined);
  await checkRetry(retry, false);
  expect(controller.rateLimitRetriesExhausted).toBe(1);
  await expect(rotate()).resolves.toBe(true);
  await expect(rotate()).rejects.toMatchObject({
    name: "FailoverError",
    reason: "rate_limit",
    status: 429,
  });
  expect(advance).toHaveBeenCalledTimes(1);
});

it("keeps the spent account rotation across a runtime refresh", async () => {
  const advance = vi.fn(async () => true);
  const options = {
    retryState: createProviderRetryState(),
    runtime: { advanceAttemptAuthProfile: advance },
    fallbackConfigured: true,
  };
  controller = createRetryController(options);
  await expect(rotate()).resolves.toBe(true);
  controller = createRetryController(options);
  expect(controller.rateLimitProfileRotations).toBe(1);
  await expect(rotate()).rejects.toMatchObject({ reason: "rate_limit", status: 429 });
  expect(advance).toHaveBeenCalledOnce();
});

it("remembers the latest account when overload follows an account limit", async () => {
  const retryState = createProviderRetryState();
  let account = 1;
  controller = createRetryController({
    retryState,
    fallbackConfigured: true,
    runtime: {
      snapshot: () => ({
        lastProfileId: `fixture:${account}`,
        pluginHarnessOwnsTransport: false,
        agentHarness: { id: "embedded" },
      }),
      advanceAttemptAuthProfile: async () => {
        account += 1;
        return true;
      },
    },
  });
  await expect(rotate()).resolves.toBe(true);
  await expect(rotate("overloaded")).resolves.toBe(true);
  expect(retryState.rateLimitRotation).toMatchObject({
    previousProfileId: "fixture:2",
    profileId: "fixture:3",
  });
  expect(retryState.rateLimitProfileRotations).toBe(1);
});

it("drops the shared TPM deadline but not the spent retry when a refresh removes fallback", async () => {
  const advanceTime = clock();
  const retryState = createProviderRetryState();
  controller = createRetryController({ retryState, fallbackConfigured: true });
  await checkRetry({
    reason: "rate_limit",
    message: "429 Rate limit reached in organization org-example on tokens per min (TPM).",
  });
  const deadline = controller.sharedTpmRetryDeadline;
  expect(deadline).toBeDefined();
  advanceTime(16_000);
  const retained = createRetryController({ retryState, fallbackConfigured: true });
  expect(retained.sharedTpmRetryDeadline).toBe(deadline);
  const removed = createRetryController({ retryState, fallbackConfigured: false });
  expect(removed.sharedTpmRetryDeadline).toBeUndefined();
  expect(removed.transientRetryCount).toBe(1);
});

it.each([-90_000, 0, 90_000])(
  "bounds shared TPM recovery across a %sms wall-clock step by retries and elapsed waiting",
  async (wallStepMs) => {
    const advanceTime = clock();
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
    const advance = vi.fn(async () => true);
    controller = createRetryController({
      fallbackConfigured: true,
      runtime: { advanceAttemptAuthProfile: advance },
    });
    const retry = {
      reason: "rate_limit" as const,
      message: "429 Rate limit reached in organization org-example on tokens per min (TPM).",
      retryAfterMs: 48,
    };
    await checkRetry(retry);
    advanceTime(0, wallStepMs);
    const queuedRetry = { ...retry, message: "429 Shared organization token rate limit budget." };
    await checkRetry(queuedRetry);
    await checkRetry(queuedRetry, false);
    await expect(rotate()).resolves.toBe(false);
    expect(advance).not.toHaveBeenCalled();
    expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([1_000, 2_000]);
    await checkRetry({ ...retry, failoverEligible: false });
    expect(sleep).toHaveBeenLastCalledWith(4_000, undefined);

    controller.observeAttempt({
      hasSuccessfulModelResponse: true,
      providerRetryMaxWindowMs: 180_000,
    });
    await checkRetry({ ...retry, retryAfterMs: 10_000 });
    await checkRetry({ ...retry, retryAfterMs: 10_000 }, false);
    expect(sleep).toHaveBeenCalledTimes(4);
  },
);

it.each([
  ["fallback", undefined, 30_000, "rate_limit", 9_897_000, false],
  ["replay-unsafe", false, 30_000, "rate_limit", 9_897_000, false],
  ["disabled cap", undefined, 0, "rate_limit", 9_897_000, true],
  ["absent cap", undefined, undefined, "rate_limit", 9_897_000, true],
  ["inside cap", undefined, 30_000, "rate_limit", 20_000, true],
  ["replay-unsafe at cap", false, 30_000, "rate_limit", 30_000, true],
  ["non-rate limit", undefined, 30_000, "server_error", 60_000, true],
  ["unrepresentable", undefined, undefined, "rate_limit", Infinity, false],
] as const)(
  "handles provider retry floors: %s",
  async (_name, failoverEligible, maxRetryDelayMs, reason, retryAfterMs, expected) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    controller = createRetryController({
      fallbackConfigured: true,
      runParams: { timeoutMs: 2_147_483_647 },
    });
    await checkRetry(
      { reason, retryAfterMs, maxRetryDelayMs, failoverEligible, onRetry },
      expected,
    );
    if (expected) {
      expect(sleep).toHaveBeenCalledWith(Math.max(1_000, retryAfterMs), undefined);
    } else {
      expectNoRetry();
    }
  },
);

it.each([false, true])("honors a floor beyond the native timer limit (abort=%s)", async (abort) => {
  await useRealSleep();
  const cancellation = new AbortController();
  const dayMs = 24 * 60 * 60 * 1000;
  const retryAfterMs = 30 * dayMs;
  controller = createRetryController({ runParams: { abortSignal: cancellation.signal } });
  const settled = vi.fn((result: boolean) => result);
  const retry = controller
    .maybeRetryTransient({ reason: "rate_limit", retryAfterMs })
    .then(settled);
  await vi.advanceTimersByTimeAsync(dayMs + 1);
  expect(settled).not.toHaveBeenCalled();
  if (abort) {
    const rejected = expect(retry).rejects.toMatchObject({ name: "AbortError" });
    cancellation.abort();
    await rejected;
  } else {
    await vi.advanceTimersByTimeAsync(retryAfterMs - dayMs - 2);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await expect(retry).resolves.toBe(true);
  }
  expect(vi.getTimerCount()).toBe(0);
});

it("does not truncate a provider wait to fit the remaining outage window", async () => {
  const advanceTime = clock();
  controller = createRetryController(unboundedFallback);
  await checkRetry({ reason: "timeout" });
  advanceTime(89_000);
  await checkRetry({ reason: "timeout", retryAfterMs: 2000 }, false);
  expect(sleep).toHaveBeenCalledOnce();
});

it.each([
  ["default", true, {}, {}, {}, false],
  ["longer retry window", true, {}, { providerRetryMaxWindowMs: 240_000 }, {}, false],
  ["larger budget", true, { timeoutMs: 360_000 }, {}, {}, true],
  ["explicit retries", true, {}, { providerRetryMaxRetries: 8 }, {}, true],
  ["explicit request timeout", true, {}, { providerRequestTimeoutExplicit: true }, {}, true],
  ["no fallback", false, {}, {}, {}, true],
  ["final fallback", true, { isFinalFallbackAttempt: true }, {}, {}, true],
  ["unlimited", true, { timeoutMs: 2_147_483_647 }, {}, {}, true],
  ["replay unsafe", true, {}, {}, { failoverEligible: false }, true],
  ["native", true, {}, {}, {}, true, nativeRuntime],
] as const)(
  "reserves bounded recovery time for fallback across a wall-clock step: %s",
  async (_name, fallback, params, settings, retryOptions, again, runtime?) => {
    const advanceTime = clock();
    controller = createRetryController({
      fallbackConfigured: fallback,
      runParams: { timeoutMs: 180_000, ...params },
      runtime,
    });
    controller.observeAttempt(settings);
    advanceTime(60_000);
    await checkRetry({ reason: "timeout", ...retryOptions });
    advanceTime(61_000, 90_000);
    await checkRetry({ reason: "timeout", ...retryOptions }, again);
    expect(sleep).toHaveBeenCalledTimes(again ? 2 : 1);
  },
);

it.each([
  [undefined, 3],
  [60_000, 2],
  [120_000, 4],
] as const)("bounds overload backoff by the %s ms retry window", async (windowMs, count) => {
  await useRealSleep();
  controller = createRetryController({ runParams: { timeoutMs: 300_000 } });
  const retry = {
    reason: "overloaded",
    retryDelaysMs: [30_000, 30_000, 30_000, 30_000, 30_000],
  } as const;
  for (let i = 0; i <= count; i++) {
    controller.observeAttempt({ providerRetryMaxWindowMs: windowMs });
    const pending = controller.maybeRetryTransient(retry);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(pending).resolves.toBe(i < count);
  }
  expect(controller.transientRetryCount).toBe(count);
});

it("leaves both ordinary and scheduled rate limits on their existing windows", async () => {
  controller.observeAttempt({ providerRetryMaxWindowMs: 1 });
  await checkRetry({ reason: "rate_limit", retryAfterMs: 10_000 });
  await checkRetry({ reason: "rate_limit", retryDelaysMs: [10_000, 10_000] });
  controller.observeAttempt({ providerRetryMaxWindowMs: 180_000 });
  await checkRetry({ reason: "rate_limit", retryDelaysMs: [10_000, 10_000, 100_000] }, false);
});

it("bounds transient retries across reasons and honors Retry-After", async () => {
  const advanceTime = clock();
  sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
  await checkRetry({ reason: "server_error", retryAfterMs: 60_000 });
  await checkRetry({ reason: "timeout", retryAfterMs: 30_000 });
  await checkRetry({ reason: "overloaded" }, false);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([60_000, 30_000]);
});

it("allows eight transient retries across failure reasons when the ceiling has room", async () => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    for (const reason of ["rate_limit", "overloaded", "timeout", "server_error"] as const) {
      await checkRetry({ reason });
    }
  }
  await checkRetry({ reason: "server_error" }, false);
});

it("lets auxiliary runs defer provider failures without sleeping or replaying", async () => {
  const advance = vi.fn(async () => true);
  controller = createRetryController({
    runtime: { advanceAttemptAuthProfile: advance },
    runParams: { retryTransientErrors: false },
  });
  for (const reason of ["rate_limit", "overloaded", "timeout", "server_error"] as const) {
    await checkRetry({ reason, onRetry }, false);
    await expect(rotate(reason)).resolves.toBe(false);
  }
  expect(advance).not.toHaveBeenCalled();
  expectNoRetry();
});

it.each([false, true])(
  "reports and closes the scheduled retry even when status rejects (%s)",
  async (rejects) => {
    await useRealSleep();
    vi.spyOn(Math, "random").mockReturnValue(0);
    const closeRetryWait = vi.fn();
    controller = createRetryController({ runParams: { onRetryWait: () => closeRetryWait } });
    if (rejects) {
      onRetry.mockRejectedValue(new Error("event sink disconnected"));
    }
    const retry = controller.maybeRetryTransient({ reason: "server_error", onRetry });
    expect(onRetry).toHaveBeenCalledWith({
      attempt: 1,
      maxRetries: 8,
      delayMs: 500,
      reason: "server_error",
    });
    await vi.advanceTimersByTimeAsync(500);
    await expect(retry).resolves.toBe(true);
    expect(sleep).toHaveBeenCalledWith(500, undefined);
    expect(closeRetryWait).toHaveBeenCalledWith(true);
  },
);

it("hands the watchdog rate-limit copy for the retries already completed", async () => {
  const onRetryWait = vi.fn<NonNullable<RetryRunParams["onRetryWait"]>>(() => vi.fn());
  controller = createRetryController({ runParams: { onRetryWait } });
  await checkRetry({ reason: "rate_limit" });
  await checkRetry({ reason: "rate_limit" });
  await checkRetry({ reason: "server_error" });
  expect(onRetryWait.mock.calls.map((call) => call[2]?.rateLimitStopMessage)).toEqual([
    "Rate-limit recovery stopped without a completed model response. Check completed work before trying again.",
    "Rate-limit recovery stopped after 1 automatic retry without a completed model response. Check completed work before trying again.",
    undefined,
  ]);
});

it("leaves no outage window behind when a provider-stated wait refuses the first retry", async () => {
  const advanceTime = clock();
  await checkRetry({ reason: "overloaded", retryAfterMs: 120_000 }, false);
  advanceTime(95_000);
  await checkRetry({ reason: "overloaded" });
  expect(sleep).toHaveBeenCalledOnce();
});

it.each([
  ["no fallback and no configured cap: stops", false, undefined, undefined, false],
  ["no fallback, wait above default 60s cap: stops", false, undefined, 60_000, false],
  ["no fallback, wait within configured cap: waits", false, undefined, 900_000, true],
  ["no fallback, disabled cap (0): waits", false, undefined, 0, true],
  ["replay-unsafe mid-turn, disabled cap (0): waits", true, false, 0, true],
  ["a replay-safe fallback can take over: moves on", true, true, 900_000, false],
  ["a replay-safe fallback with disabled cap (0): moves on", true, true, 0, false],
] as const)(
  "handles an overload whose provider-stated wait exceeds the retry window (%s)",
  async (_label, fallbackConfigured, failoverEligible, maxRetryDelayMs, retried) => {
    const advanceTime = clock();
    sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
    controller = createRetryController({ fallbackConfigured });
    const warn = vi.mocked(log.warn);
    warn.mockClear();
    await checkRetry(
      { reason: "overloaded", retryAfterMs: 344_000, maxRetryDelayMs, failoverEligible },
      retried,
    );
    if (retried) {
      expect(sleep).toHaveBeenCalledWith(344_000, undefined);
    } else {
      expect(sleep).not.toHaveBeenCalled();
      expect(warn).toHaveBeenLastCalledWith(
        expect.stringContaining("provider-stated wait of 344s exceeds the retry window"),
      );
    }
  },
);

it.each([
  { fallbackConfigured: false, retryAfterMs: 120_000 },
  { fallbackConfigured: true, retryAfterMs: 120_000 },
  { fallbackConfigured: false, retryAfterMs: 1_000, retryDelaysMs: [120_000] },
  { fallbackConfigured: true, retryAfterMs: 1_000, retryDelaysMs: [120_000] },
])(
  "keeps over-cap provider waits inside the original window: %o",
  async ({ fallbackConfigured, ...timing }) => {
    controller = createRetryController({ fallbackConfigured, runParams: { timeoutMs: 600_000 } });
    controller.observeAttempt({ providerRetryMaxWindowMs: 180_000 });
    const overload = { reason: "overloaded", ...timing } as const;
    await checkRetry({ ...overload, maxRetryDelayMs: 60_000 }, false);
    expectNoRetry();
    expect(log.warn).toHaveBeenLastCalledWith(
      expect.stringContaining("120s exceeds retry.provider.maxRetryDelayMs=60000"),
    );
    await checkRetry({ ...overload, maxRetryDelayMs: 120_000 });
    expect(sleep).toHaveBeenCalledExactlyOnceWith(120_000, undefined);
  },
);

it("identifies the fallback reserve when an over-cap wait fits the original window", async () => {
  controller = createRetryController({
    fallbackConfigured: true,
    runParams: { timeoutMs: 110_000 },
  });
  controller.observeAttempt({ providerRetryMaxWindowMs: 180_000 });
  await checkRetry({ reason: "overloaded", retryAfterMs: 70_000, maxRetryDelayMs: 60_000 }, false);
  expect(log.warn).toHaveBeenLastCalledWith(expect.stringContaining("time reserved for fallback"));
  expectNoRetry();
});

it("honors consecutive provider-stated overload waits up to the retry budget without exhausting the outage window", async () => {
  const advanceTime = clock();
  sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
  controller = createRetryController({ fallbackConfigured: false });
  controller.observeAttempt({ providerRetryMaxRetries: 4 });

  await checkRetry({ reason: "overloaded", retryAfterMs: 344_000, maxRetryDelayMs: 900_000 });
  await checkRetry({ reason: "overloaded", retryAfterMs: 344_000, maxRetryDelayMs: 900_000 });
  await checkRetry({ reason: "overloaded", maxRetryDelayMs: 900_000 });
  await checkRetry({ reason: "overloaded", retryAfterMs: 180_000, maxRetryDelayMs: 900_000 });
  await checkRetry(
    { reason: "overloaded", retryAfterMs: 180_000, maxRetryDelayMs: 900_000 },
    false,
  );

  expect(controller.transientRetryCount).toBe(4);
  expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([
    344_000,
    344_000,
    expect.any(Number),
    180_000,
  ]);
});

it("still stops when a provider-stated wait exceeds a positive maxRetryDelayMs or is unrepresentable with cap disabled", async () => {
  const advanceTime = clock();
  sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
  controller = createRetryController({ fallbackConfigured: false });
  const warn = vi.mocked(log.warn);
  warn.mockClear();

  await checkRetry(
    { reason: "overloaded", retryAfterMs: 1_000_000, maxRetryDelayMs: 900_000 },
    false,
  );
  expect(warn).toHaveBeenLastCalledWith(
    expect.stringContaining(
      "provider-stated wait of 1000s exceeds retry.provider.maxRetryDelayMs=900000",
    ),
  );
  await checkRetry({ reason: "overloaded", retryAfterMs: Infinity, maxRetryDelayMs: 0 }, false);
  expect(warn).toHaveBeenLastCalledWith(
    expect.stringContaining("floor exceeds representable time"),
  );
  expectNoRetry();
});

it("does not let retryAfterMs=0 bypass an elapsed outage window even with maxRetryDelayMs=0", async () => {
  const advanceTime = clock();
  sleep.mockImplementation(async (delayMs) => advanceTime(delayMs));
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  controller = createRetryController({ fallbackConfigured: false });
  const retry = { reason: "overloaded", retryAfterMs: 0, maxRetryDelayMs: 0 } as const;

  for (let attempt = 0; attempt < 6; attempt += 1) {
    await checkRetry(retry);
  }
  await checkRetry(retry, false);
  expect(sleep).toHaveBeenCalledTimes(6);
});

const effectiveModel = {
  provider: "demo",
  api: "openai-completions",
  baseUrl: "https://models.example.test/v1",
} as Model;
const remoteRuntime = {
  snapshot: () => ({
    pluginHarnessOwnsTransport: false,
    agentHarness: { id: "embedded" },
    effectiveModel,
  }),
};

it("waits out an outage longer than the retry window without a retry or its capacity", async () => {
  const advance = clock();
  sleep.mockImplementation(async (ms) => advance(ms));
  const close = vi.fn();
  const beginWait = vi.fn(() => ({ close, updateDeadline: () => {} }));
  const replyOperation = { watchdog: { beginWait } } as unknown as RetryRunParams["replyOperation"];
  controller = createRetryController({ runtime: remoteRuntime, runParams: { replyOperation } });
  for (let check = 0; check < 200; check += 1) {
    mocks.isNetworkOffline.mockResolvedValueOnce(true);
  }
  const onWait = vi.fn();
  const enqueue = vi.fn((task: () => Promise<unknown>) => task());
  await withReleasableExecutionCapacity(enqueue as CommandQueueEnqueueFn, () =>
    checkRetry({ reason: "timeout", code: "ENOTFOUND", onRetry, onWait }),
  );
  expect(performance.now()).toBeGreaterThan(90_000);
  expect(enqueue).toHaveBeenCalledTimes(2);
  expect(onWait).toHaveBeenCalledOnce();
  expect(beginWait).toHaveBeenCalledOnce();
  expect(close).toHaveBeenCalledOnce();
  expect(onRetry).not.toHaveBeenCalled();
  expect(controller.transientRetryCount).toBe(0);
});

it("waits for the network in a closing request although a backup is configured", async () => {
  mocks.isNetworkOffline.mockReset().mockResolvedValueOnce(true).mockResolvedValue(false);
  const onWait = vi.fn();
  controller = createRetryController({
    fallbackConfigured: true,
    runtime: remoteRuntime,
    runParams: { isFinalFallbackAttempt: false },
  });
  await checkRetry({ ...idleRetry, closingRequest: true, onWait });
  expect(onWait).toHaveBeenCalledExactlyOnceWith("offline");
});

it("stops waiting for the network when the run is stopped", async () => {
  const stop = new AbortController();
  mocks.isNetworkOffline.mockResolvedValue(true);
  sleep.mockImplementation(async () => {
    stop.abort(new Error("stopped"));
    throw new Error("aborted");
  });
  controller = createRetryController({
    runtime: remoteRuntime,
    runParams: { abortSignal: stop.signal },
  });
  await expect(controller.maybeRetryTransient({ reason: "timeout" })).rejects.toThrow("stopped");
  expect(mocks.isNetworkOffline).toHaveBeenCalledOnce();
});

it("does not wait for a running network check when the run is stopped", async () => {
  const stop = new AbortController();
  mocks.isNetworkOffline.mockResolvedValueOnce(true).mockImplementationOnce(() => {
    stop.abort(new Error("stopped"));
    return new Promise(() => {});
  });
  controller = createRetryController({
    runtime: remoteRuntime,
    runParams: { abortSignal: stop.signal },
  });
  await expect(controller.maybeRetryTransient({ reason: "timeout" })).rejects.toThrow("stopped");
});

it("tries the fallback before waiting, and waits once the fallback has failed", async () => {
  const check = Promise.withResolvers<boolean>();
  mocks.isNetworkOffline.mockReturnValue(check.promise);
  const modelWorkState: RunModelWorkState = { hasModelWork: false };
  const run = { runtime: remoteRuntime, fallbackConfigured: true, runParams: { modelWorkState } };
  const failure = { reason: "timeout", code: "ENOTFOUND", failoverEligible: true } as const;
  controller = createRetryController(run);
  while (await controller.maybeRetryTransient({ ...failure, onRetry })) {
    expect(modelWorkState.offline).toBeUndefined();
  }
  check.resolve(true);
  await expect(modelWorkState.offline).resolves.toBe(true);

  modelWorkState.waitsForNetwork = true;
  mocks.isNetworkOffline.mockReset().mockResolvedValueOnce(true).mockResolvedValue(false);
  controller = createRetryController(run);
  const onWait = vi.fn();
  await checkRetry({ ...failure, onWait });
  expect(onWait).toHaveBeenCalledOnce();

  controller = createRetryController({ ...run, runParams: { modelWorkState, timeoutMs: 2 } });
  await checkRetry({ reason: "overloaded", failoverEligible: true }, false);
});

it.each(["offline", "online", "stopped"])(
  "puts the account on cooldown only once the network is known to work: %s",
  async (outcome) => {
    const advance = clock();
    const observedAt = Date.now();
    const stop = new AbortController();
    const check = Promise.withResolvers<boolean>();
    mocks.isNetworkOffline.mockReturnValue(check.promise);
    controller = createRetryController({
      runtime: remoteRuntime,
      fallbackConfigured: true,
      runParams: { timeoutMs: 2, abortSignal: stop.signal },
    });
    controller.observeAttempt({});
    await checkRetry({ reason: "timeout", failoverEligible: true }, false);
    await controller.maybeMarkAuthProfileFailure({ profileId: "demo:p1", reason: "timeout" });
    advance(3_000);
    expect(mocks.markAuthProfileFailure).not.toHaveBeenCalled();
    if (outcome === "stopped") {
      stop.abort();
      check.reject(new Error("aborted"));
    } else {
      check.resolve(outcome === "offline");
    }
    await new Promise((resolve) => {
      setImmediate(resolve);
    });
    expect(mocks.markAuthProfileFailure.mock.calls).toEqual(
      outcome === "online" ? [[expect.objectContaining({ observedAt })]] : [],
    );
  },
);

it("keeps the time of a failure when the last model's network check takes long", async () => {
  const advance = clock();
  const observedAt = Date.now();
  mocks.isNetworkOffline.mockImplementation(async () => {
    advance(3_000);
    return false;
  });
  controller = createRetryController({ runtime: remoteRuntime });
  controller.observeAttempt({});
  await checkRetry({ reason: "timeout" });
  await controller.maybeMarkAuthProfileFailure({ profileId: "demo:p1", reason: "timeout" });
  expect(mocks.markAuthProfileFailure).toHaveBeenCalledWith(
    expect.objectContaining({ observedAt }),
  );
});

it.each(["its own", "a diagnostic"])(
  "leaves a provider behind %s proxy on the usual retries",
  async (proxy) => {
    const url = "http://proxy.example.test:3128";
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_ENABLED", proxy === "a diagnostic" ? "1" : "");
    vi.stubEnv("OPENCLAW_DEBUG_PROXY_URL", url);
    const model =
      proxy === "its own"
        ? attachModelProviderRequestTransport(effectiveModel, {
            proxy: { mode: "explicit-proxy", url },
          })
        : effectiveModel;
    const snapshot = () => ({ ...remoteRuntime.snapshot(), effectiveModel: model });
    controller = createRetryController({ runtime: { snapshot } });
    await checkRetry({ reason: "timeout", onRetry });
    expect(onRetry).toHaveBeenCalledOnce();
    expect(mocks.isNetworkOffline).not.toHaveBeenCalled();
  },
);
