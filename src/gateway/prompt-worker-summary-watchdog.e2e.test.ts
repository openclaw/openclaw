import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type {
  PromptPreparationResult,
  PromptPreparationTask,
} from "../agents/embedded-agent-runner/provider-prompt-state.js";
import { CHECKPOINT_INSTRUCTION_MARKER } from "../agents/sessions/compaction/checkpoint.js";
import { resolveSessionStorePathCore } from "../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  upsertSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { SESSION_TOTAL_TOKENS_VERSION } from "../config/sessions/types.js";
import {
  DEFAULT_WORKER_PENDING_BYTES,
  getWorkerComputeCapacity,
} from "../infra/worker-task-capacity.js";
import { sampleWorkerPoolAdmission } from "../infra/worker-task-pool-registry.js";
import { WorkerTaskPool } from "../infra/worker-task-pool.js";
import { resolveGlobalSingleton } from "../shared/global-singleton.js";
import { createChatFixture, sendChatAndWait } from "./gateway-chat-fixture.test-support.js";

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

type WorkerTaskDiagnostic = { outcome?: "ok" | "failed"; worker?: string };

const traceFile = process.env.OPENCLAW_E2E_SUMMARY_TRACE_FILE;
const rounds = Math.max(1, Number.parseInt(process.env.OPENCLAW_E2E_SUMMARY_ROUNDS ?? "3", 10));
const sessionKey = "agent:main:main";

let fixture: ReturnType<typeof createChatFixture>;
let activeScenario = false;
let scenarioStartedAt = 0;
let summaryRequests = 0;
let summaryStartedAt = 0;
const summaryReplyDurations: number[] = [];
let providerRequests = 0;
let inlineHistory = 0;
let inlineProvider = 0;
let workerFailed = 0;
const promptSubmissions: Array<{ kind: "history" | "provider"; timeoutMs?: number; tMs: number }> =
  [];
const workerTaskEvents: WorkerTaskDiagnostic[] = [];
const taskEventWaiters = new Set<() => void>();

function roundedMs(value: number): number {
  return Math.round(value * 10) / 10;
}

function traceEvent(event: string, data: Record<string, unknown> = {}) {
  if (!traceFile || !activeScenario) {
    return;
  }
  appendFileSync(
    traceFile,
    `${JSON.stringify({
      scenario: "I",
      event,
      tMs: roundedMs(performance.now() - scenarioStartedAt),
      ...data,
    })}\n`,
  );
}

