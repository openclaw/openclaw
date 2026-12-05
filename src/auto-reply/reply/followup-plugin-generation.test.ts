// Preserve module setup before modules that consume it.
// oxfmt-ignore
import { usePreparedModelRuntimeHarness } from "../../agents/prepared-model-runtime.test-harness.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  getPreparedModelRuntimeBorrowedSnapshot,
  getPreparedModelRuntimePluginGeneration,
} from "../../agents/prepared-model-runtime-generation-scope.js";
import { refreshPreparedModelRuntimeSnapshots } from "../../agents/prepared-model-runtime.js";
import {
  clearRuntimeConfigSnapshot,
  createRuntimeConfigReader,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import type { FollowupExecutionResult } from "./followup-turn-execution.js";
import { enqueueFollowupRun, type FollowupRun } from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";

const fixture = usePreparedModelRuntimeHarness(
  { label: "followup-plugin-generation" },
  clearRuntimeConfigSnapshot,
);

const state = vi.hoisted(() => ({
  execute: vi.fn<typeof import("./followup-turn-execution.js").executeFollowupTurn>(),
}));

vi.mock("./agent-runner-memory.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-memory.js")>()),
  runMemoryFlushIfNeeded: vi.fn(),
  runSessionCompactionIfNeeded: vi.fn(
    async (params: { sessionEntry?: unknown }) => params.sessionEntry,
  ),
}));
vi.mock("./agent-runner-result-accounting.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./agent-runner-result-accounting.js")>()),
  accountFollowupTurn: vi.fn(async () => undefined),
}));
vi.mock("./followup-delivery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./followup-delivery.js")>()),
  deliverFollowupDecision: vi.fn(async () => ({ kind: "completed", payloads: [] })),
  resolveFollowupDeliveryDecision: vi.fn(async () => ({ kind: "suppress", reason: "silent" })),
}));
// mock-isolation: The turn body stands in for the model run; admission runs for real.
vi.mock("./followup-turn-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./followup-turn-execution.js")>()),
  executeFollowupTurn: state.execute,
}));

const { createFollowupRunner } = await import("./followup-runner.js");

const MODEL = "anthropic/claude-haiku-5-5";
const ALPHA: OpenClawConfig = { agents: { defaults: { models: { [MODEL]: { alias: "alpha" } } } } };
// BETA also denies sends, so the turn's admission-derived send policy shows which config it read.
const BETA: OpenClawConfig = {
  agents: { defaults: { models: { [MODEL]: { alias: "beta" } } } },
  session: { sendPolicy: { default: "deny" } },
};
const aliasOf = (config: OpenClawConfig | undefined) =>
  config?.agents?.defaults?.models?.[MODEL]?.alias;

type Seen = {
  generation?: ReturnType<typeof getPreparedModelRuntimePluginGeneration>;
  generationAlias?: string;
  turnAlias?: string;
  runAlias?: string;
  sendPolicy?: string;
};

async function publish(config: OpenClawConfig) {
  setRuntimeConfigSnapshot(config, config);
  await refreshPreparedModelRuntimeSnapshots(config, {
    gatewayLifecycle: true,
    catalogMode: "static",
  });
}

let sequence = 0;
const activeKeys = new Set<string>();

/** Queues input the way reply dispatch does: its config follows the live one via a reader. */
function queueOn(config: OpenClawConfig, readAdmissionConfig = createRuntimeConfigReader(config)) {
  const sessionKey = `agent:main:followup-generation-${(sequence += 1)}`;
  const queued: FollowupRun = createQueueTestRun({ prompt: "queued prompt" });
  Object.assign(queued.run, {
    agentId: "main",
    agentDir: fixture.state.agentDir("main"),
    sessionId: `${sessionKey}-session`,
    sessionKey,
    provider: "anthropic",
    model: "claude-haiku-5-5",
    config,
  });
  queued.readAdmissionConfig = readAdmissionConfig;
  return queued;
}

