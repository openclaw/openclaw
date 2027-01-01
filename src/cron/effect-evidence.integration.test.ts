import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installPrivateUpdateHandoffStore } from "../../test/helpers/private-update-handoff-store.js";
import { makeTextToolResult } from "../../test/helpers/text-tool-result.js";
import { disposeAllSessionMcpRuntimes } from "../agents/agent-bundle-mcp-manager-api.js";
import { bindSessionMcpRuntimeTestScheduler } from "../agents/agent-bundle-mcp-manager.test-support.js";
import { clearRuntimeAuthProfileStoreSnapshots } from "../agents/auth-profiles/runtime-snapshots.js";
import { persistAuthProfileBatch } from "../agents/auth-profiles/upsert-with-lock.js";
import type {
  EmbeddedRunAttemptParams,
  EmbeddedRunAttemptResult,
} from "../agents/embedded-agent-runner/run/types.js";
import { bindHarnessSettledTurnCallback } from "../agents/harness/host-source-authority.js";
import { resetPreparedModelRuntimeSnapshotsForTest } from "../agents/prepared-model-runtime.test-support.js";
import { makeAssistantMessageFixture } from "../agents/test-helpers/assistant-message-fixtures.js";
import { makeEmbeddedRunnerAttempt } from "../agents/test-helpers/embedded-agent-runner-e2e-fixtures.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import "../llm/ai-transport-host.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { resetSessionControllerStateForTest } from "../sessions/session-lifecycle-admission.test-support.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  apiKeyProfile,
  loopbackModelRuntime,
  loopbackProviderConfig,
} from "./cross-provider-fallback.test-support.js";
import { runCronIsolatedAgentTurn } from "./isolated-agent/run.js";
import { TEST_SCHEDULED_OCCURRENCE } from "./scheduled-occurrence.test-support.js";
import { cronTestDeps, cronTestInput } from "./service.fixture-builders.test-support.js";
import { createCronServiceWithStateForTest } from "./service.test-harness.js";
import { onTimer } from "./service/timer.test-support.js";

const DEADLINE_SECONDS = 1_234;

const attemptBackend = vi.hoisted(() => ({
  run: undefined as
    | ((attempt: EmbeddedRunAttemptParams) => Promise<EmbeddedRunAttemptResult>)
    | undefined,
}));
vi.mock("../agents/embedded-agent-runner/run/backend.js", async (original) => ({
  ...(await original<typeof import("../agents/embedded-agent-runner/run/backend.js")>()),
  runEmbeddedAttemptWithBackend: (attempt: EmbeddedRunAttemptParams) =>
    attemptBackend.run!(attempt),
}));

await import("./isolated-agent/run-embedded.runtime.js");

beforeEach(bindSessionMcpRuntimeTestScheduler);
afterEach(async () => {
  await disposeAllSessionMcpRuntimes();
  await resetPreparedModelRuntimeSnapshotsForTest();
  clearRuntimeAuthProfileStoreSnapshots();
  resetSessionControllerStateForTest();
  resetPluginRuntimeStateForTest();
  vi.restoreAllMocks();
});

type ToolCase = { name: string; args?: Record<string, unknown>; fate?: "refused" | "unreported" };
const write: ToolCase = { name: "write" };
const read: ToolCase = { name: "read" };