function waitForWorkerTask(predicate: (event: WorkerTaskDiagnostic) => boolean) {
  const existing = workerTaskEvents.find(predicate);
  if (existing) {
    return Promise.resolve(existing);
  }
  return new Promise((resolve) => {
    const check = () => {
      const match = workerTaskEvents.find(predicate);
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

async function seedLongSession(totalTokens: number) {
  const now = Date.now();
  const scope = {
    agentId: "main",
    sessionId: randomUUID(),
    sessionKey,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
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
        model: "prompt-worker-summary-watchdog-fixture",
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

describe("gateway warm request-boundary summary watchdog", () => {
  beforeAll(async () => {
    if (traceFile) {
      mkdirSync(dirname(traceFile), { recursive: true });
    }
    await import("../agents/embedded-agent-runner/provider-prompt-state.js");
    const pool = promptHashPool();
    const runPromptTask = pool.run.bind(pool);
    pool.run = (input, options) => {
      const submission = {
        kind: typeof input === "function" ? ("provider" as const) : ("history" as const),
        timeoutMs: options.timeoutMs,
        tMs: roundedMs(performance.now() - scenarioStartedAt),
      };
      promptSubmissions.push(submission);
      traceEvent("worker_submission", {
        kind: submission.kind,
        inputBytes: options.inputBytes,
        timeoutMs: submission.timeoutMs,
      });
      return runPromptTask(input, options);
    };
    const { prepareProviderPrompt } =
      await import("../agents/embedded-agent-runner/provider-prompt-serialization.js");
    const { fingerprintMessage } =
      await import("../agents/embedded-agent-runner/prompt-cache-history.js");
    const providerSpy = vi.mocked(prepareProviderPrompt);
    const historySpy = vi.mocked(fingerprintMessage);
    const realProvider = providerSpy.getMockImplementation() ?? prepareProviderPrompt;
    const realHistory = historySpy.getMockImplementation() ?? fingerprintMessage;
    providerSpy.mockImplementation((...args) => {
      inlineProvider++;
      traceEvent("inline_provider_preparation", { count: inlineProvider });
      return realProvider(...args);
    });
    historySpy.mockImplementation((...args) => {
      const stack = new Error().stack ?? "";
      if (stack.includes("preparePromptCacheHistory")) {
        inlineHistory++;
        traceEvent("inline_history_preparation", { count: inlineHistory });
      }
      return realHistory(...args);
    });
    const taskChannel = channel("openclaw.worker.task");
    const onTaskEvent = (message: unknown) => {
      const event = message as WorkerTaskDiagnostic;
      if (!event.worker?.includes("provider-prompt-state")) {
        return;
      }
      workerTaskEvents.push(event);
      if (event.outcome === "failed") {
        workerFailed++;
      }
      traceEvent("worker_task", { outcome: event.outcome });
      for (const check of taskEventWaiters) {
        check();
      }
    };
    taskChannel.subscribe(onTaskEvent);
    afterAll(() => taskChannel.unsubscribe(onTaskEvent));

    fixture = createChatFixture("prompt-worker-summary-watchdog", {
      configure: (cfg) => ({
        ...cfg,
        agents: {
          ...cfg.agents,
          defaults: {
            ...cfg.agents?.defaults,
            timeoutSeconds: 900,
            compaction: {
              timeoutSeconds: 1,
              keepRecentTokens: 1,
              memoryFlush: { enabled: false },
            },
          },
        },
        tools: { profile: "minimal" },
      }),
      respond: async (body) => {
        providerRequests++;
        if (body.includes(CHECKPOINT_INSTRUCTION_MARKER)) {
          summaryRequests++;
          summaryStartedAt = performance.now();
          traceEvent("summary_provider_request", {
            count: summaryRequests,
            replyDelayMs: 400,
          });
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 400);
          });
          const replyMs = roundedMs(performance.now() - summaryStartedAt);
          summaryReplyDurations.push(replyMs);
          traceEvent("summary_provider_reply", {
            count: summaryRequests,
            replyMs,
          });
          return "Compacted session checkpoint summary.";
        }
        traceEvent("provider_request", { count: providerRequests });
        return "Gateway summary watchdog reply.";
      },
    });
    await fixture.start();
  }, 240_000);

  afterAll(async () => {
    await fixture?.close();
    vi.restoreAllMocks();
  });

  for (let round = 1; round <= rounds; round += 1) {
    it(`round ${round}: warm summary completes inside its one-second watchdog under saturation`, async () => {
      await seedLongSession(110_000);
      summaryRequests = 0;
      summaryReplyDurations.length = 0;
      providerRequests = 0;
      inlineHistory = 0;
      inlineProvider = 0;
      workerFailed = 0;
      promptSubmissions.length = 0;
      workerTaskEvents.length = 0;
      activeScenario = true;
      scenarioStartedAt = performance.now();
      traceEvent("scenario_start", {
        timeoutSeconds: 30,
        compactionTimeoutSeconds: 1,
        summaryReplyDelayMs: 400,
      });
      const capacity = getWorkerComputeCapacity();
      await vi.waitFor(
        () => {
          expect(capacity.getSnapshot().pendingBytes).toBe(0);
        },
        { timeout: 10_000 },
      );
      expect(capacity.admit(DEFAULT_WORKER_PENDING_BYTES)).toBe(true);
      try {
        const startedAt = performance.now();
        const pending = sendChatAndWait(
          fixture.client,
          sessionKey,
          "Answer after maintenance.",
          120_000,
        );
        await waitForWorkerTask((event) => event.outcome === "failed");
        const refusedAt = performance.now();
        traceEvent("summary_history_refused", {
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
          refusalToSettledMs: roundedMs(performance.now() - refusedAt),
          providerRequests,
          summaryRequests,
          inlineHistory,
          inlineProvider,
          workerFailed,
          promptAdmission: sampleWorkerPoolAdmission().find(
            (item) => item.kind === "providerPromptState",
          ),
          submissions: promptSubmissions.map((entry) => ({
            kind: entry.kind,
            timeoutMs: entry.timeoutMs,
            tMs: entry.tMs,
          })),
        });
        expect(summaryRequests).toBeGreaterThanOrEqual(1);
        expect(providerRequests).toBeGreaterThanOrEqual(summaryRequests + 1);
        expect(inlineHistory).toBeGreaterThanOrEqual(1);
        expect(summaryReplyDurations).toHaveLength(summaryRequests);
        for (const replyMs of summaryReplyDurations) {
          expect(replyMs).toBeLessThan(1_000);
        }
        const historySubmissions = promptSubmissions.filter((entry) => entry.kind === "history");
        expect(historySubmissions.length).toBeGreaterThanOrEqual(1);
        expect(historySubmissions[0]!.timeoutMs).toBeUndefined();
      } finally {
        capacity.finish(DEFAULT_WORKER_PENDING_BYTES);
        activeScenario = false;
      }
    }, 90_000);
  }
});