/** Drains one item; with onFailure, a runner rejection is recorded instead of failing the test. */
async function drain(queued: FollowupRun, onFailure?: (error: unknown) => void): Promise<Seen> {
  const sessionKey = queued.run.sessionKey!;
  activeKeys.add(sessionKey);
  let seen: Seen = {};
  state.execute.mockImplementationOnce(async ({ turn }) => {
    const generation = getPreparedModelRuntimePluginGeneration();
    seen = {
      generation,
      generationAlias: aliasOf(
        generation ? getPreparedModelRuntimeBorrowedSnapshot(generation)?.config : undefined,
      ),
      turnAlias: aliasOf(turn.config),
      runAlias: aliasOf(turn.queued.run.config),
      sendPolicy: turn.sendPolicy,
    };
    return settledExecution();
  });
  const completed = createDeferred();
  const runner = createFollowupRunner({ typingMode: "never", defaultModel: MODEL });
  expect(
    enqueueFollowupRun(
      sessionKey,
      queued,
      { mode: "followup", debounceMs: 0 },
      "none",
      async (run) => {
        try {
          await runner(run);
          completed.resolve();
        } catch (error) {
          if (onFailure) {
            onFailure(error);
            completed.resolve();
          } else {
            completed.reject(error);
          }
          throw error;
        }
      },
    ),
  ).toBe(true);
  await completed.promise;
  return seen;
}

function settledExecution(): FollowupExecutionResult {
  return {
    commentaryPayloadsEnabled: false,
    execution: {
      runId: "followup-run",
      outcome: {
        kind: "settled",
        status: "ok",
        result: { payloads: [], meta: { durationMs: 0 } },
        resolved: { provider: "anthropic", model: "claude-haiku-5-5" },
        fallback: { exhausted: false, attempts: [] },
        autoCompactionCount: 0,
      },
    },
    runStartedAt: 1,
    sessionCtx: {},
    pendingToolTasks: new Set(),
    progress: { drain: vi.fn(async () => {}) },
  };
}

beforeEach(() => {
  fixture.mocks.configuredAgentIds = ["main"];
  fixture.mocks.configuredAgentIdsError = undefined;
  state.execute.mockReset();
});

afterEach(async () => {
  for (const key of activeKeys) {
    const operation = getSessionControllerOperation(key);
    operation?.complete();
    await operation?.ownerSettlement;
  }
  activeKeys.clear();
});

it("admits and runs input queued across a reload inside generation B with config B", async () => {
  // Unbound, a queued Claude CLI turn ran with no plugin generation and lost its model aliases.
  await publish(ALPHA);
  const queued = queueOn(ALPHA);
  await publish(BETA);
  const seen = await drain(queued);
  expect(seen.generation).toBeDefined();
  expect(seen.generationAlias).toBe("beta");
  // Admission read config, send policy and the run inside that same publication.
  expect(seen.turnAlias).toBe("beta");
  expect(seen.runAlias).toBe("beta");
  expect(seen.sendPolicy).toBe("deny");
});

it("fails queued input before any model work when publication fails, without retrying it in place", async () => {
  await publish(ALPHA);
  const queued = queueOn(ALPHA);
  fixture.mocks.configuredAgentIdsError = new Error("publication failed");
  await expect(publish(BETA)).rejects.toThrow("publication failed");
  const failures: unknown[] = [];
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await drain(queued, (error) => failures.push(error));
    // Past the drain's 250 ms pre-execution retry yield: a retained item would have rerun.
    await vi.advanceTimersByTimeAsync(1_000);
  } finally {
    vi.useRealTimers();
  }
  expect(failures).toHaveLength(1);
  // Never on a stale or missing generation.
  expect(state.execute).not.toHaveBeenCalled();
  // The failed item's recorder was never used; later input must not inherit it.
  state.execute.mockReset();
  fixture.mocks.configuredAgentIdsError = undefined;
  await publish(BETA);
  const seen = await drain(queueOn(BETA));
  expect(seen.generationAlias).toBe("beta");
  expect(seen.turnAlias).toBe("beta");
});

it("leaves scoped configs unbound and on their own config", async () => {
  // A reply configOverride never follows the live config, so a reload must not replace it.
  await publish(ALPHA);
  const scoped: OpenClawConfig = { ...ALPHA, messages: { ackReaction: "👀" } };
  const queued = queueOn(scoped, () => scoped);
  await publish(BETA);
  const seen = await drain(queued);
  expect(seen.generation).toBeUndefined();
  expect(seen.turnAlias).toBe("alpha");
  expect(seen.sendPolicy).toBe("allow");
});

it("leaves input unbound when no Gateway runtime config is published", async () => {
  const queued = queueOn(ALPHA, () => ALPHA);
  const seen = await drain(queued);
  expect(seen.generation).toBeUndefined();
  expect(seen.turnAlias).toBe("alpha");
});