it.each<{ after: string; ending: string; tool?: ToolCase; runs: number }>([
  { after: "a write", ending: "deadline, result discarded", tool: write, runs: 1 },
  {
    after: "a sent message",
    ending: "deadline, result discarded",
    tool: { name: "message", args: { action: "send" } },
    runs: 1,
  },
  {
    after: "reading messages",
    ending: "deadline, result discarded",
    tool: { name: "message", args: { action: "read" } },
    runs: 2,
  },
  {
    after: "a model change",
    ending: "deadline, result discarded",
    tool: { name: "session_status", args: { model: "other" } },
    runs: 1,
  },
  {
    after: "a refused write",
    ending: "deadline, result discarded",
    tool: { name: "write", fate: "refused" },
    runs: 2,
  },
  {
    after: "a tool nobody classified",
    ending: "deadline, result discarded",
    tool: { name: "read", fate: "unreported" },
    runs: 1,
  },
  { after: "a write", ending: "deadline, result returned", tool: write, runs: 1 },
  {
    after: "a write whose result never came",
    ending: "deadline, result returned",
    tool: { name: "write", fate: "unreported" },
    runs: 1,
  },
  { after: "a write", ending: "overload, retried in the run", tool: write, runs: 1 },
  { after: "a read", ending: "overload, retried in the run", tool: read, runs: 2 },
  { after: "no tool", ending: "overload", runs: 2 },
])(
  "runs a scheduled job $runs time(s) after $after and $ending",
  async ({ ending, tool: firstTool, runs: expected }) => {
    await withOpenClawTestState(
      { label: "cron-effect-evidence", env: { OPENAI_API_KEY: undefined } },
      async (state) => {
        installPrivateUpdateHandoffStore(state.root);
        let runs = 0;
        let attempts = 0;
        let reachDeadline: (() => void) | undefined;
        const setTimer = globalThis.setTimeout;
        vi.spyOn(globalThis, "setTimeout").mockImplementation(((
          run: () => void,
          delayMs?: number,
        ) => {
          if (delayMs === DEADLINE_SECONDS * 1_000) {
            reachDeadline ??= run;
          }
          return setTimer(run, delayMs);
        }) as typeof setTimeout);
        const atDeadline = ending.startsWith("deadline");
        const retriedInRun = ending === "overload, retried in the run";
        attemptBackend.run = async (attempt) => {
          attempts += 1;
          const tool = attempts === 1 ? firstTool : undefined;
          attempt.onExecutionPhase?.({ phase: "model_call_started" });
          if (tool) {
            const toolCallId = "call-1";
            attempt.onExecutionPhase?.({
              phase: "tool_execution_started",
              tool: tool.name,
              toolCallId,
            });
            if (tool.fate !== "unreported") {
              attempt.observeToolTerminal?.({
                toolCallId,
                toolName: tool.name,
                arguments: tool.args,
                executionStarted: tool.fate !== "refused",
                outcome: tool.fate === "refused" ? "failure" : "success",
              });
            }
          }
          const wrote = tool === write;
          const settled = makeEmbeddedRunnerAttempt({
            sessionIdUsed: attempt.sessionId,
            terminal: atDeadline
              ? { kind: "timeout", phase: "prompt", source: "runtime" }
              : {
                  kind: "failed",
                  source: "prompt",
                  error: Object.assign(new Error("Selected model is at capacity."), {
                    status: 503,
                    code: "OVERLOADED",
                    headers: { "retry-after-ms": "1" },
                  }),
                },
            providerRetryMaxRetries: retriedInRun ? 1 : 0,
            messagesSnapshot: tool
              ? [
                  { role: "user", content: attempt.prompt, timestamp: 1 },
                  makeAssistantMessageFixture({
                    stopReason: "toolUse",
                    content: [{ type: "toolCall", id: "call-1", name: tool.name, arguments: {} }],
                  }),
                  makeTextToolResult("call-1", tool.name, "done", false, 2),
                ]
              : [],
            itemLifecycle: {
              startedCount: tool ? 1 : 0,
              completedCount: tool ? 1 : 0,
              activeCount: 0,
            },
            toolMetas: tool
              ? [{ toolName: tool.name, toolCallId: "call-1", replaySafe: !wrote }]
              : [],
            replayMetadata: { hadPotentialSideEffects: wrote, replaySafe: !wrote },
          });
          if (atDeadline) {
            const fire = reachDeadline;
            reachDeadline = undefined;
            fire?.();
            expect(attempt.abortSignal?.aborted).toBe(true);
            if (ending === "deadline, result discarded") {
              await bindHarnessSettledTurnCallback(
                attempt.onSettledTurn,
                () => {},
                attempt.abortSignal,
              )?.(settled, async () => ({ source: "unavailable" }));
            }
          }
          return settled;
        };
        const cfg: OpenClawConfig = {
          plugins: { slots: { memory: "none" } },
          skills: { load: { watch: false } },
          auth: { profiles: { "openai:main": { provider: "openai", mode: "api_key" } } },
          agents: {
            entries: { main: { agentDir: state.agentDir(), workspace: state.workspaceDir } },
            defaults: {
              model: { primary: "openai/gpt-4.1" },
              models: { "openai/gpt-4.1": loopbackModelRuntime },
            },
          },
          models: {
            mode: "replace",
            providers: {
              openai: loopbackProviderConfig("http://127.0.0.1:9/v1"),
            },
          },
        };
        await persistAuthProfileBatch({ profiles: [apiKeyProfile("openai:main", "key-main")] });
        await state.writeConfig(cfg);
        setRuntimeConfigSnapshot(cfg);
        let offset = 0;
        const { cron, state: cronState } = createCronServiceWithStateForTest(
          cronTestDeps({
            storePath: state.path("cron", "jobs.json"),
            nowMs: () => Date.now() + offset,
            runIsolatedAgentJob: async ({ job, message, ...params }) => {
              runs += 1;
              attempts = 0;
              return await runCronIsolatedAgentTurn({
                ...params,
                occurrence: TEST_SCHEDULED_OCCURRENCE,
                cfg,
                deps: {},
                job,
                message,
                sessionKey: `cron:${job.id}`,
                lane: "cron",
              });
            },
          }),
        );
        try {
          await cron.start();
          const job = await cron.add(
            cronTestInput({
              deleteAfterRun: false,
              schedule: { kind: "at", at: new Date(Date.now() + 1_000).toISOString() },
              wakeMode: "now",
              payload: {
                kind: "agentTurn",
                message: "Append one line.",
                timeoutSeconds: DEADLINE_SECONDS,
              },
              delivery: { mode: "none" },
              failureAlert: false,
            }),
          );
          offset = 1_000;
          await onTimer(cronState);
          await vi.waitFor(
            () =>
              expect(cron.getJob(job.id)?.state.lastErrorReason).toBe(
                atDeadline ? "timeout" : "overloaded",
              ),
            20_000,
          );
          expect({ runs, attempts }).toEqual({ runs: 1, attempts: retriedInRun ? 2 : 1 });
          const retries = expected === 2;
          expect(cron.getJob(job.id)?.enabled).toBe(retries);
          offset += 31_000;
          await onTimer(cronState);
          await vi.waitFor(
            () => expect(cron.getJob(job.id)?.state.consecutiveErrors).toBe(expected),
            20_000,
          );
          expect(runs).toBe(expected);
        } finally {
          cron.stop();
          await cron.waitForIdle();
        }
      },
    );
  },
);
