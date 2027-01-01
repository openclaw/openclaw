import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Worker } from "node:worker_threads";
import { configureAiTransportHost, getAiTransportHost } from "@openclaw/ai";
import { createAssistantMessageEventStream, type Model } from "openclaw/plugin-sdk/llm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { messageFingerprints } from "../agents/embedded-agent-runner/prompt-cache-history.js";
import { createPromptCacheRequestObserver } from "../agents/embedded-agent-runner/prompt-cache-request-observer.js";
import {
  checkpointSummaryRequest,
  getProviderPromptState,
  wrapStreamFnWithProviderPromptState,
  type PromptPreparationResult,
  type PromptPreparationTask,
} from "../agents/embedded-agent-runner/provider-prompt-state.js";
import {
  resolveLlmFirstEventTimeoutMs,
  resolveLlmIdleTimeoutMs,
  streamWithIdleTimeout,
} from "../agents/embedded-agent-runner/run/llm-idle-timeout.js";
import { promptCacheKeepWarmState } from "../agents/prompt-cache-keep-warm-candidates.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../agents/sessions/compaction/checkpoint.js";
import { checkpointText } from "../agents/sessions/compaction/checkpoint.test-support.js";
import { createZeroUsageFixture } from "../agents/test-helpers/usage-fixtures.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import { resolveRuntimeProcessEntrypointUrl } from "../infra/runtime-process-url.js";
import { findTrackedWorker } from "../infra/worker-cpu.js";
import { workerScriptName } from "../infra/worker-diagnostic-script.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  getWorkerComputeCapacity,
} from "../infra/worker-task-capacity.js";
import { sampleWorkerPoolAdmission } from "../infra/worker-task-pool-registry.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";
import { connectGatewayClient, disconnectGatewayClient } from "./test-helpers.e2e.js";
import { buildOpenAiResponsesTestModel } from "./test-openai-responses-model.js";

type WorkerComputePermit = NonNullable<
  ReturnType<ReturnType<typeof getWorkerComputeCapacity>["acquire"]>
>;

// Pass-through instrumentation only: every preparation executes its real
// implementation on either a worker thread or the Gateway main thread.
vi.mock(
  "../agents/embedded-agent-runner/provider-prompt-serialization.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../agents/embedded-agent-runner/provider-prompt-serialization.js")
      >();
    return { ...actual, prepareProviderPrompt: vi.fn(actual.prepareProviderPrompt) };
  },
);

vi.mock("../agents/embedded-agent-runner/prompt-cache-history.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../agents/embedded-agent-runner/prompt-cache-history.js")
    >();
  return { ...actual, fingerprintMessage: vi.fn(actual.fingerprintMessage) };
});

// Pass-through instrumentation for summary-scoped history preparation calls.
vi.mock(
  "../agents/embedded-agent-runner/prompt-cache-request-observer.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../agents/embedded-agent-runner/prompt-cache-request-observer.js")
      >();
    return {
      ...actual,
      createPromptCacheRequestObserver: vi.fn(actual.createPromptCacheRequestObserver),
    };
  },
);

vi.mock("../agents/embedded-agent-runner/provider-prompt-state.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../agents/embedded-agent-runner/provider-prompt-state.js")
    >();
  return { ...actual, preparePromptCacheHistory: vi.fn(actual.preparePromptCacheHistory) };
});

// Pass-through instrumentation for capacity-wait budgets derived by the
// provider preparation owner and history preparation callers.
const capacityWaitProbes = vi.hoisted(() => ({
  calls: [] as Array<{
    atMs: number;
    waitMs: number;
    kind: "provider" | "history" | "other";
    jobRemainingMs?: number;
  }>,
}));

vi.mock("../infra/worker-task-capacity-wait.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../infra/worker-task-capacity-wait.js")>();
  const { readJobRemainingBudgetMs: readBudgetMs } =
    await import("../shared/abort-deadline-budget.js");
  return {
    ...actual,
    runSessionReadWithCapacityWait: ((
      run: Parameters<typeof actual.runSessionReadWithCapacityWait>[0],
      waitMs?: number,
      signal?: AbortSignal,
      onRecoveryStart?: () => void,
    ) => {
      const previousLimit = Error.stackTraceLimit;
      Error.stackTraceLimit = 50;
      const stack = new Error().stack ?? "";
      Error.stackTraceLimit = previousLimit;
      const kind: "provider" | "history" | "other" = stack.includes("recordProviderPrompt")
        ? "provider"
        : stack.includes("preparePromptCacheHistory")
          ? "history"
          : "other";
      if (kind !== "other") {
        const call = {
          atMs: performance.now(),
          waitMs: waitMs ?? actual.SESSION_READ_CAPACITY_WAIT_MS,
          kind,
          jobRemainingMs: readBudgetMs(),
        };
        capacityWaitProbes.calls.push(call);
        traceEvent("capacity_wait_call", {
          kind,
          waitMs: call.waitMs,
          jobRemainingMs: call.jobRemainingMs,
        });
      }
      return actual.runSessionReadWithCapacityWait(run, waitMs, signal, onRecoveryStart);
    }) as typeof actual.runSessionReadWithCapacityWait,
  };
});

// Pass-through instrumentation for the actual compaction watchdog and attempt
// deadline owners, so traces report observed deadlines instead of constants.
const ownerProbes = vi.hoisted(() => ({
  activeCompactionWatchdogs: 0,
  summaryWatchdogStarts: [] as Array<{
    timeoutMs?: number;
    maxTotalMs?: number;
    atMs: number;
    summaryRequest: boolean;
    nested: boolean;
    source: "session-execution" | "session-compaction" | "keep-warm" | "other";
  }>,
  watchdogStreams: [] as Array<{
    firstEventTimeoutMs?: number;
    timeoutMs?: number;
    atMs: number;
  }>,
  firstIteratorReads: [] as Array<{
    atMs: number;
    settledAtMs?: number;
    firstEventTimeoutMs?: number;
    timeoutMs?: number;
    streamFnAtMs: number;
  }>,
  attemptDeadlines: new Map<
    string,
    { timeoutMs?: number; deadlineAtMs: number; observedAtMs: number }
  >(),
}));

vi.mock("../node-host/with-timeout.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../node-host/with-timeout.js")>();
  const { checkpointSummaryRequest: summaryRequestStore } =
    await import("../agents/embedded-agent-runner/provider-prompt-state.js");
  return {
    ...actual,
    runAbortableTimeout: ((work, timeoutMs, label, maxTotalMs) => {
      if (label !== "Compaction") {
        return actual.runAbortableTimeout(work, timeoutMs, label, maxTotalMs);
      }
      const nested = ownerProbes.activeCompactionWatchdogs > 0;
      ownerProbes.activeCompactionWatchdogs += 1;
      const stack = new Error().stack ?? "";
      const source = stack.includes("compaction-session-execution.ts")
        ? "session-execution"
        : stack.includes("agent-session-compaction.ts")
          ? "session-compaction"
          : stack.includes("prompt-cache-keep-warm.ts")
            ? "keep-warm"
            : "other";
      ownerProbes.summaryWatchdogStarts.push({
        timeoutMs,
        maxTotalMs,
        atMs: performance.now(),
        summaryRequest: summaryRequestStore.getStore() === true,
        nested,
        source,
      });
      return actual.runAbortableTimeout(work, timeoutMs, label, maxTotalMs).finally(() => {
        ownerProbes.activeCompactionWatchdogs -= 1;
      });
    }) as typeof actual.runAbortableTimeout,
  };
});

vi.mock(
  "../agents/embedded-agent-runner/run/attempt-timeout-prepare.js",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../agents/embedded-agent-runner/run/attempt-timeout-prepare.js")
      >();
    return {
      ...actual,
      prepareEmbeddedAttemptTimeout: (
        input: Parameters<typeof actual.prepareEmbeddedAttemptTimeout>[0],
      ) => {
        const timeout = actual.prepareEmbeddedAttemptTimeout(input);
        const remember = () => {
          const deadlineAtMs = timeout.getRunAbortDeadlineAtMs();
          if (deadlineAtMs !== undefined) {
            ownerProbes.attemptDeadlines.set(input.attempt.runId, {
              timeoutMs: input.attempt.timeoutMs,
              deadlineAtMs,
              observedAtMs: Date.now(),
            });
          }
        };
        remember();
        timeout.onRunAbortDeadlineChanged?.(remember);
        return timeout;
      },
    };
  },
);

vi.mock("../agents/embedded-agent-runner/run/llm-idle-timeout.js", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("../agents/embedded-agent-runner/run/llm-idle-timeout.js")
    >();
  return {
    ...actual,
    streamWithIdleTimeout: (...args: Parameters<typeof actual.streamWithIdleTimeout>) => {
      const streamFn = actual.streamWithIdleTimeout(...args);
      const observed: typeof streamFn = (model, context, options) => {
        const firstEventTimeoutMs = (options as { firstEventTimeoutMs?: number } | undefined)
          ?.firstEventTimeoutMs;
        const streamFnAtMs = performance.now();
        ownerProbes.watchdogStreams.push({
          firstEventTimeoutMs,
          timeoutMs: args[1],
          atMs: streamFnAtMs,
        });
        const instrument = (
          stream: Awaited<ReturnType<typeof streamFn>>,
        ): Awaited<ReturnType<typeof streamFn>> => {
          const candidate = stream as unknown as {
            [Symbol.asyncIterator]?: () => {
              next: (...args: unknown[]) => Promise<IteratorResult<unknown>>;
            };
          } | null;
          const iteratorFactory = candidate?.[Symbol.asyncIterator];
          if (!candidate || typeof iteratorFactory !== "function") {
            return stream;
          }
          const originalIteratorFactory = iteratorFactory.bind(candidate);
          let patched = false;
          candidate[Symbol.asyncIterator] = () => {
            const iterator = originalIteratorFactory();
            if (patched) {
              return iterator;
            }
            patched = true;
            const originalNext = iterator.next.bind(iterator);
            let first = true;
            iterator.next = (...iteratorArgs: unknown[]) => {
              const atMs = performance.now();
              const promise = originalNext(...iteratorArgs);
              if (first) {
                first = false;
                const record = {
                  atMs,
                  settledAtMs: undefined as number | undefined,
                  firstEventTimeoutMs,
                  timeoutMs: args[1],
                  streamFnAtMs,
                };
                ownerProbes.firstIteratorReads.push(record);
                void promise.then(
                  () => {
                    record.settledAtMs = performance.now();
                  },
                  () => {
                    record.settledAtMs = performance.now();
                  },
                );
              }
              return promise;
            };
            return iterator;
          };
          return stream;
        };
        const result = streamFn(model, context, options);
        if (result && typeof result === "object" && "then" in result) {
          return Promise.resolve(result).then(instrument) as ReturnType<typeof streamFn>;
        }
        return instrument(result as Awaited<ReturnType<typeof streamFn>>) as ReturnType<
          typeof streamFn
        >;
      };
      return observed;
    },
  };
});

type WorkerTaskDiagnostic = {
  worker?: string;
  outcome?: "ok" | "failed";
  maxWorkers?: number;
  workers?: number;
  workersCreated?: number;
  activeTasks?: number;
  pendingTasks?: number;
  pendingBytes?: number;
  queueMs?: number;
  preparationMs?: number;
  runMs?: number;
};

const serviceTierRequests: Array<{
  requestIndex?: number;
  tier?: string;
  stream?: boolean;
  model?: string;
}> = [];

const counters = {
  workerSuccess: 0,
  workerFailed: 0,
  inlineProvider: 0,
  inlineHistory: 0,
  summaryInlineProvider: 0,
  summaryInlineHistory: 0,
  providerRequests: 0,
  summaryRequests: 0,
  warmSummaryRequests: 0,
  coldSummaryRequests: 0,
};

type PromptSubmission = {
  id: number;
  kind: "history" | "provider";
  summary: boolean;
  inputBytes?: number;
  timeoutMs?: number;
  tMs: number;
  startedAt: number;
  outcome: "pending" | "ok" | "failed";
  errorCode?: string;
};

const CHECKPOINT_WARM_MARKER = "WARM-COMMIT-4f1c";
const CHECKPOINT_COLD_MARKER = "COLD-COMMIT-4f1c";
// Cold checkpoint history shortens long replies, so the unshortened seeded
// answer prefix identifies the warm request regardless of arrival order.
const WARM_PRESERVED_HISTORY = "x".repeat(1_500);
const K_PROVIDER_ID = "mock-openai-k";
const K_MODEL_ID = "prompt-worker-capacity-k";
const K_AGENT_ID = "kprobe";
const K_MODEL_REF = `${K_PROVIDER_ID}/${K_MODEL_ID}`;
const ELIGIBLE_PROVIDER_ID = "mock-openai-eligible";
const ELIGIBLE_MODEL_ID = "prompt-worker-capacity-eligible";
const ELIGIBLE_AGENT_ID = "eligible";
const ELIGIBLE_MODEL_REF = `${ELIGIBLE_PROVIDER_ID}/${ELIGIBLE_MODEL_ID}`;
const ELIGIBLE_REPLY_DELAY_MS = 19_000;
const ELIGIBLE_RECOVERY_RELEASE_MS = 1_300;
const NEAR_PROVIDER_ID = "mock-openai-near";
const NEAR_MODEL_ID = "prompt-worker-capacity-near";
const NEAR_AGENT_ID = "near";
const NEAR_MODEL_REF = `${NEAR_PROVIDER_ID}/${NEAR_MODEL_ID}`;
const NEAR_REPLY_DELAY_MS = 26_500;
const CRON_REPLY_DELAY_MS = 59_000;
const CRON_RECOVERY_RELEASE_MS = 1_300;
const S_AGENT_ID = "eligible-schedule";
const T_AGENT_ID = "eligible-disabled";
const TIER_PROVIDER_ID = "openai";
const TIER_MODEL_ID = "gpt-5.4";
const TIER_AGENT_ID = "responsetier";
const TIER_MODEL_REF = `${TIER_PROVIDER_ID}/${TIER_MODEL_ID}`;
const SCHEDULER_CAP_JOB_TIMEOUT_SECONDS = 24;
const SERVICE_TIER_RECOVERY_WAIT_MS = 1_000;
const TIER_PLUGIN_ID = "openai-tier-proof";

function selectOuterSummaryWatchdog() {
  const matching = ownerProbes.summaryWatchdogStarts.filter((start) => start.summaryRequest);
  return matching.find((start) => !start.nested) ?? matching[0];
}

const traceFile = process.env.OPENCLAW_E2E_TRACE_FILE;
let fixture: ReturnType<typeof createChatFixture>;
let tierPluginDir = "";
let healthClient: Awaited<ReturnType<typeof connectGatewayClient>> | undefined;
let workerTaskEvents: WorkerTaskDiagnostic[] = [];
const recentTaskEvents: WorkerTaskDiagnostic[] = [];
const promptSubmissions: PromptSubmission[] = [];
const taskEventWaiters = new Set<() => void>();
const workerHandles = new Map<number, Worker>();
const cleanupCallbacks = new Set<() => void>();
let activeScenario: string | undefined;
let scenarioStartedAt = 0;
let scenarioStartedWallMs = 0;
let providerResponseDelayMs = 0;
let summaryStartedAt = 0;
let activeSummaryRunId: string | undefined;
let compactionEventStartedAt = 0;
let lastProviderRefusalAt = 0;
let lastSlowProviderRequestAt = 0;
let warmSummaryWatchdogAt = 0;
let warmSummaryRequestAt = 0;
let warmSummaryReplyAt = 0;
let warmSummaryPreparationRefusalsAtDispatch = 0;
let warmSummaryInlineFallbacksAtDispatch = 0;
let warmSummaryCommitAt = 0;
let lastEligibleProviderRequestAt = 0;
let lastEligibleProviderReplyAt = 0;
let cronSilenceReplyCount = 0;
let cronSilenceRequestAt = 0;
let cronSilenceReplyAt = 0;
const summaryPreparationRefusals: Array<{
  atMs: number;
  kind: "history" | "provider";
  errorCode: string;
}> = [];
const summaryInlineFallbacks: Array<{
  atMs: number;
  kind: "history" | "provider";
}> = [];
const inlineHistoryEvents: number[] = [];
const historyPreparationCalls: Array<{
  summary: boolean;
  capacityWaitBudgetMs: number | undefined;
  workerSubmissions: number;
  unfingerprintedMessages: number;
}> = [];
type SummaryHistoryPreparation = {
  atMs: number;
  unfingerprintedMessages: number;
  workerSubmissions: number;
  refusals: number;
  inlineFallbacks: number;
};
const summaryHistoryPreparations: SummaryHistoryPreparation[] = [];
const summaryDispatchGapsMs: number[] = [];
const summaryReplyDurationsMs: number[] = [];
const checkpointCompletionDurationsMs: number[] = [];

function roundedMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function readResponsesHttpSse(raw: string) {
  let outputText = "";
  let completed = false;
  for (const line of raw.split(/\r?\n/)) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") {
      continue;
    }
    const event = JSON.parse(payload) as {
      type?: unknown;
      text?: unknown;
      response?: {
        output?: Array<{ content?: Array<{ text?: unknown }> }>;
      };
    };
    if (event.type === "response.output_text.done" && typeof event.text === "string") {
      outputText = event.text;
    }
    if (event.type === "response.completed") {
      completed = true;
      if (!outputText) {
        outputText = (event.response?.output ?? [])
          .flatMap((item) => item.content ?? [])
          .map((block) => (typeof block.text === "string" ? block.text : ""))
          .join("");
      }
    }
  }
  return { outputText, completed };
}

