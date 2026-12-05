import { afterEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { BLOCKED_TOOL_CALL_ABORT_FLOOR_MS as WORK_GRACE_MS } from "../../logging/diagnostic-run-activity.js";
import { withTestRunAdmission } from "../admitted-run-context.test-support.js";
import { buildPreparedCliRunContext } from "../cli-runner.test-helpers.js";
import { hasModelFallbackStop } from "../failover-error.js";
import { runWithModelFallback } from "../model-fallback-runner.js";
import { waitUntilAborted } from "./execute-plugin.test-support.js";
import { executePreparedCliRun } from "./execute.js";

const NO_OUTPUT_MS = 1_000;
const RUN_TIMEOUT_MS = 60_000;
const TOOL = {
  type: "assistant",
  message: {
    role: "assistant",
    content: [{ type: "tool_use", id: "tool", name: "Bash", input: { command: "true" } }],
  },
};
async function execute(context: ReturnType<typeof buildPreparedCliRunContext>) {
  return await withTestRunAdmission(context.params, async (admitted) => {
    context.params.admittedRunContext = admitted;
    return await executePreparedCliRun(context);
  });
}

afterEach(() => {
  vi.useRealTimers();
});

it.each([
  { mode: "no-output", startsTool: true, stopsFallback: true },
  { mode: "no-output", startsTool: false, stopsFallback: false },
  // An idle turn always reaches the no-output watchdog first: it stays below the run deadline.
  { mode: "overall", startsTool: true, stopsFallback: true },
] as const)(
  "$mode timeout, tool started: $startsTool -> fallback stopped: $stopsFallback",
  async ({ mode, startsTool, stopsFallback }) => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    });
    const noOutputMs = mode === "overall" ? 3_600_000 : NO_OUTPUT_MS;
    const started = createDeferred();
    const context = buildPreparedCliRunContext({
      runId: `timeout-${mode}-${startsTool}`,
      model: "fixture-model",
      config: { plugins: { enabled: false } },
      // The other deadline stays out of reach, so only the one under test fires.
      timeoutMs: mode === "overall" ? RUN_TIMEOUT_MS : 3_600_000,
      backend: {
        command: process.execPath,
        sessionMode: "none",
        reliability: {
          watchdog: {
            fresh: { minMs: noOutputMs, maxMs: noOutputMs },
          },
        },
      },
    });
    context.backendResolved.bundleMcp = false;
    context.executionTarget = {
      kind: "plugin",
      async *execute(execution) {
        if (startsTool) {
          // The tool never answers, as when the CLI hangs inside a long exec call.
          yield TOOL;
        }
        started.resolve();
        await waitUntilAborted(execution);
      },
    };
    const run = execute(context).catch((error: unknown) => error);
    await started.promise;
    await vi.advanceTimersByTimeAsync(WORK_GRACE_MS + RUN_TIMEOUT_MS);
    const failure = await run;
    expect(failure).toMatchObject({ name: "FailoverError", cliTimeout: { mode } });
    // Another model would get the same prompt and run the task, and its tools, again (#203465).
    expect(hasModelFallbackStop(failure)).toBe(stopsFallback);
  },
);

it("does not run a second model after a supervised CLI process reports a tool and times out", async () => {
  // The child only writes a fixture record; it never runs the named Bash tool.
  const line = JSON.stringify(TOOL) + "\n";
  const script = `process.stdout.write(${JSON.stringify(line)}); setInterval(() => {}, 1000);`;
  const context = buildPreparedCliRunContext({
    runId: "timeout-process-fallback",
    workspaceDir: process.cwd(),
    model: "fixture-model",
    config: { plugins: { enabled: false } },
    timeoutMs: 1_000,
    backend: {
      command: process.execPath,
      args: ["-e", script, "--"],
      sessionMode: "none",
      systemPromptWhen: "never",
    },
  });
  context.backendResolved.bundleMcp = false;
  const fallback = vi.fn(async () => undefined);
  const primary = vi.fn(() => execute(context));
  const failure = await runWithModelFallback({
    cfg: context.params.config,
    provider: "claude-cli",
    model: "fixture-model",
    manifestPlugins: [],
    fallbacksOverride: ["fixture-next/fixture-model"],
    skipAuthProfileRuntime: true,
    run: (provider) => (provider === "claude-cli" ? primary() : fallback()),
  }).catch((error: unknown) => error);

  expect(primary).toHaveBeenCalledOnce();
  await expect(primary.mock.results[0]?.value).rejects.toMatchObject({
    name: "FailoverError",
    cliTimeout: { mode: "overall", activeToolCount: 1 },
  });
  expect(fallback).not.toHaveBeenCalled();
  expect(failure).toMatchObject({
    name: "FailoverError",
    cliTimeout: { mode: "overall", activeToolCount: 1 },
  });
});