function traceSubmissions() {
  return promptSubmissions.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    summary: entry.summary,
    timeoutMs: entry.timeoutMs,
    tMs: entry.tMs,
    outcome: entry.outcome,
    ...(entry.errorCode ? { errorCode: entry.errorCode } : {}),
  }));
}

function traceEvent(event: string, data: Record<string, unknown> = {}) {
  if (!activeScenario) {
    return;
  }
  const entry = {
    scenario: activeScenario,
    event,
    tMs: roundedMs(performance.now() - scenarioStartedAt),
    ...data,
  };
  if (traceFile) {
    appendFileSync(traceFile, `${JSON.stringify(entry)}\n`);
  }
}

function beginScenario(name: string, data: Record<string, unknown> = {}) {
  activeScenario = name;
  scenarioStartedAt = performance.now();
  scenarioStartedWallMs = Date.now();
  traceEvent("scenario_start", data);
}

function resetCounters() {
  counters.workerSuccess = 0;
  counters.workerFailed = 0;
  counters.inlineProvider = 0;
  counters.inlineHistory = 0;
  counters.summaryInlineProvider = 0;
  counters.summaryInlineHistory = 0;
  counters.providerRequests = 0;
  counters.summaryRequests = 0;
  counters.warmSummaryRequests = 0;
  counters.coldSummaryRequests = 0;
  providerResponseDelayMs = 0;
  lastSlowProviderRequestAt = 0;
  warmSummaryWatchdogAt = 0;
  warmSummaryRequestAt = 0;
  warmSummaryReplyAt = 0;
  warmSummaryPreparationRefusalsAtDispatch = 0;
  warmSummaryInlineFallbacksAtDispatch = 0;
  warmSummaryCommitAt = 0;
  lastEligibleProviderRequestAt = 0;
  lastEligibleProviderReplyAt = 0;
  cronSilenceReplyCount = 0;
  cronSilenceRequestAt = 0;
  cronSilenceReplyAt = 0;
  summaryPreparationRefusals.length = 0;
  summaryInlineFallbacks.length = 0;
  inlineHistoryEvents.length = 0;
  historyPreparationCalls.length = 0;
  summaryHistoryPreparations.length = 0;
  ownerProbes.firstIteratorReads.length = 0;
  summaryDispatchGapsMs.length = 0;
  summaryReplyDurationsMs.length = 0;
  checkpointCompletionDurationsMs.length = 0;
  ownerProbes.summaryWatchdogStarts.length = 0;
  ownerProbes.watchdogStreams.length = 0;
  workerTaskEvents = [];
  promptSubmissions.length = 0;
  capacityWaitProbes.calls.length = 0;
  serviceTierRequests.length = 0;
}

function waitForWorkerTask(
  predicate: (event: WorkerTaskDiagnostic) => boolean,
  fromIndex = 0,
): Promise<WorkerTaskDiagnostic> {
  const existing = workerTaskEvents.slice(fromIndex).find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve) => {
    const check = () => {
      const match = workerTaskEvents.slice(fromIndex).find(predicate);
      if (match) {
        taskEventWaiters.delete(check);
        resolve(match);
      }
    };
    taskEventWaiters.add(check);
  });
}

function promptHashPool() {
  return resolveGlobalSingleton<WorkerTaskPool<PromptPreparationTask, PromptPreparationResult>>(
    Symbol.for("openclaw.providerPromptHashPool"),
    () => {
      throw new Error("Expected provider prompt hash pool");
    },
  );
}

function promptPoolAdmission() {
  const entry = sampleWorkerPoolAdmission().find((item) => item.kind === "providerPromptState");
  return entry ? { tasks: entry.tasks, inputBytes: entry.inputBytes } : { tasks: 0, inputBytes: 0 };
}

async function startBudgetBlocker() {
  const capacity = getWorkerComputeCapacity();
  // A config reload or other background work can briefly occupy the shared
  // budget with another pool's admitted task; wait for it to drain before
  // claiming the whole budget for this scenario.
  await vi.waitFor(
    () => {
      expect(capacity.getSnapshot().pendingBytes).toBe(0);
    },
    { timeout: 10_000 },
  );
  if (!capacity.admit(DEFAULT_WORKER_PENDING_BYTES)) {
    throw new Error(
      `Unable to claim the shared budget: ${JSON.stringify({
        capacity: capacity.getSnapshot(),
        admissionByKind: sampleWorkerPoolAdmission(),
      })}`,
    );
  }
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      capacity.finish(DEFAULT_WORKER_PENDING_BYTES);
    }
  };
  cleanupCallbacks.add(release);
  return { release };
}

async function startComputePermitHolders() {
  const capacity = getWorkerComputeCapacity();
  const limit = capacity.getSnapshot().limit;
  await vi.waitFor(
    () => {
      expect(capacity.getSnapshot().active).toBe(0);
    },
    { timeout: 10_000 },
  );
  const permits: WorkerComputePermit[] = [];
  for (let index = 0; index < limit; index += 1) {
    const permit = capacity.acquire(
      () => {},
      () => false,
    );
    expect(permit).toBeDefined();
    if (permit) {
      permits.push(permit);
    }
  }
  expect(capacity.getSnapshot().active).toBe(limit);
  let released = false;
  const release = () => {
    if (!released) {
      released = true;
      for (const permit of permits) {
        capacity.release(permit);
      }
    }
  };
  cleanupCallbacks.add(release);
  return { limit, release };
}

async function expectIdleResources() {
  try {
    await vi.waitFor(
      () => {
        expect(getWorkerComputeCapacity().getSnapshot()).toMatchObject({
          active: 0,
          waitingPools: 0,
          pendingTasks: 0,
          pendingBytes: 0,
        });
        expect(promptHashPool().getSnapshot()).toMatchObject({
          activeTasks: 0,
          pendingTasks: 0,
        });
      },
      { timeout: 10_000 },
    );
  } catch (error) {
    throw new Error(
      `Idle resource diagnostics: ${JSON.stringify({
        capacity: getWorkerComputeCapacity().getSnapshot(),
        promptPool: promptHashPool().getSnapshot(),
        promptAdmission: promptPoolAdmission(),
        promptSubmissions,
        admissionByKind: sampleWorkerPoolAdmission(),
        recentTaskEvents,
      })}`,
      { cause: error },
    );
  }
}

function providerPromptWorkerScript() {
  return workerScriptName(resolveRuntimeProcessEntrypointUrl("providerPromptState"));
}

function findProviderPromptWorkers() {
  const script = providerPromptWorkerScript();
  const matched: Array<{ worker: Worker; threadId: number; script: string }> = [];
  for (const worker of workerHandles.values()) {
    const info = findTrackedWorker(worker.threadId);
    if (info && (info.script === script || info.script.includes("provider-prompt-state"))) {
      matched.push({ worker, threadId: worker.threadId, script: info.script });
    }
  }
  return matched;
}

async function patchAgentTimeoutSeconds(timeoutSeconds: number) {
  const before = await fixture.client.request<{ hash: string }>("config.get", {});
  await fixture.client.request("config.patch", {
    baseHash: before.hash,
    raw: JSON.stringify({ agents: { defaults: { timeoutSeconds } } }),
  });
}

async function patchCompactionConfig(timeoutSeconds: number | undefined) {
  const before = await fixture.client.request<{ hash: string }>("config.get", {});
  await fixture.client.request("config.patch", {
    baseHash: before.hash,
    raw: JSON.stringify({
      agents: {
        defaults: {
          timeoutSeconds: 60,
          compaction:
            timeoutSeconds === undefined
              ? { timeoutSeconds: 180, keepRecentTokens: null, memoryFlush: null }
              : {
                  timeoutSeconds,
                  keepRecentTokens: 1,
                  memoryFlush: { enabled: false },
                },
        },
      },
    }),
  });
}

async function seedLongSession(
  totalTokens: number,
  fixtureName: string,
  agentId = "main",
  sessionKey = "agent:main:main",
) {
  const now = Date.now();
  const scope = {
    agentId,
    sessionId: randomUUID(),
    sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId }),
  };
  await upsertSessionEntryCore(scope, {
    sessionId: scope.sessionId,
    updatedAt: now,
    totalTokens,
    totalTokensFresh: true,
    totalTokensVersion: SESSION_TOTAL_TOKENS_VERSION,
  });
  for (let turn = 0; turn < 4; turn += 1) {
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: `Historical request ${turn}`, timestamp: now },
    });
    await appendTranscriptMessage(scope, {
      message: {
        role: "assistant",
        content: [{ type: "text", text: `Historical answer ${turn} ${"x".repeat(totalTokens)}` }],
        api: "openai-responses",
        provider: "mock-openai",
        model: `${fixtureName}-fixture`,
        usage: {
          input: totalTokens,
          output: 10,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: totalTokens + 10,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now,
      },
    });
  }
}

const rounds = Math.max(1, Number.parseInt(process.env.OPENCLAW_E2E_ROUNDS ?? "1", 10));

describe("gateway prompt worker capacity behavior", () => {
  beforeAll(async () => {
    process.on("worker", (worker) => {
      workerHandles.set(worker.threadId, worker);
      worker.once("exit", () => workerHandles.delete(worker.threadId));
    });
    if (traceFile) {
      mkdirSync(dirname(traceFile), { recursive: true });
    }
    await import("../agents/embedded-agent-runner/provider-prompt-state.js");
    const pool = promptHashPool();
    const runPromptTask = pool.run.bind(pool);
    let submissionSeq = 0;
    pool.run = (input, options) => {
      const kind = typeof input === "function" ? "provider" : "history";
      const submission: PromptSubmission = {
        id: (submissionSeq += 1),
        kind,
        summary: checkpointSummaryRequest.getStore() === true,
        inputBytes: options.inputBytes,
        timeoutMs: options.timeoutMs,
        tMs: roundedMs(performance.now() - scenarioStartedAt),
        startedAt: performance.now(),
        outcome: "pending",
      };
      promptSubmissions.push(submission);
      traceEvent("worker_submission", {
        id: submission.id,
        kind: submission.kind,
        summary: submission.summary,
        inputBytes: submission.inputBytes,
        timeoutMs: submission.timeoutMs,
      });
      const pending = runPromptTask(input, options);
      void pending.then(
        () => {
          submission.outcome = "ok";
          traceEvent("worker_submission_settled", {
            id: submission.id,
            kind: submission.kind,
            summary: submission.summary,
            outcome: "ok",
            elapsedMs: roundedMs(performance.now() - submission.startedAt),
          });
        },
        (error: unknown) => {
          submission.outcome = "failed";
          submission.errorCode =
            typeof (error as { code?: unknown })?.code === "string"
              ? (error as { code: string }).code
              : "unknown";
          if (submission.summary) {
            summaryPreparationRefusals.push({
              atMs: performance.now(),
              kind: submission.kind,
              errorCode: submission.errorCode,
            });
          }
          traceEvent("worker_submission_settled", {
            id: submission.id,
            kind: submission.kind,
            summary: submission.summary,
            outcome: "failed",
            errorCode: submission.errorCode,
            elapsedMs: roundedMs(performance.now() - submission.startedAt),
          });
        },
      );
      return pending;
    };
    const observerSpy = vi.mocked(createPromptCacheRequestObserver);
    const realCreateObserver =
      observerSpy.getMockImplementation() ?? createPromptCacheRequestObserver;
    observerSpy.mockImplementation((params, onObservation, onRequest) => {
      const observer = realCreateObserver(params, onObservation, onRequest);
      const originalOnModelRequest = observer.onModelRequest;
      return {
        ...observer,
        onModelRequest: async (model, context, signal, capacityWaitBudgetMs) => {
          const summary = checkpointSummaryRequest.getStore() === true;
          const unfingerprintedMessages = context.messages.filter(
            (message) => !messageFingerprints.has(message),
          ).length;
          const atMs = performance.now();
          const submissionsBefore = promptSubmissions.length;
          const refusalsBefore = summaryPreparationRefusals.length;
          const inlineFallbacksBefore = summaryInlineFallbacks.length;
          const record: SummaryHistoryPreparation | undefined = summary
            ? {
                atMs,
                unfingerprintedMessages,
                workerSubmissions: 0,
                refusals: 0,
                inlineFallbacks: 0,
              }
            : undefined;
          if (record) {
            summaryHistoryPreparations.push(record);
          }
          try {
            return await originalOnModelRequest(model, context, signal, capacityWaitBudgetMs);
          } finally {
            const entry = {
              summary,
              contextMessages: context.messages.length,
              unfingerprintedMessages,
              workerSubmissions: promptSubmissions.length - submissionsBefore,
              refusals: summaryPreparationRefusals.length - refusalsBefore,
              inlineFallbacks: summaryInlineFallbacks.length - inlineFallbacksBefore,
              capacityWaitBudgetMs,
              offsetMs: roundedMs(atMs - scenarioStartedAt),
              elapsedMs: roundedMs(performance.now() - atMs),
              source: "observer.onModelRequest",
            };
            if (record) {
              record.workerSubmissions = entry.workerSubmissions;
              record.refusals = entry.refusals;
              record.inlineFallbacks = entry.inlineFallbacks;
            }
            if (summary) {
              traceEvent("summary_history_preparation", entry);
              if (summary) {
                expect(capacityWaitBudgetMs).toBe(0);
              }
            }
          }
        },
      };
    });
    const { preparePromptCacheHistory } =
      await import("../agents/embedded-agent-runner/provider-prompt-state.js");
    const historyPreparationSpy = vi.mocked(preparePromptCacheHistory);
    const realPreparePromptCacheHistory =
      historyPreparationSpy.getMockImplementation() ?? preparePromptCacheHistory;
    historyPreparationSpy.mockImplementation(
      async (messages, signal, preparePressure, capacityWaitBudgetMs) => {
        const summary = checkpointSummaryRequest.getStore() === true;
        const unfingerprintedMessages = messages.filter(
          (message) => !messageFingerprints.has(message),
        ).length;
        const atMs = performance.now();
        const submissionsBefore = promptSubmissions.length;
        const refusalsBefore = summaryPreparationRefusals.length;
        const inlineFallbacksBefore = summaryInlineFallbacks.length;
        const record: SummaryHistoryPreparation | undefined = summary
          ? {
              atMs,
              unfingerprintedMessages,
              workerSubmissions: 0,
              refusals: 0,
              inlineFallbacks: 0,
            }
          : undefined;
        if (record) {
          summaryHistoryPreparations.push(record);
        }
        try {
          return await realPreparePromptCacheHistory(
            messages,
            signal,
            preparePressure,
            capacityWaitBudgetMs,
          );
        } finally {
          const entry = {
            summary,
            unfingerprintedMessages,
            workerSubmissions: promptSubmissions.length - submissionsBefore,
            refusals: summaryPreparationRefusals.length - refusalsBefore,
            inlineFallbacks: summaryInlineFallbacks.length - inlineFallbacksBefore,
            capacityWaitBudgetMs,
            offsetMs: roundedMs(atMs - scenarioStartedAt),
            elapsedMs: roundedMs(performance.now() - atMs),
          };
          if (record) {
            record.workerSubmissions = entry.workerSubmissions;
            record.refusals = entry.refusals;
            record.inlineFallbacks = entry.inlineFallbacks;
          }
          traceEvent("history_preparation_call", entry);
          historyPreparationCalls.push({
            summary,
            capacityWaitBudgetMs,
            workerSubmissions: entry.workerSubmissions,
            unfingerprintedMessages,
          });
        }
      },
    );
    const { prepareProviderPrompt } =
      await import("../agents/embedded-agent-runner/provider-prompt-serialization.js");
    const { fingerprintMessage } =
      await import("../agents/embedded-agent-runner/prompt-cache-history.js");
    const providerSpy = vi.mocked(prepareProviderPrompt);
    const historySpy = vi.mocked(fingerprintMessage);
    const realProvider = providerSpy.getMockImplementation() ?? prepareProviderPrompt;
    const realHistory = historySpy.getMockImplementation() ?? fingerprintMessage;
    providerSpy.mockImplementation((...args) => {
      const summary = checkpointSummaryRequest.getStore() === true;
      counters.inlineProvider++;
      if (summary) {
        counters.summaryInlineProvider++;
        summaryInlineFallbacks.push({ atMs: performance.now(), kind: "provider" });
      }
      traceEvent("inline_provider_preparation", {
        count: counters.inlineProvider,
        summary,
      });
      return realProvider(...args);
    });
    historySpy.mockImplementation((...args) => {
      // Cache observation fingerprints messages on the request path even when
      // history preparation succeeded on the worker; only count inline
      // preparation fallbacks as inline history work.
      const stack = new Error().stack ?? "";
      if (stack.includes("preparePromptCacheHistory")) {
        const summary = checkpointSummaryRequest.getStore() === true;
        counters.inlineHistory++;
        inlineHistoryEvents.push(performance.now());
        if (summary) {
          counters.summaryInlineHistory++;
          summaryInlineFallbacks.push({ atMs: performance.now(), kind: "history" });
        }
        traceEvent("inline_history_preparation", {
          count: counters.inlineHistory,
          summary,
        });
      }
      return realHistory(...args);
    });

    const taskChannel = channel("openclaw.worker.task");
    const onTaskEvent = (message: unknown) => {
      const event = message as WorkerTaskDiagnostic;
      recentTaskEvents.push(event);
      if (recentTaskEvents.length > 20) {
        recentTaskEvents.shift();
      }
      if (!event.worker?.includes("provider-prompt-state")) {
        return;
      }
      workerTaskEvents.push(event);
      if (event.outcome === "ok") {
        counters.workerSuccess++;
      } else if (event.outcome === "failed") {
        counters.workerFailed++;
        lastProviderRefusalAt = performance.now();
      }
      traceEvent("worker_task", {
        outcome: event.outcome,
        maxWorkers: event.maxWorkers,
        workers: event.workers,
        activeTasks: event.activeTasks,
        pendingTasks: event.pendingTasks,
        pendingBytes: event.pendingBytes,
        queueMs: event.queueMs,
        preparationMs: event.preparationMs,
        runMs: event.runMs,
      });
      for (const check of taskEventWaiters) {
        check();
      }
    };
    taskChannel.subscribe(onTaskEvent);
    afterAll(() => {
      taskChannel.unsubscribe(onTaskEvent);
    });

    fixture = createChatFixture("prompt-worker-capacity", {
      onEvent: ({ payload }) => {
        if (
          !payload ||
          typeof payload !== "object" ||
          !("runId" in payload) ||
          payload.runId !== activeSummaryRunId ||
          !("stream" in payload) ||
          payload.stream !== "compaction" ||
          !("data" in payload) ||
          !payload.data ||
          typeof payload.data !== "object" ||
          !("phase" in payload.data)
        ) {
          return;
        }
        if (payload.data.phase === "start") {
          compactionEventStartedAt = performance.now();
          traceEvent("compaction_event_start");
        } else if (
          payload.data.phase === "end" &&
          "completed" in payload.data &&
          payload.data.completed === true
        ) {
          if (compactionEventStartedAt > 0) {
            const compactionEventDurationMs = roundedMs(
              performance.now() - compactionEventStartedAt,
            );
            const watchdogStart = selectOuterSummaryWatchdog();
            if (watchdogStart) {
              const committedAt = performance.now();
              const durationMs = roundedMs(committedAt - watchdogStart.atMs);
              checkpointCompletionDurationsMs.push(durationMs);
              if (warmSummaryReplyAt > 0) {
                warmSummaryCommitAt = committedAt;
              }
              traceEvent("checkpoint_committed", {
                durationMs,
                compactionEventDurationMs,
                watchdogMs: watchdogStart.timeoutMs ?? 1_000,
                watchdogNested: watchdogStart.nested,
                watchdogSource: watchdogStart.source,
                watchdogStartOffsetMs: roundedMs(watchdogStart.atMs - scenarioStartedAt),
                ...(warmSummaryReplyAt > 0
                  ? { warmReplyToCommitMs: roundedMs(committedAt - warmSummaryReplyAt) }
                  : {}),
              });
            } else {
              traceEvent("checkpoint_committed_without_watchdog_probe", {
                compactionEventDurationMs,
              });
            }
            compactionEventStartedAt = 0;
          }
        }
      },
      configure: (cfg, model) => ({
        ...cfg,
        gateway: {
          ...cfg.gateway,
          http: {
            ...cfg.gateway?.http,
            endpoints: {
              ...cfg.gateway?.http?.endpoints,
              responses: { enabled: true },
            },
          },
        },
        plugins: {
          ...cfg.plugins,
          allow: [...new Set([...(cfg.plugins?.allow ?? []), TIER_PLUGIN_ID])],
          load: {
            ...cfg.plugins?.load,
            paths: [...(cfg.plugins?.load?.paths ?? []), tierPluginDir],
          },
        },
        agents: {
          ...cfg.agents,
          ownership: "explicit" as const,
          defaults: {
            ...cfg.agents?.defaults,
            timeoutSeconds: 30,
            model: { primary: model.modelRef, fallbacks: [] },
            models: {
              ...cfg.agents?.defaults?.models,
              [TIER_MODEL_REF]: {
                params: { transport: "sse", openaiWsWarmup: false, serviceTier: "priority" },
              },
            },
            modelPolicy: {
              allow: [
                model.modelRef,
                K_MODEL_REF,
                ELIGIBLE_MODEL_REF,
                NEAR_MODEL_REF,
                TIER_MODEL_REF,
              ],
            },
          },
          entries: {
            ...cfg.agents?.entries,
            main: {},
            [K_AGENT_ID]: { model: { primary: K_MODEL_REF, fallbacks: [] } },
            [ELIGIBLE_AGENT_ID]: { model: { primary: ELIGIBLE_MODEL_REF, fallbacks: [] } },
            [S_AGENT_ID]: { model: { primary: ELIGIBLE_MODEL_REF, fallbacks: [] } },
            [T_AGENT_ID]: { model: { primary: ELIGIBLE_MODEL_REF, fallbacks: [] } },
            [TIER_AGENT_ID]: { model: { primary: TIER_MODEL_REF, fallbacks: [] } },
            [NEAR_AGENT_ID]: { model: { primary: NEAR_MODEL_REF, fallbacks: [] } },
          },
        },
        models: {
          ...cfg.models,
          providers: {
            ...cfg.models?.providers,
            [K_PROVIDER_ID]: {
              ...model.config,
              models: model.config.models.map((entry) => ({
                ...entry,
                id: K_MODEL_ID,
                name: K_MODEL_ID,
              })),
              timeoutSeconds: 8,
            },
            [ELIGIBLE_PROVIDER_ID]: {
              ...model.config,
              models: model.config.models.map((entry) => ({
                ...entry,
                id: ELIGIBLE_MODEL_ID,
                name: ELIGIBLE_MODEL_ID,
              })),
              timeoutSeconds: 20,
            },
            [NEAR_PROVIDER_ID]: {
              ...model.config,
              models: model.config.models.map((entry) => ({
                ...entry,
                id: NEAR_MODEL_ID,
                name: NEAR_MODEL_ID,
              })),
              timeoutSeconds: 30,
            },
            [TIER_PROVIDER_ID]: {
              baseUrl: "https://api.openai.com/v1",
              apiKey: "test-openai-key",
              api: "openai-responses",
              timeoutSeconds: 20,
              models: [buildOpenAiResponsesTestModel(TIER_MODEL_ID)],
            },
          },
        },
      }),
      respond: async (body, _sessionId, response) => {
        counters.providerRequests++;
        if (body.includes("service-tier-retry")) {
          const parsed = (() => {
            try {
              return JSON.parse(body) as {
                service_tier?: unknown;
                stream?: unknown;
                model?: unknown;
              };
            } catch {
              return {};
            }
          })();
          const requestedTier =
            typeof parsed.service_tier === "string" ? parsed.service_tier : undefined;
          serviceTierRequests.push({
            requestIndex: counters.providerRequests,
            tier: requestedTier,
            stream: parsed.stream === true,
            model: typeof parsed.model === "string" ? parsed.model : undefined,
          });
          traceEvent("service_tier_observed", {
            tier: requestedTier,
            stream: parsed.stream === true,
            model: typeof parsed.model === "string" ? parsed.model : undefined,
            requestIndex: counters.providerRequests,
          });
          if (counters.providerRequests === 1) {
            traceEvent("service_tier_rejected", {
              status: 400,
              code: "service_tier_not_allowed",
            });
            response.writeHead(400, { "content-type": "application/json" }).end(
              JSON.stringify({
                error: {
                  type: "invalid_request_error",
                  code: "service_tier_not_allowed",
                  param: "service_tier",
                  message: "Invalid service_tier argument",
                },
              }),
            );
            return undefined;
          }
          lastEligibleProviderRequestAt = performance.now();
          traceEvent("tier_retry_provider_request", { replyDelayMs: 19_000 });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 19_000);
          });
          traceEvent("tier_retry_provider_reply", {
            replyMs: roundedMs(performance.now() - lastEligibleProviderRequestAt),
          });
          return "Service-tier recovery loopback reply.";
        }
        if (body.includes("watchdog-budget-loopback")) {
          traceEvent("watchdog_loopback_request", { replyDelayMs: 400 });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 400);
          });
          return "Watchdog budget loopback reply.";
        }
        if (body.includes("seven-second-loopback")) {
          lastSlowProviderRequestAt = performance.now();
          traceEvent("slow_provider_request", { replyDelayMs: 7_000 });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 7_000);
          });
          traceEvent("slow_provider_reply", {
            replyDelayMs: 7_000,
            replyMs: roundedMs(performance.now() - lastSlowProviderRequestAt),
          });
          return "Seven second loopback reply.";
        }
        if (body.includes("near-deadline-eligible")) {
          lastEligibleProviderRequestAt = performance.now();
          traceEvent("near_deadline_provider_request", {
            replyDelayMs: ELIGIBLE_REPLY_DELAY_MS,
          });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, ELIGIBLE_REPLY_DELAY_MS);
          });
          lastEligibleProviderReplyAt = performance.now();
          traceEvent("near_deadline_provider_reply", {
            replyMs: roundedMs(lastEligibleProviderReplyAt - lastEligibleProviderRequestAt),
          });
          return "Near-deadline eligible loopback reply.";
        }
        if (body.includes("near-deadline-hard-attempt")) {
          lastSlowProviderRequestAt = performance.now();
          traceEvent("near_attempt_provider_request", { replyDelayMs: NEAR_REPLY_DELAY_MS });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, NEAR_REPLY_DELAY_MS);
          });
          traceEvent("near_attempt_provider_reply", {
            replyMs: roundedMs(performance.now() - lastSlowProviderRequestAt),
          });
          return "Near-deadline hard attempt loopback reply.";
        }
        if (body.includes("cron-silence-loopback")) {
          lastSlowProviderRequestAt = performance.now();
          cronSilenceRequestAt = lastSlowProviderRequestAt;
          traceEvent("cron_silence_provider_request", { replyDelayMs: CRON_REPLY_DELAY_MS });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, CRON_REPLY_DELAY_MS);
          });
          cronSilenceReplyCount += 1;
          cronSilenceReplyAt = performance.now();
          traceEvent("cron_silence_provider_reply", {
            replyMs: roundedMs(performance.now() - lastSlowProviderRequestAt),
          });
          return "Cron silence loopback reply.";
        }
        if (body.includes(CHECKPOINT_INSTRUCTION_MARKER)) {
          counters.summaryRequests++;
          const attemptIndex = counters.summaryRequests;
          const warmShaped = body.includes(WARM_PRESERVED_HISTORY);
          if (warmShaped) {
            counters.warmSummaryRequests++;
          } else {
            counters.coldSummaryRequests++;
          }
          const marker = warmShaped ? CHECKPOINT_WARM_MARKER : CHECKPOINT_COLD_MARKER;
          summaryStartedAt = performance.now();
          const dispatchGapMs = roundedMs(summaryStartedAt - lastProviderRefusalAt);
          summaryDispatchGapsMs.push(dispatchGapMs);
          const summaryWatchdogs = ownerProbes.summaryWatchdogStarts.filter(
            (start) => start.summaryRequest,
          );
          const outerWatchdog = selectOuterSummaryWatchdog();
          const sinceOuterWatchdogStartMs = outerWatchdog
            ? roundedMs(summaryStartedAt - outerWatchdog.atMs)
            : undefined;
          const preparationRefusals = promptSubmissions.filter(
            (entry) => entry.summary && entry.kind === "provider" && entry.outcome === "failed",
          ).length;
          const inlineFallbacks = counters.summaryInlineProvider;
          const sharedHistoryRefusal = promptSubmissions.find(
            (entry) => entry.kind === "history" && entry.outcome === "failed",
          );
          const sharedInlineHistoryAtDispatch = inlineHistoryEvents.filter(
            (atMs) => atMs <= summaryStartedAt,
          ).length;
          if (warmShaped) {
            warmSummaryWatchdogAt = outerWatchdog?.atMs ?? 0;
            warmSummaryRequestAt = summaryStartedAt;
            warmSummaryPreparationRefusalsAtDispatch = preparationRefusals;
            warmSummaryInlineFallbacksAtDispatch = inlineFallbacks;
          }
          traceEvent("summary_provider_request", {
            attemptIndex,
            marker,
            warmShaped,
            replyDelayMs: 400,
            dispatchGapMs,
            preparationRefusals,
            inlineFallbacks,
            sharedHistoryPreparation: sharedHistoryRefusal
              ? {
                  offsetMs: roundedMs(sharedHistoryRefusal.startedAt - scenarioStartedAt),
                  summary: sharedHistoryRefusal.summary,
                  errorCode: sharedHistoryRefusal.errorCode,
                  inlineHistoryAtDispatch: sharedInlineHistoryAtDispatch,
                }
              : undefined,
            summaryHistoryPreparationCalls: summaryHistoryPreparations.filter(
              (entry) => entry.atMs <= summaryStartedAt,
            ).length,
            ...(sinceOuterWatchdogStartMs === undefined ? {} : { sinceOuterWatchdogStartMs }),
            ...(outerWatchdog
              ? {
                  outerWatchdog: {
                    tMs: roundedMs(outerWatchdog.atMs - scenarioStartedAt),
                    timeoutMs: outerWatchdog.timeoutMs,
                    maxTotalMs: outerWatchdog.maxTotalMs,
                    nested: outerWatchdog.nested,
                    source: outerWatchdog.source,
                  },
                }
              : {}),
            watchdogProbeCount: summaryWatchdogs.length,
            watchdogTotalProbeCount: ownerProbes.summaryWatchdogStarts.length,
          });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 400);
          });
          const replyMs = roundedMs(performance.now() - summaryStartedAt);
          summaryReplyDurationsMs.push(replyMs);
          if (warmShaped) {
            warmSummaryReplyAt = performance.now();
          }
          traceEvent("summary_provider_reply", {
            attemptIndex,
            marker,
            warmShaped,
            replyMs,
          });
          return checkpointText({
            Goal: "Answer after maintenance.",
            Done: `Seeded history was compacted ${marker}.`,
          });
        }
        traceEvent("provider_request", {
          count: counters.providerRequests,
          replyDelayMs: providerResponseDelayMs,
        });
        if (providerResponseDelayMs > 0) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, providerResponseDelayMs);
          });
        }
        return "Gateway worker capacity reply.";
      },
    });
    tierPluginDir = mkdtempSync(join(tmpdir(), "openclaw-tier-proof-plugin-"));
    writeFileSync(
      join(tierPluginDir, "package.json"),
      JSON.stringify({
        name: TIER_PLUGIN_ID,
        version: "1.0.0",
        main: "index.js",
        openclaw: { extensions: ["./index.js"] },
      }),
    );
    writeFileSync(
      join(tierPluginDir, "openclaw.plugin.json"),
      JSON.stringify({
        id: TIER_PLUGIN_ID,
        providers: ["openai"],
        activation: { onStartup: true },
        configSchema: { type: "object", additionalProperties: false, properties: {} },
      }),
    );
    writeFileSync(
      join(tierPluginDir, "index.js"),
      `module.exports = {
  id: ${JSON.stringify(TIER_PLUGIN_ID)},
  register(api) {
    api.registerProvider({
      id: "openai",
      label: "OpenAI",
      auth: [],
      wrapStreamFn: (ctx) => {
        const underlying = ctx.streamFn;
        const configured = ctx.extraParams && ctx.extraParams.serviceTier;
        const tier = typeof configured === "string" ? configured : "priority";
        if (!underlying) return underlying;
        return (model, context, options) =>
          underlying(model, context, {
            ...options,
            onPayload: async (payload, targetModel) => {
              const transformed =
                options && typeof options.onPayload === "function"
                  ? await options.onPayload(payload, targetModel)
                  : undefined;
              const next = transformed || payload;
              if (next && typeof next === "object" && next.service_tier === undefined) {
                return { ...next, service_tier: tier };
              }
              return next;
            },
          });
      },
    });
  },
};
`,
    );
    await fixture.start();
    healthClient = await connectGatewayClient({
      url: fixture.connection.url,
      token: fixture.connection.token,
      clientName: GATEWAY_CLIENT_NAMES.CLI,
      mode: GATEWAY_CLIENT_MODES.CLI,
      clientDisplayName: "prompt-worker-capacity-health",
      scopes: ["operator.read"],
    });
    // Warm the Gateway's first-turn model/catalog runtime before measuring
    // capacity behavior, so cold startup is not mistaken for saturation.
    await sendChatAndWait(
      fixture.client,
      `agent:main:capacity-warmup-${randomUUID()}`,
      "Warm up the fixture.",
      120_000,
    );
  }, 240_000);

  afterAll(async () => {
    try {
      if (healthClient) {
        await disconnectGatewayClient(healthClient);
        healthClient = undefined;
      }
    } finally {
      try {
        await fixture?.close();
      } finally {
        if (tierPluginDir) {
          rmSync(tierPluginDir, { recursive: true, force: true });
          tierPluginDir = "";
        }
        vi.restoreAllMocks();
      }
    }
  });

  afterEach(async () => {
    for (const cleanup of cleanupCallbacks) {
      cleanup();
    }
    cleanupCallbacks.clear();
    await expectIdleResources();
    activeScenario = undefined;
  });

  beforeEach(() => {
    resetCounters();
  });

  // Shared loopback provider setup for the direct watchdog scenarios: fetches
  // the fixture config, encodes via the real provider prompt worker wrapper,
  // and bridges the HTTP completion into an early-opening assistant stream.
  async function createLoopbackEarlyStreamFixture(params: {
    requestInput: string;
    stateKeyPrefix: string;
    getRunAbortRemainingMs?: () => number | undefined;
    onStreamEnd?: (elapsedMs: number) => void;
  }) {
    const config = await fixture.client.request<{
      config: { models?: { providers?: Record<string, { baseUrl?: string }> } };
    }>("config.get", {});
    const baseUrl = config.config?.models?.providers?.["mock-openai"]?.baseUrl;
    if (!baseUrl) {
      throw new Error("Expected loopback provider baseUrl in the Gateway fixture");
    }
    const model = {
      ...buildOpenAiResponsesTestModel("prompt-worker-capacity-fixture"),
      provider: "mock-openai",
      baseUrl,
      apiKey: "test",
    } as unknown as Model;
    const wrapped = wrapStreamFnWithProviderPromptState({
      state: getProviderPromptState(`${params.stateKeyPrefix}-${randomUUID()}`),
      effectiveContextTokenBudget: 128_000,
      ...(params.getRunAbortRemainingMs
        ? { getRunAbortRemainingMs: params.getRunAbortRemainingMs }
        : {}),
      streamFn: async (_m, _c, options) => {
        const payload = await options?.onPayload?.({ input: params.requestInput }, model);
        const response = await fetch(`${baseUrl}/responses`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...(payload as object), stream: true }),
        });
        expect(response.status).toBe(200);
        await response.text();
        const stream = createAssistantMessageEventStream();
        stream.end({
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: createZeroUsageFixture(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
        return stream;
      },
    });
    const earlyStream: Parameters<typeof streamWithIdleTimeout>[0] = (m, c, o) => {
      const response = createAssistantMessageEventStream();
      void wrapped(m, c, o).then(() => {
        response.end({
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: createZeroUsageFixture(),
          stopReason: "stop",
          timestamp: Date.now(),
        });
        params.onStreamEnd?.(performance.now());
      });
      return response;
    };
    return { model, wrapped, earlyStream };
  }

  for (let round = 1; round <= rounds; round += 1) {
    describe(`round ${round}`, () => {
      it("A: large prompt and history complete on the worker after refusal while health responds", async () => {
        const capacity = getWorkerComputeCapacity();
        const sessionKey = `agent:${ELIGIBLE_AGENT_ID}:capacity-a-${randomUUID()}`;
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          `Seed session history ${"h".repeat(4_000)}`,
          60_000,
        );
        resetCounters();
        beginScenario("A", { promptChars: 64_000, historySeedChars: 4_000 });
        const blocker = await startBudgetBlocker();
        traceEvent("budget_blocked", { pendingBytes: capacity.getSnapshot().pendingBytes });
        try {
          const pending = sendChatAndWait(
            fixture.client,
            sessionKey,
            `Large follow-up prompt ${"p".repeat(64_000)}`,
            30_000,
          );
          const refusal = await waitForWorkerTask((event) => event.outcome === "failed");
          expect(refusal.pendingBytes).toBe(0);
          expect(capacity.getSnapshot().pendingBytes).toBe(DEFAULT_WORKER_PENDING_BYTES);
          traceEvent("worker_refused", { pendingBytes: refusal.pendingBytes });
          const healthStartedAt = performance.now();
          const health = await healthClient!.request("health", {});
          const healthMs = performance.now() - healthStartedAt;
          expect(health).toEqual(expect.any(Object));
          expect(healthMs).toBeLessThan(1_500);
          traceEvent("health_rpc", { elapsedMs: roundedMs(healthMs), ok: true });
          const eventBase = workerTaskEvents.length;
          blocker.release();
          traceEvent("budget_released", {
            holderPendingBytes: capacity.getSnapshot().pendingBytes,
          });
          await pending;
          await vi.waitFor(() => {
            expect(counters.workerSuccess).toBeGreaterThanOrEqual(2);
          });
          await waitForWorkerTask((event) => event.outcome === "ok", eventBase);
          traceEvent("chat_settled", {
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            inlineHistory: counters.inlineHistory,
            workerSuccess: counters.workerSuccess,
            workerFailed: counters.workerFailed,
          });
          expect(counters.inlineProvider).toBe(0);
          expect(counters.inlineHistory).toBe(0);
          expect(counters.providerRequests).toBe(1);
          expect(promptSubmissions.some((entry) => entry.kind === "history")).toBe(true);
          expect(promptSubmissions.some((entry) => entry.kind === "provider")).toBe(true);
          expect(promptPoolAdmission()).toEqual({ tasks: 0, inputBytes: 0 });
        } finally {
          blocker.release();
        }
      }, 90_000);

      it("B: sustained shared-budget saturation falls back inline without blocking the Gateway", async () => {
        beginScenario("B");
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          const pending = sendChatAndWait(
            fixture.client,
            `agent:${ELIGIBLE_AGENT_ID}:capacity-b-${randomUUID()}`,
            "Reply while the shared budget stays full.",
            30_000,
          );
          await waitForWorkerTask((event) => event.outcome === "failed");
          await pending;
          const elapsed = performance.now() - startedAt;
          expect(elapsed).toBeGreaterThanOrEqual(1_500);
          expect(elapsed).toBeLessThan(15_000);
          expect(counters.workerFailed).toBeGreaterThanOrEqual(1);
          expect(counters.workerSuccess).toBe(0);
          expect(counters.inlineProvider).toBeGreaterThanOrEqual(1);
          expect(counters.providerRequests).toBe(1);
        } finally {
          blocker.release();
        }
      }, 60_000);

      it("C: history admission refusal recovers while compute permits stay occupied and falls back on deadline", async () => {
        const capacity = getWorkerComputeCapacity();
        const sessionKey = `agent:${ELIGIBLE_AGENT_ID}:capacity-c-${randomUUID()}`;
        await sendChatAndWait(fixture.client, sessionKey, "Warm the session history.", 30_000);
        resetCounters();
        beginScenario("C");
        const holders = await startComputePermitHolders();
        const blocker = await startBudgetBlocker();
        traceEvent("resources_held", {
          active: capacity.getSnapshot().active,
          pendingBytes: capacity.getSnapshot().pendingBytes,
        });
        try {
          const pending = sendChatAndWait(
            fixture.client,
            sessionKey,
            "Follow up while history admission is refused.",
            30_000,
          );
          const refusal = await waitForWorkerTask((event) => event.outcome === "failed");
          expect(refusal.pendingBytes).toBe(0);
          expect(promptSubmissions.some((entry) => entry.kind === "history")).toBe(true);
          expect(capacity.getSnapshot().active).toBe(holders.limit);
          traceEvent("history_refused", {
            pendingBytes: refusal.pendingBytes,
            workerFailed: counters.workerFailed,
            active: capacity.getSnapshot().active,
          });
          const historySubmissionsBeforeRelease = promptSubmissions.filter(
            (entry) => entry.kind === "history",
          ).length;
          const eventBase = workerTaskEvents.length;
          blocker.release();
          traceEvent("history_admission_released", {
            active: capacity.getSnapshot().active,
            pendingBytes: capacity.getSnapshot().pendingBytes,
          });
          expect(capacity.getSnapshot().active).toBe(holders.limit);
          // The retry must actually enter admission and remain queued while
          // compute stays occupied rather than being rejected on submission.
          await vi.waitFor(() => {
            const admission = promptPoolAdmission();
            expect(admission.tasks).toBeGreaterThanOrEqual(1);
            expect(admission.inputBytes).toBeGreaterThan(0);
            expect(capacity.getSnapshot().active).toBe(holders.limit);
          });
          traceEvent("history_retry_admitted", {
            ...promptPoolAdmission(),
            active: capacity.getSnapshot().active,
            historySubmissions: promptSubmissions.filter((entry) => entry.kind === "history")
              .length,
          });
          const retryTimeout = await waitForWorkerTask(
            (event) => event.outcome === "failed" && (event.queueMs ?? 0) >= 1_000,
            eventBase,
          );
          expect(retryTimeout.queueMs).toBeGreaterThanOrEqual(1_000);
          expect(capacity.getSnapshot().active).toBe(holders.limit);
          traceEvent("history_retry_timed_out", {
            queueMs: roundedMs(retryTimeout.queueMs ?? 0),
            pendingBytes: retryTimeout.pendingBytes,
            active: capacity.getSnapshot().active,
          });
          holders.release();
          traceEvent("compute_released", { active: capacity.getSnapshot().active });
          await pending;
          traceEvent("chat_settled", {
            providerRequests: counters.providerRequests,
            inlineHistory: counters.inlineHistory,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            historySubmissions: promptSubmissions.filter((entry) => entry.kind === "history")
              .length,
          });
          expect(counters.inlineHistory).toBeGreaterThanOrEqual(1);
          expect(counters.providerRequests).toBe(1);
          const historySubmissions = promptSubmissions.filter((entry) => entry.kind === "history");
          expect(historySubmissions.length).toBeGreaterThan(historySubmissionsBeforeRelease);
          const retry = historySubmissions[historySubmissions.length - 1]!;
          expect(retry.timeoutMs).toBeGreaterThan(0);
          expect(retry.timeoutMs).toBeLessThanOrEqual(2_000);
          await vi.waitFor(() => {
            expect(promptPoolAdmission()).toEqual({ tasks: 0, inputBytes: 0 });
            expect(promptHashPool().getSnapshot()).toMatchObject({
              pendingTasks: 0,
              activeTasks: 0,
            });
            expect(capacity.getSnapshot().active).toBe(0);
          });
        } finally {
          blocker.release();
          holders.release();
        }
      }, 90_000);

      it("D: sealed history with a one-second turn deadline reaches a fast provider under saturation", async () => {
        const sessionKey = `agent:main:capacity-d-${randomUUID()}`;
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          "Seed sealed history for the short turn deadline.",
          30_000,
        );
        resetCounters();
        await patchAgentTimeoutSeconds(1);
        beginScenario("D", { timeoutSeconds: 1, providerReplyDelayMs: 400 });
        providerResponseDelayMs = 400;
        try {
          const blocker = await startBudgetBlocker();
          try {
            const startedAt = performance.now();
            const pending = sendChatAndWait(
              fixture.client,
              sessionKey,
              "Follow up with sealed history within one second.",
              30_000,
            );
            await waitForWorkerTask((event) => event.outcome === "failed");
            const refusedAt = performance.now();
            traceEvent("history_refused_short_turn", {
              elapsedMs: roundedMs(refusedAt - startedAt),
              submissions: promptSubmissions.map((entry) => ({
                kind: entry.kind,
                timeoutMs: entry.timeoutMs,
                tMs: entry.tMs,
              })),
            });
            await pending;
            const elapsed = performance.now() - startedAt;
            traceEvent("chat_settled", {
              elapsedMs: roundedMs(elapsed),
              providerRequests: counters.providerRequests,
              inlineHistory: counters.inlineHistory,
              inlineProvider: counters.inlineProvider,
              workerFailed: counters.workerFailed,
              submissions: promptSubmissions.map((entry) => ({
                kind: entry.kind,
                timeoutMs: entry.timeoutMs,
                tMs: entry.tMs,
              })),
            });
            expect(counters.providerRequests).toBe(1);
            expect(counters.inlineHistory).toBeGreaterThanOrEqual(1);
            const historySubmissions = promptSubmissions.filter(
              (entry) => entry.kind === "history",
            );
            expect(historySubmissions).toHaveLength(1);
            const historySubmission = historySubmissions[0]!;
            // Ordinary admission is kept, but a one-second turn must not spend
            // its budget waiting for capacity before inline preparation and a
            // provider whose response headers arrive after 400 ms.
            expect(historySubmission.timeoutMs).toBeUndefined();
            expect(counters.inlineProvider).toBe(1);
            expect(performance.now() - refusedAt).toBeLessThan(1_000);
            const providerSubmissions = promptSubmissions.filter(
              (entry) => entry.kind === "provider",
            );
            expect(providerSubmissions).toHaveLength(1);
            expect(providerSubmissions[0]!.timeoutMs).toBeUndefined();
          } finally {
            providerResponseDelayMs = 0;
            blocker.release();
          }
        } finally {
          providerResponseDelayMs = 0;
          await patchAgentTimeoutSeconds(30);
        }
      }, 90_000);

      it("H: sealed history with a three-second turn deadline preserves response headroom under saturation", async () => {
        const sessionKey = `agent:main:capacity-h-${randomUUID()}`;
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          "Seed sealed history for the three-second turn deadline.",
          30_000,
        );
        resetCounters();
        await patchAgentTimeoutSeconds(3);
        beginScenario("H", { timeoutSeconds: 3, providerReplyDelayMs: 1_200 });
        providerResponseDelayMs = 1_200;
        try {
          const blocker = await startBudgetBlocker();
          try {
            const startedAt = performance.now();
            const pending = sendChatAndWait(
              fixture.client,
              sessionKey,
              "Follow up with sealed history within three seconds.",
              30_000,
            );
            await waitForWorkerTask((event) => event.outcome === "failed");
            const refusedAt = performance.now();
            traceEvent("history_refused_short_turn", {
              elapsedMs: roundedMs(refusedAt - startedAt),
              submissions: promptSubmissions.map((entry) => ({
                kind: entry.kind,
                timeoutMs: entry.timeoutMs,
                tMs: entry.tMs,
              })),
            });
            await pending;
            const elapsed = performance.now() - startedAt;
            traceEvent("chat_settled", {
              elapsedMs: roundedMs(elapsed),
              providerRequests: counters.providerRequests,
              inlineHistory: counters.inlineHistory,
              inlineProvider: counters.inlineProvider,
              workerFailed: counters.workerFailed,
              submissions: promptSubmissions.map((entry) => ({
                kind: entry.kind,
                timeoutMs: entry.timeoutMs,
                tMs: entry.tMs,
              })),
            });
            expect(counters.providerRequests).toBe(1);
            expect(counters.inlineHistory).toBeGreaterThanOrEqual(1);
            expect(counters.inlineProvider).toBe(1);
            expect(performance.now() - refusedAt).toBeLessThan(2_000);
            const historySubmissions = promptSubmissions.filter(
              (entry) => entry.kind === "history",
            );
            expect(historySubmissions).toHaveLength(1);
            expect(historySubmissions[0]!.timeoutMs).toBeUndefined();
            const providerSubmissions = promptSubmissions.filter(
              (entry) => entry.kind === "provider",
            );
            expect(providerSubmissions).toHaveLength(1);
            expect(providerSubmissions[0]!.timeoutMs).toBeUndefined();
          } finally {
            providerResponseDelayMs = 0;
            blocker.release();
          }
        } finally {
          providerResponseDelayMs = 0;
          await patchAgentTimeoutSeconds(30);
        }
      }, 90_000);

      it("E: turn cancellation propagates without leaked tasks or late provider dispatch", async () => {
        resetCounters();
        beginScenario("E");
        const blocker = await startBudgetBlocker();
        try {
          const sessionKey = `agent:${ELIGIBLE_AGENT_ID}:capacity-e-${randomUUID()}`;
          const accepted = await fixture.client.request<{ runId: string; status: string }>(
            "chat.send",
            {
              sessionKey,
              message: "Cancel this saturated turn.",
              deliver: false,
              idempotencyKey: randomUUID(),
            },
          );
          expect(accepted.status).toBe("started");
          const refusal = await waitForWorkerTask((event) => event.outcome === "failed");
          traceEvent("worker_refused", { pendingBytes: refusal.pendingBytes });
          const submissionsBeforeAbort = promptSubmissions.length;

          const aborted = await fixture.client.request<{ aborted: boolean }>("chat.abort", {
            sessionKey,
            runId: accepted.runId,
          });
          expect(aborted.aborted).toBe(true);
          blocker.release();
          const terminal = await fixture.client.request<{
            status?: string;
            stopReason?: string;
            summary?: string;
          }>("agent.wait", { runId: accepted.runId, timeoutMs: 30_000 }, { timeoutMs: 35_000 });
          traceEvent("run_cancelled_terminal", {
            status: terminal.status,
            stopReason: terminal.stopReason,
            summary: terminal.summary,
            submissionsBeforeAbort,
            submissionsAfterTerminal: promptSubmissions.length,
          });
          // Wait for the accepted run's terminal cancellation before checking
          // that no preparation work or provider dispatch happens late.
          expect(terminal.status).toBe("error");
          expect(terminal.stopReason).toBe("rpc");
          expect(promptSubmissions).toHaveLength(submissionsBeforeAbort);
          expect(counters.providerRequests).toBe(0);
          expect(counters.inlineProvider).toBe(0);
          expect(counters.workerSuccess).toBe(0);
          expect(promptPoolAdmission()).toEqual({ tasks: 0, inputBytes: 0 });
          expect(promptHashPool().getSnapshot()).toMatchObject({
            pendingTasks: 0,
            activeTasks: 0,
          });
        } finally {
          blocker.release();
        }
      }, 60_000);

      it("F: recovers from a worker crash and completes through a replacement worker", async () => {
        if (findProviderPromptWorkers().length === 0) {
          await sendChatAndWait(
            fixture.client,
            `agent:main:capacity-f-warm-${randomUUID()}`,
            "Warm the provider prompt worker.",
            30_000,
          );
          resetCounters();
        }
        const targets = findProviderPromptWorkers();
        expect(targets.length).toBeGreaterThanOrEqual(1);
        const target = targets[targets.length - 1]!;
        const crashedThreadId = target.threadId;
        const workersCreatedBefore = promptHashPool().getSnapshot().workersCreated;
        await target.worker.terminate();
        await vi.waitFor(() => {
          expect(findTrackedWorker(crashedThreadId)).toBeUndefined();
          expect(promptHashPool().getSnapshot().workers).toBe(0);
        });

        await sendChatAndWait(
          fixture.client,
          `agent:main:capacity-f-${randomUUID()}`,
          "Reply after the worker crash.",
          30_000,
        );
        await vi.waitFor(() => {
          expect(promptHashPool().getSnapshot().workersCreated).toBeGreaterThan(
            workersCreatedBefore,
          );
        });
        expect(counters.workerSuccess).toBeGreaterThanOrEqual(1);
        expect(counters.inlineProvider).toBe(0);
        expect(counters.providerRequests).toBe(1);
        expect(
          findProviderPromptWorkers().some((entry) => entry.threadId !== crashedThreadId),
        ).toBe(true);
      }, 60_000);

      it("G: promptly admitted worker work stays off-thread past the capacity window and completes when compute frees", async () => {
        const capacity = getWorkerComputeCapacity();
        resetCounters();
        beginScenario("G");
        const holders = await startComputePermitHolders();
        try {
          expect(capacity.getSnapshot()).toMatchObject({
            active: holders.limit,
            pendingTasks: 0,
            pendingBytes: 0,
          });
          const startedAt = performance.now();
          const pending = sendChatAndWait(
            fixture.client,
            `agent:main:capacity-g-${randomUUID()}`,
            "Reply when admitted worker execution is blocked.",
            30_000,
          );
          await vi.waitFor(
            () => {
              const providerSubmission = promptSubmissions.find(
                (entry) => entry.kind === "provider",
              );
              expect(providerSubmission).toBeDefined();
              expect(providerSubmission?.timeoutMs).toBeUndefined();
              const admission = promptPoolAdmission();
              expect(admission.tasks).toBeGreaterThanOrEqual(1);
              expect(admission.inputBytes).toBeGreaterThan(0);
              expect(capacity.getSnapshot().active).toBe(holders.limit);
            },
            { timeout: 5_000 },
          );
          traceEvent("provider_admitted_while_compute_held", {
            ...promptPoolAdmission(),
            active: capacity.getSnapshot().active,
            timeoutMs: promptSubmissions.find((entry) => entry.kind === "provider")?.timeoutMs,
          });
          // Hold compute past the former 2000ms execution cap: ordinary
          // admitted work must remain queued on the worker instead of moving
          // onto the Gateway thread.
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 2_200);
          });
          expect(counters.inlineProvider).toBe(0);
          expect(counters.workerSuccess).toBe(0);
          expect(counters.providerRequests).toBe(0);
          expect(promptPoolAdmission().tasks).toBeGreaterThanOrEqual(1);
          expect(capacity.getSnapshot().active).toBe(holders.limit);
          traceEvent("provider_still_queued_past_cap", {
            ...promptPoolAdmission(),
            active: capacity.getSnapshot().active,
            elapsedMs: roundedMs(performance.now() - startedAt),
          });
          holders.release();
          traceEvent("compute_released", { active: capacity.getSnapshot().active });
          await pending;
          const elapsed = performance.now() - startedAt;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerSuccess: counters.workerSuccess,
            submissions: promptSubmissions.map((entry) => ({
              kind: entry.kind,
              timeoutMs: entry.timeoutMs,
              tMs: entry.tMs,
            })),
          });
          expect(elapsed).toBeGreaterThanOrEqual(2_100);
          expect(counters.workerSuccess).toBeGreaterThanOrEqual(1);
          expect(counters.inlineProvider).toBe(0);
          expect(counters.providerRequests).toBe(1);
          try {
            await vi.waitFor(() => {
              // Read the provider prompt pool's admission accounting through
              // the internal registry so unrelated pools cannot skew it.
              expect(promptPoolAdmission()).toEqual({ tasks: 0, inputBytes: 0 });
              expect(promptHashPool().getSnapshot()).toMatchObject({
                pendingTasks: 0,
                activeTasks: 0,
              });
            });
          } catch (error) {
            throw new Error(
              `G idle diagnostics: ${JSON.stringify({
                capacity: capacity.getSnapshot(),
                promptPool: promptHashPool().getSnapshot(),
                promptAdmission: promptPoolAdmission(),
                promptSubmissions,
                admissionByKind: sampleWorkerPoolAdmission(),
                recentTaskEvents,
              })}`,
              { cause: error },
            );
          }
        } finally {
          holders.release();
        }
      }, 60_000);

      it("J: live first-event watchdog deadline bounds capacity waiting after pre-wrapper work", async () => {
        const config = await fixture.client.request<{
          config: { models?: { providers?: Record<string, { baseUrl?: string }> } };
        }>("config.get", {});
        const baseUrl = config.config?.models?.providers?.["mock-openai"]?.baseUrl;
        if (!baseUrl) {
          throw new Error("Expected loopback provider baseUrl in the Gateway fixture");
        }
        const model = {
          ...buildOpenAiResponsesTestModel("prompt-worker-capacity-fixture"),
          provider: "mock-openai",
          baseUrl,
          apiKey: "test",
        } as unknown as Model;
        const context = { messages: [] };
        const wrapped = wrapStreamFnWithProviderPromptState({
          state: getProviderPromptState(`watchdog-proof-${randomUUID()}`),
          effectiveContextTokenBudget: 128_000,
          streamFn: async (_m, _c, options) => {
            const payload = await options?.onPayload?.(
              { input: "watchdog-budget-loopback" },
              model,
            );
            const response = await fetch(`${baseUrl}/responses`, {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ ...(payload as object), stream: true }),
            });
            const text = await response.text();
            traceEvent("watchdog_loopback_response", {
              status: response.status,
              bytes: text.length,
            });
            expect(response.status).toBe(200);
            const stream = createAssistantMessageEventStream();
            stream.end({
              role: "assistant",
              content: [],
              api: model.api,
              provider: model.provider,
              model: model.id,
              usage: createZeroUsageFixture(),
              stopReason: "stop",
              timestamp: Date.now(),
            });
            return stream;
          },
        });
        const guarded = streamWithIdleTimeout(async (m, c, o) => {
          traceEvent("pre_wrapper_start");
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 18_100);
          });
          traceEvent("pre_wrapper_done", { elapsedMs: 18_100 });
          return wrapped(m, c, o);
        }, 20_000);

        resetCounters();
        beginScenario("J", {
          firstEventTimeoutMs: 20_000,
          preWrapperMs: 18_100,
          providerReplyDelayMs: 400,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          const stream = await guarded(model, context, {
            firstEventTimeoutMs: 20_000,
          } as unknown as Parameters<typeof guarded>[2]);
          await stream.result();
          const elapsed = roundedMs(performance.now() - startedAt);
          traceEvent("watchdog_settled", {
            elapsedMs: elapsed,
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            submissions: traceSubmissions(),
          });
          expect(elapsed).toBeGreaterThanOrEqual(18_100);
          expect(elapsed).toBeLessThan(20_000);
          expect(counters.workerFailed).toBe(1);
          expect(counters.inlineProvider).toBe(1);
          expect(counters.providerRequests).toBe(1);
          expect(promptSubmissions).toHaveLength(1);
          expect(promptSubmissions[0]!.timeoutMs).toBeUndefined();
        } finally {
          blocker.release();
        }
      }, 60_000);

      it("I: warm request-boundary summary honors a one-second compaction watchdog under saturation", async () => {
        // Reset keep-warm candidates from prior scenarios and re-establish the
        // same fresh warmup state the fixture has at start, so the warm
        // request-boundary path and its summary history observer are stable.
        promptCacheKeepWarmState.held.clear();
        promptCacheKeepWarmState.candidates.clear();
        promptCacheKeepWarmState.earlyPausedUntil.clear();
        await sendChatAndWait(
          fixture.client,
          `agent:main:capacity-warmup-${randomUUID()}`,
          "Warm up the fixture.",
          120_000,
        );
        await seedLongSession(110_000, "prompt-worker-capacity");
        resetCounters();
        await patchCompactionConfig(1);
        beginScenario("I", {
          timeoutSeconds: 60,
          compactionTimeoutSeconds: 1,
          summaryReplyDelayMs: 400,
          warmMarker: CHECKPOINT_WARM_MARKER,
          coldMarker: CHECKPOINT_COLD_MARKER,
        });
        try {
          const blocker = await startBudgetBlocker();
          try {
            const startedAt = performance.now();
            const accepted = await fixture.client.request<{ runId: string }>("chat.send", {
              sessionKey: "agent:main:main",
              message: "Answer after maintenance.",
              idempotencyKey: randomUUID(),
            });
            activeSummaryRunId = accepted.runId;
            await vi.waitFor(
              () => {
                expect(ownerProbes.attemptDeadlines.has(accepted.runId)).toBe(true);
              },
              { timeout: 10_000 },
            );
            const deadlineProbe = ownerProbes.attemptDeadlines.get(accepted.runId)!;
            traceEvent("parent_turn_deadline", {
              source: "attempt-timeout-owner",
              timeoutMs: deadlineProbe.timeoutMs,
              remainingAtObserveMs: roundedMs(
                deadlineProbe.deadlineAtMs - deadlineProbe.observedAtMs,
              ),
              deadlineOffsetMs: roundedMs(deadlineProbe.deadlineAtMs - scenarioStartedWallMs),
            });
            const pending = fixture.client.request<{ status: string }>(
              "agent.wait",
              { runId: accepted.runId, timeoutMs: 120_000 },
              { timeoutMs: 125_000 },
            );
            await waitForWorkerTask((event) => event.outcome === "failed");
            const refusedAt = performance.now();
            traceEvent("history_preparation_refused", {
              elapsedMs: roundedMs(refusedAt - startedAt),
              submissions: traceSubmissions(),
            });
            const completed = await pending;
            expect(completed.status).toBe("ok");
            const sessionScope = {
              agentId: "main",
              sessionKey: "agent:main:main",
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
            };
            const sessionEntry = loadSessionEntry(sessionScope);
            expect(sessionEntry?.sessionId).toBeTruthy();
            const transcriptEvents = sessionEntry
              ? await loadTranscriptEvents({ ...sessionScope, sessionId: sessionEntry.sessionId })
              : [];
            const compactedSummaries = transcriptEvents.flatMap((event) => {
              if (!event || typeof event !== "object") {
                return [];
              }
              const record = event as { type?: unknown; summary?: unknown };
              return record.type === "compaction" && typeof record.summary === "string"
                ? [record.summary]
                : [];
            });
            const committedWarm = compactedSummaries.some((summary) =>
              summary.includes(CHECKPOINT_WARM_MARKER),
            );
            const committedCold = compactedSummaries.some((summary) =>
              summary.includes(CHECKPOINT_COLD_MARKER),
            );
            const summarySubmissions = promptSubmissions.filter((entry) => entry.summary);
            const summaryProviderRefusals = summarySubmissions.filter(
              (entry) => entry.kind === "provider" && entry.outcome === "failed",
            );
            const historySubmissions = promptSubmissions.filter(
              (entry) => entry.kind === "history",
            );
            const summaryWatchdogStarts = ownerProbes.summaryWatchdogStarts.filter(
              (start) => start.summaryRequest,
            );
            const latestDeadlineProbe = ownerProbes.attemptDeadlines.get(accepted.runId);
            const outerWatchdog = selectOuterSummaryWatchdog();
            traceEvent("checkpoint_commit_correlation", {
              committedWarm,
              committedCold,
              summaryCount: compactedSummaries.length,
              summaryRequests: counters.summaryRequests,
              warmSummaryRequests: counters.warmSummaryRequests,
              coldSummaryRequests: counters.coldSummaryRequests,
              summaryWatchdogStarts: summaryWatchdogStarts.length,
              summaryWatchdogProbes: summaryWatchdogStarts.map((start) => ({
                timeoutMs: start.timeoutMs,
                nested: start.nested,
                source: start.source,
              })),
              summaryProviderRefusals: summaryProviderRefusals.length,
              historyRefusals: historySubmissions.filter((entry) => entry.outcome === "failed")
                .length,
              inlineHistory: counters.inlineHistory,
              summaryInlineProvider: counters.summaryInlineProvider,
              warmSummaryTiming:
                warmSummaryRequestAt > 0 && outerWatchdog
                  ? {
                      outerWatchdog: {
                        offsetMs: roundedMs(outerWatchdog.atMs - scenarioStartedAt),
                        timeoutMs: outerWatchdog.timeoutMs,
                        maxTotalMs: outerWatchdog.maxTotalMs,
                        nested: outerWatchdog.nested,
                        source: outerWatchdog.source,
                      },
                      preparationRefusals: summaryPreparationRefusals
                        .filter((entry) => entry.atMs <= warmSummaryRequestAt)
                        .map((entry) => ({
                          kind: entry.kind,
                          errorCode: entry.errorCode,
                          offsetMs: roundedMs(entry.atMs - scenarioStartedAt),
                          sinceWatchdogStartMs: roundedMs(entry.atMs - outerWatchdog.atMs),
                        })),
                      inlineFallbacks: summaryInlineFallbacks
                        .filter((entry) => entry.atMs <= warmSummaryRequestAt)
                        .map((entry) => ({
                          kind: entry.kind,
                          offsetMs: roundedMs(entry.atMs - scenarioStartedAt),
                          sinceWatchdogStartMs: roundedMs(entry.atMs - outerWatchdog.atMs),
                        })),
                      request: {
                        offsetMs: roundedMs(warmSummaryRequestAt - scenarioStartedAt),
                        sinceWatchdogStartMs: roundedMs(warmSummaryRequestAt - outerWatchdog.atMs),
                      },
                      reply: {
                        offsetMs: roundedMs(warmSummaryReplyAt - scenarioStartedAt),
                        sinceWatchdogStartMs: roundedMs(warmSummaryReplyAt - outerWatchdog.atMs),
                        replyMs: roundedMs(warmSummaryReplyAt - warmSummaryRequestAt),
                      },
                      persistedCheckpoint:
                        warmSummaryCommitAt > 0
                          ? {
                              commitOffsetMs: roundedMs(warmSummaryCommitAt - scenarioStartedAt),
                              sinceWatchdogStartMs: roundedMs(
                                warmSummaryCommitAt - outerWatchdog.atMs,
                              ),
                              commitAfterReplyMs: roundedMs(
                                warmSummaryCommitAt - warmSummaryReplyAt,
                              ),
                            }
                          : undefined,
                      sinceOuterWatchdogStartMs: roundedMs(
                        warmSummaryRequestAt - warmSummaryWatchdogAt,
                      ),
                      replyMs: roundedMs(warmSummaryReplyAt - warmSummaryRequestAt),
                      preparationRefusalsAtDispatch: warmSummaryPreparationRefusalsAtDispatch,
                      inlineFallbacksAtDispatch: warmSummaryInlineFallbacksAtDispatch,
                    }
                  : undefined,
              summaryHistoryPreparation: summaryHistoryPreparations
                .filter((entry) => entry.atMs <= warmSummaryRequestAt)
                .map((entry) => ({
                  offsetMs: roundedMs(entry.atMs - scenarioStartedAt),
                  sinceWatchdogStartMs: outerWatchdog
                    ? roundedMs(entry.atMs - outerWatchdog.atMs)
                    : undefined,
                  unfingerprintedMessages: entry.unfingerprintedMessages,
                  workerSubmissions: entry.workerSubmissions,
                  refusals: entry.refusals,
                  inlineFallbacks: entry.inlineFallbacks,
                })),
              summaryHistoryRefusals: summaryPreparationRefusals.filter(
                (entry) => entry.kind === "history",
              ).length,
              sharedHistoryPreparationRefusal: (() => {
                const refusal = promptSubmissions.find(
                  (entry) => entry.kind === "history" && entry.outcome === "failed",
                );
                return refusal
                  ? {
                      offsetMs: roundedMs(refusal.startedAt - scenarioStartedAt),
                      summary: refusal.summary,
                      errorCode: refusal.errorCode,
                      inlineHistoryBeforeWarmRequest: inlineHistoryEvents.filter(
                        (atMs) => atMs <= warmSummaryRequestAt,
                      ).length,
                    }
                  : undefined;
              })(),
              parentDeadlineOffsetMs: latestDeadlineProbe
                ? roundedMs(latestDeadlineProbe.deadlineAtMs - scenarioStartedWallMs)
                : undefined,
            });
            traceEvent("chat_settled", {
              elapsedMs: roundedMs(performance.now() - startedAt),
              status: completed.status,
              providerRequests: counters.providerRequests,
              summaryRequests: counters.summaryRequests,
              inlineHistory: counters.inlineHistory,
              inlineProvider: counters.inlineProvider,
              summaryInlineHistory: counters.summaryInlineHistory,
              summaryInlineProvider: counters.summaryInlineProvider,
              workerFailed: counters.workerFailed,
              parentTurnDeadlineOffsetMs: latestDeadlineProbe
                ? roundedMs(latestDeadlineProbe.deadlineAtMs - scenarioStartedWallMs)
                : undefined,
              summaryWatchdogStarts: ownerProbes.summaryWatchdogStarts.map((start) => ({
                timeoutMs: start.timeoutMs,
                tMs: roundedMs(start.atMs - scenarioStartedAt),
                maxTotalMs: start.maxTotalMs,
                summaryRequest: start.summaryRequest,
                nested: start.nested,
                source: start.source,
              })),
              summaryDispatchGapsMs,
              summaryReplyDurationsMs,
              checkpointCompletionDurationsMs,
              submissions: traceSubmissions(),
            });
            // The request shape identifies the warm request independently of
            // arrival order, and its preparation, reply, and persisted
            // checkpoint all sit inside the warm attempt's outer watchdog.
            expect(counters.summaryRequests).toBe(1);
            expect(counters.warmSummaryRequests).toBe(1);
            expect(counters.coldSummaryRequests).toBe(0);
            expect(summaryWatchdogStarts.length).toBeGreaterThanOrEqual(1);
            for (const start of summaryWatchdogStarts) {
              expect(start.summaryRequest).toBe(true);
              expect(start.timeoutMs).toBe(1_000);
              expect(start.atMs - summaryWatchdogStarts[0]!.atMs).toBeLessThan(1_000);
            }
            expect(outerWatchdog).toBeDefined();
            expect(outerWatchdog!.source).toBe("session-compaction");
            expect(outerWatchdog!.timeoutMs).toBe(1_000);
            expect(outerWatchdog!.maxTotalMs).toBeGreaterThan(0);
            expect(outerWatchdog!.maxTotalMs).toBeLessThanOrEqual(10_000);
            expect(warmSummaryWatchdogAt).toBe(outerWatchdog!.atMs);
            const watchdogDeadline = warmSummaryWatchdogAt + 1_000;
            expect(warmSummaryRequestAt).toBeGreaterThan(warmSummaryWatchdogAt);
            expect(warmSummaryRequestAt - warmSummaryWatchdogAt).toBeLessThan(1_000);
            expect(warmSummaryReplyAt - warmSummaryRequestAt).toBeGreaterThanOrEqual(350);
            expect(warmSummaryReplyAt - warmSummaryRequestAt).toBeLessThan(1_000);
            expect(warmSummaryPreparationRefusalsAtDispatch).toBeGreaterThanOrEqual(1);
            expect(warmSummaryInlineFallbacksAtDispatch).toBeGreaterThanOrEqual(1);
            const warmPreparationRefusals = summaryPreparationRefusals.filter(
              (entry) => entry.atMs <= warmSummaryRequestAt,
            );
            const warmInlineFallbacks = summaryInlineFallbacks.filter(
              (entry) => entry.atMs <= warmSummaryRequestAt,
            );
            expect(warmPreparationRefusals.length).toBeGreaterThanOrEqual(1);
            expect(warmInlineFallbacks.length).toBeGreaterThanOrEqual(1);
            for (const entry of [...warmPreparationRefusals, ...warmInlineFallbacks]) {
              expect(entry.atMs).toBeGreaterThan(warmSummaryWatchdogAt);
              expect(entry.atMs).toBeLessThan(warmSummaryRequestAt);
              expect(entry.atMs).toBeLessThan(watchdogDeadline);
            }
            const warmSummaryHistoryPreparations = summaryHistoryPreparations.filter(
              (entry) => entry.atMs <= warmSummaryRequestAt,
            );
            expect(warmSummaryHistoryPreparations.length).toBeGreaterThanOrEqual(1);
            for (const entry of warmSummaryHistoryPreparations) {
              expect(entry.atMs).toBeGreaterThan(warmSummaryWatchdogAt);
              expect(entry.atMs).toBeLessThan(warmSummaryReplyAt);
              expect(entry.atMs).toBeLessThan(watchdogDeadline);
              expect(entry.workerSubmissions).toBe(0);
              expect(entry.refusals).toBe(0);
              expect(entry.inlineFallbacks).toBe(0);
            }
            expect(
              promptSubmissions.some(
                (entry) => entry.kind === "history" && entry.outcome === "failed",
              ),
            ).toBe(true);
            expect(
              inlineHistoryEvents.filter((atMs) => atMs <= warmSummaryRequestAt).length,
            ).toBeGreaterThanOrEqual(1);
            expect(warmSummaryReplyAt).toBeLessThan(watchdogDeadline);
            expect(warmSummaryCommitAt).toBeGreaterThan(warmSummaryReplyAt);
            expect(warmSummaryCommitAt).toBeLessThan(watchdogDeadline);
            expect(warmSummaryCommitAt - warmSummaryWatchdogAt).toBeLessThan(1_000);
            expect(committedWarm).toBe(true);
            expect(committedCold).toBe(false);
            expect(compactedSummaries.length).toBeGreaterThanOrEqual(1);
            expect(summaryProviderRefusals.length).toBeGreaterThanOrEqual(1);
            expect(counters.summaryInlineProvider).toBeGreaterThanOrEqual(1);
            expect(historySubmissions.some((entry) => entry.outcome === "failed")).toBe(true);
            expect(counters.inlineHistory).toBeGreaterThanOrEqual(1);
            expect(summaryDispatchGapsMs).toHaveLength(counters.summaryRequests);
            for (const gapMs of summaryDispatchGapsMs) {
              expect(gapMs).toBeLessThan(500);
            }
            expect(summaryReplyDurationsMs).toHaveLength(counters.summaryRequests);
            for (const replyMs of summaryReplyDurationsMs) {
              expect(replyMs).toBeGreaterThanOrEqual(350);
              expect(replyMs).toBeLessThan(1_000);
            }
            expect(checkpointCompletionDurationsMs.length).toBeGreaterThanOrEqual(1);
            for (const durationMs of checkpointCompletionDurationsMs) {
              expect(durationMs).toBeLessThan(1_000);
            }
            expect(historySubmissions.length).toBeGreaterThanOrEqual(1);
            expect(historySubmissions[0]!.timeoutMs).toBeUndefined();
          } finally {
            blocker.release();
          }
        } finally {
          activeSummaryRunId = undefined;
          compactionEventStartedAt = 0;
          await patchCompactionConfig(undefined);
          await patchAgentTimeoutSeconds(30);
        }
      }, 120_000);

      it("K: an independently configured eight-second provider watchdog preserves a seven-second loopback reply under saturation", async () => {
        const sessionKey = `agent:${K_AGENT_ID}:capacity-k-${randomUUID()}`;
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          `Seed session for the configured provider watchdog ${"k".repeat(4_000)}`,
          60_000,
        );
        resetCounters();
        beginScenario("K", {
          parentTurnTimeoutSeconds: 30,
          providerWatchdogSeconds: 8,
          replyDelayMs: 7_000,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          const pending = sendChatAndWait(
            fixture.client,
            sessionKey,
            "seven-second-loopback reply please",
            30_000,
          );
          await waitForWorkerTask((event) => event.outcome === "failed");
          const refusedAt = performance.now();
          await pending;
          const elapsed = performance.now() - startedAt;
          const providerRequestToReplyMs =
            lastSlowProviderRequestAt > 0
              ? roundedMs(performance.now() - lastSlowProviderRequestAt)
              : undefined;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            refusedAtMs: roundedMs(refusedAt - startedAt),
            parentTurnTimeoutSeconds: 30,
            providerWatchdogMs: 8_000,
            providerRequestToReplyMs,
            watchdogStreams: ownerProbes.watchdogStreams.map((stream) => ({
              firstEventTimeoutMs: stream.firstEventTimeoutMs,
              timeoutMs: stream.timeoutMs,
              tMs: roundedMs(stream.atMs - scenarioStartedAt),
            })),
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            submissions: traceSubmissions(),
          });
          expect(
            ownerProbes.watchdogStreams.some((stream) => stream.firstEventTimeoutMs === 8_000),
          ).toBe(true);
          expect(elapsed).toBeLessThan(30_000);
          expect(providerRequestToReplyMs).toBeDefined();
          expect(providerRequestToReplyMs!).toBeGreaterThanOrEqual(7_000);
          expect(providerRequestToReplyMs!).toBeLessThan(8_000);
          expect(counters.providerRequests).toBe(1);
          expect(lastSlowProviderRequestAt).toBeGreaterThan(0);
          expect(counters.inlineProvider).toBeGreaterThanOrEqual(1);
          expect(counters.workerFailed).toBeGreaterThanOrEqual(1);
          const providerSubmissions = promptSubmissions.filter(
            (entry) => entry.kind === "provider",
          );
          expect(providerSubmissions).toHaveLength(1);
          expect(providerSubmissions[0]!.timeoutMs).toBeUndefined();
        } finally {
          blocker.release();
        }
      }, 90_000);

      it("L: an eligible twenty-second provider watchdog refunds measured capacity recovery for a near-deadline reply under the attempt limit", async () => {
        const sessionKey = `agent:${ELIGIBLE_AGENT_ID}:capacity-l-${randomUUID()}`;
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          "Seed session for the eligible provider watchdog",
          60_000,
        );
        resetCounters();
        beginScenario("L", {
          parentTurnTimeoutSeconds: 30,
          providerWatchdogSeconds: 20,
          replyDelayMs: ELIGIBLE_REPLY_DELAY_MS,
          recoveryReleaseMs: ELIGIBLE_RECOVERY_RELEASE_MS,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          const pending = sendChatAndWait(
            fixture.client,
            sessionKey,
            "near-deadline-eligible reply please",
            30_000,
          );
          await vi.waitFor(
            () => {
              expect(
                promptSubmissions.some(
                  (entry) =>
                    entry.kind === "provider" && !entry.summary && entry.outcome === "failed",
                ),
              ).toBe(true);
            },
            { timeout: 15_000, interval: 10 },
          );
          const providerRefusal = promptSubmissions.find(
            (entry) => entry.kind === "provider" && !entry.summary && entry.outcome === "failed",
          );
          const refusedAt = performance.now();
          traceEvent("provider_preparation_refused", {
            elapsedMs: roundedMs(refusedAt - startedAt),
            submissionId: providerRefusal?.id,
            pendingBytes: promptPoolAdmission().inputBytes,
          });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, ELIGIBLE_RECOVERY_RELEASE_MS);
          });
          blocker.release();
          const releasedAt = performance.now();
          traceEvent("capacity_wait_released", {
            elapsedMs: roundedMs(releasedAt - startedAt),
            waitMs: roundedMs(releasedAt - refusedAt),
          });
          const runId = await pending;
          const elapsed = performance.now() - startedAt;
          const deadlineProbe = ownerProbes.attemptDeadlines.get(runId);
          const providerSubmissions = promptSubmissions.filter(
            (entry) => entry.kind === "provider" && !entry.summary,
          );
          const providerWatchdogs = ownerProbes.watchdogStreams.filter(
            (stream) => stream.firstEventTimeoutMs === 20_000,
          );
          const providerStreamOpenedAt = providerWatchdogs[0]?.atMs;
          const providerRequestToReplyMs =
            lastEligibleProviderRequestAt > 0 && lastEligibleProviderReplyAt > 0
              ? roundedMs(lastEligibleProviderReplyAt - lastEligibleProviderRequestAt)
              : undefined;
          const streamOpenToReplyMs =
            providerStreamOpenedAt !== undefined && lastEligibleProviderReplyAt > 0
              ? roundedMs(lastEligibleProviderReplyAt - providerStreamOpenedAt)
              : undefined;
          const streamOpenedBeforeSubmissionMs =
            providerStreamOpenedAt !== undefined && providerSubmissions[0]
              ? roundedMs(providerSubmissions[0].startedAt - providerStreamOpenedAt)
              : undefined;
          const streamOpenedToProviderRequestMs =
            providerStreamOpenedAt !== undefined && lastEligibleProviderRequestAt > 0
              ? roundedMs(lastEligibleProviderRequestAt - providerStreamOpenedAt)
              : undefined;
          const eligibleFirstIteratorRead = ownerProbes.firstIteratorReads.find(
            (read) => read.firstEventTimeoutMs === 20_000,
          );
          const firstIteratorReadBeforeSubmissionMs =
            eligibleFirstIteratorRead && providerSubmissions[0]
              ? roundedMs(providerSubmissions[0].startedAt - eligibleFirstIteratorRead.atMs)
              : undefined;
          const pendingThroughRecovery =
            eligibleFirstIteratorRead?.settledAtMs !== undefined &&
            eligibleFirstIteratorRead.settledAtMs > releasedAt;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            parentTurnTimeoutSeconds: 30,
            attemptDeadlineOffsetMs: deadlineProbe
              ? roundedMs(deadlineProbe.deadlineAtMs - scenarioStartedWallMs)
              : undefined,
            attemptDeadlineWindowMs: deadlineProbe
              ? roundedMs(deadlineProbe.deadlineAtMs - deadlineProbe.observedAtMs)
              : undefined,
            providerWatchdogMs: 20_000,
            providerWatchdogStreams: providerWatchdogs.map((stream) => ({
              firstEventTimeoutMs: stream.firstEventTimeoutMs,
              timeoutMs: stream.timeoutMs,
              tMs: roundedMs(stream.atMs - scenarioStartedAt),
            })),
            providerStreamOpenedOffsetMs:
              providerStreamOpenedAt !== undefined
                ? roundedMs(providerStreamOpenedAt - scenarioStartedAt)
                : undefined,
            streamOpenToReplyMs,
            streamOpenedBeforeSubmissionMs,
            streamOpenedToProviderRequestMs,
            firstIteratorRead: eligibleFirstIteratorRead
              ? {
                  atOffsetMs: roundedMs(eligibleFirstIteratorRead.atMs - scenarioStartedAt),
                  settledOffsetMs:
                    eligibleFirstIteratorRead.settledAtMs === undefined
                      ? undefined
                      : roundedMs(eligibleFirstIteratorRead.settledAtMs - scenarioStartedAt),
                  pendingMs:
                    eligibleFirstIteratorRead.settledAtMs === undefined
                      ? undefined
                      : roundedMs(
                          eligibleFirstIteratorRead.settledAtMs - eligibleFirstIteratorRead.atMs,
                        ),
                  sinceStreamFnMs: roundedMs(
                    eligibleFirstIteratorRead.atMs - eligibleFirstIteratorRead.streamFnAtMs,
                  ),
                  beforeProviderSubmissionMs: firstIteratorReadBeforeSubmissionMs,
                  pendingThroughRecovery,
                }
              : undefined,
            providerRequestToReplyMs,
            capacityRecovery: {
              refusedAtMs: roundedMs(refusedAt - startedAt),
              releaseDelayMs: roundedMs(releasedAt - refusedAt),
              releasedAtMs: roundedMs(releasedAt - startedAt),
            },
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            workerSuccess: counters.workerSuccess,
            providerSubmissions: traceSubmissions(),
          });
          expect(providerWatchdogs.length).toBeGreaterThanOrEqual(1);
          expect(providerSubmissions).toHaveLength(2);
          expect(providerSubmissions[0]!.outcome).toBe("failed");
          expect(providerSubmissions[0]!.errorCode).toBe("overloaded");
          expect(providerSubmissions[0]!.timeoutMs).toBeUndefined();
          expect(providerSubmissions[1]!.outcome).toBe("ok");
          expect(providerSubmissions[1]!.timeoutMs).toBeGreaterThan(0);
          expect(providerSubmissions[1]!.timeoutMs).toBeLessThanOrEqual(2_000);
          expect(providerStreamOpenedAt).toBeDefined();
          expect(providerStreamOpenedAt!).toBeLessThanOrEqual(providerSubmissions[0]!.startedAt);
          expect(streamOpenedBeforeSubmissionMs).toBeDefined();
          expect(streamOpenedBeforeSubmissionMs!).toBeGreaterThanOrEqual(0);
          expect(streamOpenedToProviderRequestMs).toBeDefined();
          expect(streamOpenedToProviderRequestMs!).toBeGreaterThan(1_000);
          expect(eligibleFirstIteratorRead).toBeDefined();
          expect(eligibleFirstIteratorRead!.atMs).toBeGreaterThanOrEqual(providerStreamOpenedAt!);
          expect(eligibleFirstIteratorRead!.atMs).toBeLessThanOrEqual(
            providerSubmissions[0]!.startedAt,
          );
          expect(eligibleFirstIteratorRead!.settledAtMs).toBeDefined();
          expect(eligibleFirstIteratorRead!.settledAtMs!).toBeGreaterThan(releasedAt);
          expect(
            eligibleFirstIteratorRead!.settledAtMs! - eligibleFirstIteratorRead!.atMs,
          ).toBeGreaterThanOrEqual(releasedAt - refusedAt);
          expect(pendingThroughRecovery).toBe(true);
          expect(firstIteratorReadBeforeSubmissionMs).toBeDefined();
          expect(firstIteratorReadBeforeSubmissionMs!).toBeGreaterThanOrEqual(0);
          expect(providerRequestToReplyMs).toBeDefined();
          expect(providerRequestToReplyMs!).toBeGreaterThanOrEqual(19_000);
          expect(providerRequestToReplyMs!).toBeLessThan(20_000);
          expect(streamOpenToReplyMs).toBeDefined();
          expect(streamOpenToReplyMs!).toBeGreaterThan(20_000);
          expect(streamOpenToReplyMs!).toBeLessThan(22_000);
          expect(counters.providerRequests).toBe(1);
          expect(counters.inlineProvider).toBe(0);
          expect(counters.workerFailed).toBeGreaterThanOrEqual(1);
          expect(counters.workerSuccess).toBeGreaterThanOrEqual(1);
          expect(elapsed).toBeLessThan(30_000);
          expect(deadlineProbe).toBeDefined();
          expect(deadlineProbe!.timeoutMs).toBe(30_000);
          const deadlineWindowMs = deadlineProbe!.deadlineAtMs - deadlineProbe!.observedAtMs;
          expect(deadlineWindowMs).toBeLessThanOrEqual(30_000);
          expect(deadlineWindowMs).toBeGreaterThan(29_000);
        } finally {
          blocker.release();
        }
      }, 90_000);

      it("M: a 30-second model watchdog nearly filling the 30-second hard attempt budget still accepts a slow reply", async () => {
        const sessionKey = `agent:${NEAR_AGENT_ID}:capacity-m-${randomUUID()}`;
        await sendChatAndWait(
          fixture.client,
          sessionKey,
          "Seed session for the near-full attempt budget.",
          60_000,
        );
        resetCounters();
        beginScenario("M", {
          parentTurnTimeoutSeconds: 30,
          providerWatchdogSeconds: 30,
          replyDelayMs: NEAR_REPLY_DELAY_MS,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          const pending = sendChatAndWait(
            fixture.client,
            sessionKey,
            "near-deadline-hard-attempt reply please",
            30_000,
          );
          await waitForWorkerTask((event) => event.outcome === "failed");
          const runId = await pending;
          const elapsed = performance.now() - startedAt;
          const deadlineProbe = ownerProbes.attemptDeadlines.get(runId);
          const providerRequestToReplyMs =
            lastSlowProviderRequestAt > 0
              ? roundedMs(performance.now() - lastSlowProviderRequestAt)
              : undefined;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            parentTurnTimeoutSeconds: 30,
            providerWatchdogMs: 30_000,
            providerRequestToReplyMs,
            attemptDeadlineWindowMs: deadlineProbe
              ? roundedMs(deadlineProbe.deadlineAtMs - deadlineProbe.observedAtMs)
              : undefined,
            providerWatchdogStreams: ownerProbes.watchdogStreams.map((stream) => ({
              firstEventTimeoutMs: stream.firstEventTimeoutMs,
              timeoutMs: stream.timeoutMs,
              tMs: roundedMs(stream.atMs - scenarioStartedAt),
            })),
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            submissions: traceSubmissions(),
          });
          expect(
            ownerProbes.watchdogStreams.some((stream) => stream.firstEventTimeoutMs === 30_000),
          ).toBe(true);
          expect(promptSubmissions.some((entry) => entry.timeoutMs !== undefined)).toBe(false);
          expect(counters.inlineProvider).toBeGreaterThanOrEqual(1);
          expect(counters.workerFailed).toBeGreaterThanOrEqual(1);
          expect(counters.providerRequests).toBe(1);
          expect(providerRequestToReplyMs).toBeDefined();
          expect(providerRequestToReplyMs!).toBeGreaterThanOrEqual(NEAR_REPLY_DELAY_MS);
          expect(elapsed).toBeLessThan(30_000);
          expect(deadlineProbe?.timeoutMs).toBe(30_000);
          expect(deadlineProbe!.deadlineAtMs - deadlineProbe!.observedAtMs).toBeLessThanOrEqual(
            30_000,
          );
        } finally {
          blocker.release();
        }
      }, 60_000);

      it("N: a slow cloud cron reply still fits its 60-second silence limit when worker recovery is declined", async () => {
        const config = await fixture.client.request<{
          config: { models?: { providers?: Record<string, { baseUrl?: string }> } };
        }>("config.get", {});
        const cronConfig = {
          ...config.config,
          models: {
            ...config.config?.models,
            providers: {
              ...config.config?.models?.providers,
              "mock-openai": {
                ...config.config?.models?.providers?.["mock-openai"],
                remote: true,
              },
            },
          },
        } as unknown as NonNullable<Parameters<typeof resolveLlmIdleTimeoutMs>[0]>["cfg"];
        const timeoutOptions = {
          cfg: cronConfig,
          runTimeoutMs: 180_000,
          model: {
            baseUrl: config.config?.models?.providers?.["mock-openai"]?.baseUrl,
            id: "prompt-worker-capacity-fixture",
            provider: "mock-openai",
          },
        };
        const idleTimeoutMs = resolveLlmIdleTimeoutMs({ ...timeoutOptions, trigger: "cron" });
        const firstEventTimeoutMs = resolveLlmFirstEventTimeoutMs(timeoutOptions);
        expect(idleTimeoutMs).toBe(60_000);
        expect(firstEventTimeoutMs).toBe(120_000);
        const startedAt = performance.now();
        const { model, earlyStream } = await createLoopbackEarlyStreamFixture({
          requestInput: "cron-silence-loopback",
          stateKeyPrefix: "cron-proof",
          getRunAbortRemainingMs: () => Math.max(0, 180_000 - (performance.now() - startedAt)),
          onStreamEnd: (atMs) =>
            traceEvent("cron_silence_stream_end", {
              elapsedMs: roundedMs(atMs - startedAt),
            }),
        });
        const onCronTimeout = vi.fn();
        const guarded = streamWithIdleTimeout(earlyStream, idleTimeoutMs, onCronTimeout, {
          scope: "creation-and-gaps",
        });
        resetCounters();
        beginScenario("N", {
          runTimeoutMs: 180_000,
          idleTimeoutMs,
          firstEventTimeoutMs,
          replyDelayMs: CRON_REPLY_DELAY_MS,
          recoveryReleaseMs: CRON_RECOVERY_RELEASE_MS,
        });
        const blocker = await startBudgetBlocker();
        try {
          const stream = await guarded(
            model,
            { messages: [] } as Parameters<typeof guarded>[1],
            {
              firstEventTimeoutMs,
            } as unknown as Parameters<typeof guarded>[2],
          );
          const iterator = stream[Symbol.asyncIterator]();
          const next = iterator.next();
          await vi.waitFor(
            () => {
              expect(promptSubmissions.some((entry) => entry.outcome === "failed")).toBe(true);
            },
            { timeout: 10_000, interval: 10 },
          );
          const refusedAt = performance.now();
          traceEvent("cron_silence_preparation_refused", {
            elapsedMs: roundedMs(refusedAt - startedAt),
            submissions: traceSubmissions(),
          });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, CRON_RECOVERY_RELEASE_MS);
          });
          blocker.release();
          traceEvent("capacity_wait_released", {
            elapsedMs: roundedMs(performance.now() - startedAt),
            waitMs: CRON_RECOVERY_RELEASE_MS,
          });
          const result = await next;
          expect(result.done).toBe(true);
          const elapsed = performance.now() - startedAt;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            idleTimeoutMs,
            firstEventTimeoutMs,
            cronSilenceTimeouts: onCronTimeout.mock.calls.length,
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            submissions: traceSubmissions(),
          });
          expect(onCronTimeout).not.toHaveBeenCalled();
          expect(elapsed).toBeLessThan(idleTimeoutMs);
          expect(counters.providerRequests).toBe(1);
          expect(counters.inlineProvider).toBeGreaterThanOrEqual(1);
          expect(counters.workerFailed).toBeGreaterThanOrEqual(1);
          expect(promptSubmissions.every((entry) => entry.timeoutMs === undefined)).toBe(true);
        } finally {
          blocker.release();
        }
      }, 90_000);

      it("O: an early-opening local stream with the creation-only watchdog recovers capacity on the worker", async () => {
        const { model, earlyStream } = await createLoopbackEarlyStreamFixture({
          requestInput: "watchdog-budget-loopback",
          stateKeyPrefix: "creation-only-proof",
        });
        const onCreationOnlyTimeout = vi.fn();
        const guarded = streamWithIdleTimeout(earlyStream, 300_000, onCreationOnlyTimeout, {
          scope: "creation-only",
        });
        resetCounters();
        beginScenario("O", { scope: "creation-only", firstEventTimeoutMs: 300_000 });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          const stream = await guarded(
            model,
            { messages: [] } as Parameters<typeof guarded>[1],
            {
              firstEventTimeoutMs: 300_000,
            } as unknown as Parameters<typeof guarded>[2],
          );
          const iterator = stream[Symbol.asyncIterator]();
          const next = iterator.next();
          await vi.waitFor(
            () => {
              expect(promptSubmissions.some((entry) => entry.outcome === "failed")).toBe(true);
            },
            { timeout: 10_000, interval: 10 },
          );
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 900);
          });
          blocker.release();
          const result = await next;
          expect(result.done).toBe(true);
          const elapsed = performance.now() - startedAt;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            firstEventTimeoutMs: 300_000,
            recoveryReleaseMs: 900,
            scope: "creation-only",
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            workerSuccess: counters.workerSuccess,
            submissions: traceSubmissions(),
          });
          expect(onCreationOnlyTimeout).not.toHaveBeenCalled();
          expect(counters.inlineProvider).toBe(0);
          expect(counters.workerSuccess).toBeGreaterThanOrEqual(1);
          expect(counters.providerRequests).toBe(1);
          expect(
            promptSubmissions.some((entry) => entry.timeoutMs !== undefined && entry.timeoutMs > 0),
          ).toBe(true);
        } finally {
          blocker.release();
        }
      }, 60_000);

      it("P: a scheduled cloud cron job enters sealed-history worker admission under saturation and completes a slow reply inside its job and silence limits", async () => {
        await seedLongSession(50_000, "prompt-worker-capacity");
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: `Capacity cron proof ${randomUUID()}`,
          agentId: "main",
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "main",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: {
            kind: "agentTurn",
            message: "cron-silence-loopback reply please",
            timeoutSeconds: 70,
            toolsAllow: [],
          },
        });
        beginScenario("P", {
          jobTimeoutMs: 70_000,
          idleTimeoutMs: 60_000,
          replyDelayMs: CRON_REPLY_DELAY_MS,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          expect(
            await fixture.client.request("cron.run", { id: job.id, mode: "force" }),
          ).toMatchObject({ enqueued: true });
          await vi.waitFor(
            () => {
              expect(
                promptSubmissions.some(
                  (entry) => entry.kind === "history" && entry.outcome === "failed",
                ),
              ).toBe(true);
            },
            { timeout: 15_000, interval: 10 },
          );
          const historyRefusedAt = performance.now();
          const budgetedHistoryCall = historyPreparationCalls.find(
            (entry) => !entry.summary && entry.workerSubmissions > 0,
          );
          expect(budgetedHistoryCall).toBeDefined();
          expect(budgetedHistoryCall!.capacityWaitBudgetMs).toBe(0);
          traceEvent("cron_history_budget", {
            capacityWaitBudgetMs: budgetedHistoryCall!.capacityWaitBudgetMs,
            workerSubmissions: budgetedHistoryCall!.workerSubmissions,
            unfingerprintedMessages: budgetedHistoryCall!.unfingerprintedMessages,
            historyRefusedAtMs: roundedMs(historyRefusedAt - startedAt),
            submissions: traceSubmissions(),
          });
          await vi.waitFor(
            () => {
              expect(cronSilenceReplyCount).toBeGreaterThanOrEqual(1);
            },
            { timeout: 80_000, interval: 250 },
          );
          let cronRun:
            | { status?: string; error?: string; runAtMs?: number; endedAtMs?: number }
            | undefined;
          await vi.waitFor(
            async () => {
              try {
                const runs = await fixture.client.request<{
                  entries: Array<{
                    status?: string;
                    error?: string;
                    runAtMs?: number;
                    endedAtMs?: number;
                  }>;
                }>("cron.runs", { id: job.id, limit: 1 });
                cronRun = runs.entries[0];
              } catch (error) {
                if (String(error).includes("busy")) {
                  return;
                }
                throw error;
              }
              expect(cronRun).toBeDefined();
              expect(cronRun?.error).toBeUndefined();
            },
            { timeout: 80_000, interval: 250 },
          );
          const elapsed = performance.now() - startedAt;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(elapsed),
            jobTimeoutMs: 70_000,
            idleTimeoutMs: 60_000,
            cronRunStatus: cronRun?.status,
            cronRunDurationMs:
              cronRun?.runAtMs !== undefined && cronRun.endedAtMs !== undefined
                ? roundedMs(cronRun.endedAtMs - cronRun.runAtMs)
                : undefined,
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            inlineHistory: counters.inlineHistory,
            workerFailed: counters.workerFailed,
            cronSilenceReplyMs: roundedMs(cronSilenceReplyAt - cronSilenceRequestAt),
            submissions: traceSubmissions(),
          });
          expect(cronSilenceReplyAt - startedAt).toBeLessThan(70_000);
          expect(cronSilenceReplyAt - cronSilenceRequestAt).toBeLessThan(60_000);
          expect(counters.providerRequests).toBe(1);
          expect(cronRun?.error).toBeUndefined();
          expect(promptSubmissions.filter((entry) => entry.timeoutMs !== undefined)).toHaveLength(
            0,
          );
        } finally {
          blocker.release();
          await fixture.client.request("cron.remove", { id: job.id });
        }
      }, 120_000);

      it("R: a scheduled cloud cron job with headroom retries sealed history on a worker using the forwarded job budget", async () => {
        await seedLongSession(
          50_000,
          "prompt-worker-capacity",
          ELIGIBLE_AGENT_ID,
          "agent:eligible:main",
        );
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: `Capacity cron headroom proof ${randomUUID()}`,
          agentId: ELIGIBLE_AGENT_ID,
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "main",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: {
            kind: "agentTurn",
            message: "Gateway worker capacity reply.",
            timeoutSeconds: 120,
            toolsAllow: [],
          },
        });
        beginScenario("R", { jobTimeoutMs: 120_000 });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          expect(
            await fixture.client.request("cron.run", { id: job.id, mode: "force" }),
          ).toMatchObject({ enqueued: true });
          await vi.waitFor(
            () => {
              expect(
                promptSubmissions.some(
                  (entry) => entry.kind === "history" && entry.outcome === "failed",
                ),
              ).toBe(true);
            },
            { timeout: 15_000, interval: 10 },
          );
          blocker.release();
          await vi.waitFor(
            () => {
              expect(
                historyPreparationCalls.some(
                  (entry) => !entry.summary && (entry.capacityWaitBudgetMs ?? 0) >= 1_000,
                ),
              ).toBe(true);
            },
            { timeout: 15_000, interval: 10 },
          );
          const budgetedHistoryCall = historyPreparationCalls.find(
            (entry) => !entry.summary && (entry.capacityWaitBudgetMs ?? 0) >= 1_000,
          );
          traceEvent("cron_history_headroom", {
            capacityWaitBudgetMs: budgetedHistoryCall!.capacityWaitBudgetMs,
            workerSubmissions: budgetedHistoryCall!.workerSubmissions,
            submissions: traceSubmissions(),
          });
          await vi.waitFor(
            async () => {
              try {
                const runs = await fixture.client.request<{
                  entries: Array<{ error?: string }>;
                }>("cron.runs", { id: job.id, limit: 1 });
                expect(runs.entries[0]).toBeDefined();
                expect(runs.entries[0]?.error).toBeUndefined();
              } catch (error) {
                if (String(error).includes("busy")) {
                  return;
                }
                throw error;
              }
            },
            { timeout: 30_000, interval: 250 },
          );
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(performance.now() - startedAt),
            jobTimeoutMs: 120_000,
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            inlineHistory: counters.inlineHistory,
            workerFailed: counters.workerFailed,
            workerSuccess: counters.workerSuccess,
            submissions: traceSubmissions(),
          });
          expect(counters.workerSuccess).toBeGreaterThanOrEqual(1);
          expect(counters.inlineHistory).toBe(0);
          expect(counters.providerRequests).toBe(1);
        } finally {
          blocker.release();
          await fixture.client.request("cron.remove", { id: job.id });
        }
      }, 60_000);

      it("S: a scheduled eligible provider call under full worker pressure is capped by the live scheduler deadline while the attempt clock has more time", async () => {
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: `Capacity scheduler cap proof ${randomUUID()}`,
          agentId: S_AGENT_ID,
          schedule: { kind: "every", everyMs: 86_400_000 },
          // Isolated transcript so earlier main-session jobs cannot spend the
          // 24 s job budget on optional history recovery before provider preparation.
          sessionTarget: "isolated",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: {
            kind: "agentTurn",
            message: "near-deadline-eligible scheduled provider reply please",
            timeoutSeconds: SCHEDULER_CAP_JOB_TIMEOUT_SECONDS,
            toolsAllow: [],
          },
        });
        const attemptDeadlinesBefore = new Set(ownerProbes.attemptDeadlines.keys());
        // Give this scenario an explicit 4 s operation-timeout allowance so the
        // scheduler's live deadline budget (not the default 2 s constant) is
        // provably the tighter cap regardless of warm-up speed.
        const schedulerCapWaitLimitMs = 4_000;
        const previousTimeoutsEnv = process.env.OPENCLAW_TIMEOUTS;
        process.env.OPENCLAW_TIMEOUTS = JSON.stringify({
          "agent.prompt-worker-capacity-wait": schedulerCapWaitLimitMs,
        });
        beginScenario("S", {
          jobTimeoutMs: SCHEDULER_CAP_JOB_TIMEOUT_SECONDS * 1_000,
          providerWatchdogMs: 20_000,
          replyDelayMs: ELIGIBLE_REPLY_DELAY_MS,
          capacityWaitLimitMs: schedulerCapWaitLimitMs,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          expect(
            await fixture.client.request("cron.run", { id: job.id, mode: "force" }),
          ).toMatchObject({ enqueued: true });
          await vi.waitFor(
            () => {
              expect(capacityWaitProbes.calls.some((call) => call.kind === "provider")).toBe(true);
            },
            { timeout: 15_000, interval: 10 },
          );
          const providerPreparation = capacityWaitProbes.calls.find(
            (call) => call.kind === "provider",
          )!;
          traceEvent("scheduler_provider_preparation", {
            waitMs: providerPreparation.waitMs,
            capacityWaitLimitMs: schedulerCapWaitLimitMs,
            jobRemainingMs: providerPreparation.jobRemainingMs,
            inlineProvider: counters.inlineProvider,
            submissions: traceSubmissions(),
          });
          expect(providerPreparation.waitMs).toBeGreaterThanOrEqual(0);
          expect(providerPreparation.waitMs).toBeLessThan(schedulerCapWaitLimitMs);
          expect(providerPreparation.jobRemainingMs).toBeDefined();
          expect(providerPreparation.jobRemainingMs).toBeLessThan(
            SCHEDULER_CAP_JOB_TIMEOUT_SECONDS * 1_000,
          );
          const schedulerDerivedBudget = Math.max(
            0,
            Math.min(schedulerCapWaitLimitMs, providerPreparation.jobRemainingMs! - 20_000 - 250),
          );
          expect(Math.abs(providerPreparation.waitMs - schedulerDerivedBudget)).toBeLessThanOrEqual(
            400,
          );
          await vi.waitFor(
            () => {
              expect(counters.providerRequests).toBeGreaterThanOrEqual(1);
            },
            { timeout: 15_000, interval: 10 },
          );
          traceEvent("provider_request_under_pressure", {
            elapsedMs: roundedMs(performance.now() - startedAt),
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
          });
          blocker.release();
          await vi.waitFor(
            () => {
              expect(lastEligibleProviderReplyAt).toBeGreaterThan(0);
            },
            { timeout: 30_000, interval: 100 },
          );
          const replyAt = performance.now();
          const replyWallMs = Date.now();
          let cronRun:
            | { status?: string; error?: string; runAtMs?: number; endedAtMs?: number }
            | undefined;
          await vi.waitFor(
            async () => {
              try {
                const runs = await fixture.client.request<{
                  entries: Array<{
                    status?: string;
                    error?: string;
                    runAtMs?: number;
                    endedAtMs?: number;
                  }>;
                }>("cron.runs", { id: job.id, limit: 1 });
                cronRun = runs.entries[0];
              } catch (error) {
                if (String(error).includes("busy")) {
                  return;
                }
                throw error;
              }
              expect(cronRun).toBeDefined();
              expect(cronRun?.error).toBeUndefined();
            },
            { timeout: 20_000, interval: 100 },
          );
          const attemptDeadline = [...ownerProbes.attemptDeadlines.entries()].findLast(
            ([runId]) => !attemptDeadlinesBefore.has(runId),
          )?.[1];
          expect(attemptDeadline).toBeDefined();
          const attemptDeadlineOffsetMs = attemptDeadline!.deadlineAtMs - scenarioStartedWallMs;
          const replyElapsedMs = replyAt - startedAt;
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(replyElapsedMs),
            jobTimeoutMs: SCHEDULER_CAP_JOB_TIMEOUT_SECONDS * 1_000,
            providerWatchdogMs: 20_000,
            attemptTimeoutMs: attemptDeadline!.timeoutMs,
            attemptDeadlineOffsetMs: roundedMs(attemptDeadlineOffsetMs),
            cronRunStatus: cronRun?.status,
            cronRunDurationMs:
              cronRun?.runAtMs !== undefined && cronRun?.endedAtMs !== undefined
                ? roundedMs(cronRun.endedAtMs - cronRun.runAtMs)
                : undefined,
            providerPreparationWaitMs: providerPreparation.waitMs,
            providerPreparationLimitMs: schedulerCapWaitLimitMs,
            providerPreparationJobRemainingMs: providerPreparation.jobRemainingMs,
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            submissions: traceSubmissions(),
          });
          expect(attemptDeadlineOffsetMs).toBeGreaterThan(
            SCHEDULER_CAP_JOB_TIMEOUT_SECONDS * 1_000,
          );
          expect(providerPreparation.jobRemainingMs).toBeLessThan(
            attemptDeadline!.timeoutMs ?? SCHEDULER_CAP_JOB_TIMEOUT_SECONDS * 1_000,
          );
          expect(replyWallMs).toBeLessThan(attemptDeadline!.deadlineAtMs);
          expect(replyElapsedMs).toBeLessThan(SCHEDULER_CAP_JOB_TIMEOUT_SECONDS * 1_000);
          expect(counters.providerRequests).toBe(1);
          expect(counters.inlineProvider).toBeGreaterThanOrEqual(1);
          expect(
            promptSubmissions.some(
              (entry) => entry.kind === "provider" && entry.outcome === "failed",
            ),
          ).toBe(true);
          expect(cronRun?.error).toBeUndefined();
        } finally {
          blocker.release();
          await fixture.client.request("cron.remove", { id: job.id });
          if (previousTimeoutsEnv === undefined) {
            delete process.env.OPENCLAW_TIMEOUTS;
          } else {
            process.env.OPENCLAW_TIMEOUTS = previousTimeoutsEnv;
          }
        }
      }, 60_000);

      it("T: an unlimited embedded attempt still bounds eligible provider recovery by the operation timeout and completes the near-deadline reply", async () => {
        await patchAgentTimeoutSeconds(0);
        const job = await fixture.client.request<{ id: string }>("cron.add", {
          name: `Capacity unlimited attempt proof ${randomUUID()}`,
          agentId: T_AGENT_ID,
          schedule: { kind: "every", everyMs: 86_400_000 },
          sessionTarget: "main",
          wakeMode: "now",
          delivery: { mode: "none" },
          payload: {
            kind: "agentTurn",
            message: "near-deadline-eligible unlimited attempt reply please",
            toolsAllow: [],
          },
        });
        const attemptDeadlinesBefore = new Set(ownerProbes.attemptDeadlines.keys());
        beginScenario("T", {
          attemptDeadline: "disabled",
          jobSafetyTimeoutMs: 3_600_000,
          providerWatchdogMs: 20_000,
          replyDelayMs: ELIGIBLE_REPLY_DELAY_MS,
        });
        const blocker = await startBudgetBlocker();
        try {
          const startedAt = performance.now();
          expect(
            await fixture.client.request("cron.run", { id: job.id, mode: "force" }),
          ).toMatchObject({ enqueued: true });
          await vi.waitFor(
            () => {
              expect(capacityWaitProbes.calls.some((call) => call.kind === "provider")).toBe(true);
            },
            { timeout: 15_000, interval: 10 },
          );
          const providerPreparation = capacityWaitProbes.calls.find(
            (call) => call.kind === "provider",
          )!;
          traceEvent("unlimited_attempt_provider_preparation", {
            waitMs: providerPreparation.waitMs,
            jobRemainingMs: providerPreparation.jobRemainingMs,
            submissions: traceSubmissions(),
          });
          expect(providerPreparation.waitMs).toBe(2_000);
          await vi.waitFor(
            () => {
              expect(counters.providerRequests).toBeGreaterThanOrEqual(1);
            },
            { timeout: 15_000, interval: 10 },
          );
          blocker.release();
          await vi.waitFor(
            () => {
              expect(lastEligibleProviderReplyAt).toBeGreaterThan(0);
            },
            { timeout: 30_000, interval: 100 },
          );
          const replyElapsedMs = performance.now() - startedAt;
          let cronRun:
            | { status?: string; error?: string; runAtMs?: number; endedAtMs?: number }
            | undefined;
          await vi.waitFor(
            async () => {
              try {
                const runs = await fixture.client.request<{
                  entries: Array<{
                    status?: string;
                    error?: string;
                    runAtMs?: number;
                    endedAtMs?: number;
                  }>;
                }>("cron.runs", { id: job.id, limit: 1 });
                cronRun = runs.entries[0];
              } catch (error) {
                if (String(error).includes("busy")) {
                  return;
                }
                throw error;
              }
              expect(cronRun).toBeDefined();
              expect(cronRun?.error).toBeUndefined();
            },
            { timeout: 20_000, interval: 100 },
          );
          const newAttemptDeadlines = [...ownerProbes.attemptDeadlines.keys()].filter(
            (runId) => !attemptDeadlinesBefore.has(runId),
          );
          traceEvent("chat_settled", {
            elapsedMs: roundedMs(replyElapsedMs),
            attemptDeadline: "disabled",
            providerWatchdogMs: 20_000,
            providerPreparationWaitMs: providerPreparation.waitMs,
            providerPreparationJobRemainingMs: providerPreparation.jobRemainingMs,
            cronRunStatus: cronRun?.status,
            cronRunDurationMs:
              cronRun?.runAtMs !== undefined && cronRun?.endedAtMs !== undefined
                ? roundedMs(cronRun.endedAtMs - cronRun.runAtMs)
                : undefined,
            providerRequests: counters.providerRequests,
            inlineProvider: counters.inlineProvider,
            workerFailed: counters.workerFailed,
            submissions: traceSubmissions(),
          });
          expect(newAttemptDeadlines).toHaveLength(0);
          expect(counters.providerRequests).toBe(1);
          expect(counters.inlineProvider).toBeGreaterThanOrEqual(1);
          expect(
            promptSubmissions.some(
              (entry) => entry.kind === "provider" && entry.outcome === "failed",
            ),
          ).toBe(true);
          expect(replyElapsedMs).toBeLessThan(30_000);
          expect(cronRun?.error).toBeUndefined();
        } finally {
          blocker.release();
          await fixture.client.request("cron.remove", { id: job.id });
          await patchAgentTimeoutSeconds(30);
        }
      }, 60_000);

      it("Q: the shipped Gateway Responses route shares one prompt-worker recovery allowance across both production encodings of a service-tier retry", async () => {
        const config = await fixture.client.request<{
          config: { models?: { providers?: Record<string, { baseUrl?: string }> } };
        }>("config.get", {});
        const loopbackBaseUrl = config.config?.models?.providers?.["mock-openai"]?.baseUrl;
        if (!loopbackBaseUrl) {
          throw new Error("Expected loopback provider baseUrl in the Gateway fixture");
        }
        const host = getAiTransportHost();
        const loopbackOrigin = new URL(loopbackBaseUrl).origin;
        const tierModelFetch: NonNullable<
          ReturnType<typeof getAiTransportHost>["buildModelFetch"]
        > = (model, timeoutMs, options) => {
          const baseFetch = host.buildModelFetch(model, timeoutMs, options) ?? globalThis.fetch;
          return ((input: RequestInfo | URL, init?: RequestInit) => {
            const raw =
              typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            if (raw.startsWith("https://api.openai.com/")) {
              const target = new URL(raw);
              const rewritten = `${loopbackOrigin}${target.pathname}${target.search}`;
              traceEvent("tier_model_fetch_rewrite", {
                provider: model.provider,
                path: target.pathname,
              });
              try {
                const body =
                  init?.body !== undefined
                    ? init.body
                    : input instanceof Request
                      ? input.body
                      : undefined;
                const forwardInit = {
                  method: init?.method ?? (input instanceof Request ? input.method : undefined),
                  headers: init?.headers ?? (input instanceof Request ? input.headers : undefined),
                  body: body ?? undefined,
                  signal: init?.signal ?? (input instanceof Request ? input.signal : undefined),
                  ...(body != null ? { duplex: "half" } : {}),
                } as RequestInit;
                return globalThis.fetch(rewritten, forwardInit).then(
                  (response) => {
                    traceEvent("tier_model_fetch_response", {
                      status: response.status,
                      ok: response.ok,
                    });
                    return response;
                  },
                  (error: unknown) => {
                    traceEvent("tier_model_fetch_error", {
                      message: error instanceof Error ? error.message : String(error),
                    });
                    throw error;
                  },
                );
              } catch (error) {
                traceEvent("tier_model_fetch_error", {
                  message: error instanceof Error ? error.message : String(error),
                });
                throw error;
              }
            }
            return baseFetch(input, init);
          }) as typeof fetch;
        };
        configureAiTransportHost({
          ...host,
          buildModelFetch: tierModelFetch,
        });
        const previousTimeoutsEnv = process.env.OPENCLAW_TIMEOUTS;
        try {
          process.env.OPENCLAW_TIMEOUTS = JSON.stringify({
            "agent.prompt-worker-capacity-wait": SERVICE_TIER_RECOVERY_WAIT_MS,
          });
          resetCounters();
          beginScenario("Q", {
            route: "gateway-http-responses",
            providerWatchdogMs: 20_000,
            replyDelayMs: 19_000,
            capacityWaitLimitMs: SERVICE_TIER_RECOVERY_WAIT_MS,
          });
          const blocker = await startBudgetBlocker();
          try {
            const startedAt = performance.now();
            const gatewayHttpOrigin = fixture.connection.url.replace(/^ws:/, "http:");
            const responsePromise = fetch(`${gatewayHttpOrigin}/v1/responses`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${fixture.connection.token}`,
                "x-openclaw-session-key": `agent:${TIER_AGENT_ID}:service-tier-${randomUUID()}`,
              },
              body: JSON.stringify({
                model: `openclaw/${TIER_AGENT_ID}`,
                stream: true,
                input: "service-tier-retry",
              }),
            }).then(async (res) => ({ status: res.status, text: await res.text() }));
            const settled = await Promise.race([
              responsePromise.then((result) => ({ early: true as const, result })),
              (async () => {
                await vi.waitFor(
                  () => {
                    expect(serviceTierRequests.length).toBeGreaterThanOrEqual(2);
                  },
                  { timeout: 15_000, interval: 10 },
                );
                return { early: false as const };
              })(),
            ]);
            if (settled.early) {
              traceEvent("tier_http_early_exit", {
                status: settled.result.status,
                bodyPreview: settled.result.text.slice(0, 300),
              });
              throw new Error(
                `Responses HTTP request finished early: ${settled.result.status} ${settled.result.text.slice(0, 300)}`,
              );
            }
            const providerPreparationCalls = capacityWaitProbes.calls.filter(
              (call) => call.kind === "provider",
            );
            traceEvent("tier_provider_preparation", {
              calls: providerPreparationCalls.map((call) => ({
                waitMs: call.waitMs,
                jobRemainingMs: call.jobRemainingMs,
              })),
              serviceTierRequests,
              submissions: traceSubmissions(),
            });
            expect(providerPreparationCalls).toHaveLength(2);
            expect(providerPreparationCalls[0]!.waitMs).toBeGreaterThan(0);
            expect(providerPreparationCalls[0]!.waitMs).toBeLessThanOrEqual(
              SERVICE_TIER_RECOVERY_WAIT_MS,
            );
            expect(providerPreparationCalls[1]!.waitMs).toBeLessThan(
              providerPreparationCalls[0]!.waitMs,
            );
            blocker.release();
            const response = await responsePromise;
            const parsed = readResponsesHttpSse(response.text);
            const elapsed = performance.now() - startedAt;
            traceEvent("chat_settled", {
              elapsedMs: roundedMs(elapsed),
              providerWatchdogMs: 20_000,
              replyDelayMs: 19_000,
              status: response.status,
              completed: parsed.completed,
              replyChars: parsed.outputText.length,
              serviceTierRequests,
              serviceTierProviderRequests: serviceTierRequests.length,
              inlineProvider: counters.inlineProvider,
              workerFailed: counters.workerFailed,
              submissions: traceSubmissions(),
            });
            expect(response.status).toBe(200);
            expect(parsed.completed).toBe(true);
            expect(parsed.outputText).toBe("Service-tier recovery loopback reply.");
            expect(serviceTierRequests.map((entry) => entry.tier)).toEqual(["priority", "default"]);
            expect(
              serviceTierRequests.every(
                (entry) => entry.stream === true && entry.model === TIER_MODEL_ID,
              ),
            ).toBe(true);
            const tierProviderSubmissions = promptSubmissions.filter(
              (entry) => entry.kind === "provider",
            );
            expect(tierProviderSubmissions).toHaveLength(2);
            expect(tierProviderSubmissions.every((entry) => entry.outcome === "failed")).toBe(true);
            expect(serviceTierRequests).toHaveLength(2);
            expect(counters.inlineProvider).toBeGreaterThanOrEqual(2);
            expect(elapsed).toBeLessThan(28_000);
          } finally {
            blocker.release();
          }
        } finally {
          configureAiTransportHost(host);
          if (previousTimeoutsEnv === undefined) {
            delete process.env.OPENCLAW_TIMEOUTS;
          } else {
            process.env.OPENCLAW_TIMEOUTS = previousTimeoutsEnv;
          }
        }
      }, 60_000);
    });
  }
});
