import "../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { stopSessionExecProcesses } from "./bash-process-control.js";
import {
  addSession,
  appendOutput,
  deleteSession,
  getFinishedSession,
  getSession,
  markExited,
} from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import {
  completionConfig,
  nodeCommand,
  runningSession,
} from "./bash-tools.lifecycle.test-support.js";
import { awaitRunJobs, createProcessTool } from "./bash-tools.process.js";

const scopeKey = "agent:main:one-shot-jobs";
let state: OpenClawTestState;

beforeAll(async () => {
  state = await createOpenClawTestState({
    label: "one-shot-run-jobs",
    env: { OPENCLAW_TEST_FAST: "0" },
  });
  const config = completionConfig(state.workspaceDir);
  setRuntimeConfigSnapshot(config);
  await state.writeConfig(config);
  openOpenClawStateDatabase();
});

afterAll(async () => {
  await state?.cleanup();
});

afterEach(async () => {
  await stopSessionExecProcesses([scopeKey], () => {});
  resetProcessRegistryForTests();
});

function oneShotExec() {
  return createExecTool({
    host: "gateway",
    security: "full",
    ask: "off",
    timeoutSec: 30,
    scopeKey,
    runWaitsForJobs: true,
  });
}

it("holds a one-shot run for its running job, delivers the result once and ignores services", async () => {
  const exec = oneShotExec();
  const service = runningSession(
    (
      await exec.execute("service", {
        command: nodeCommand("setInterval(() => {}, 1000);"),
        background: true,
      })
    ).details,
  );
  const started = await exec.execute("job", {
    command: nodeCommand('setTimeout(() => console.log("BUILD_DONE"), 500);'),
    yieldMs: 1,
  });
  const job = runningSession(started.details);
  const notice = started.content.map((part) => (part.type === "text" ? part.text : "")).join("");
  expect(notice).toMatch(
    /^Command still running \(session [^,]+, pid \d+\), [\d.]+s elapsed(?:, times out in [^.]+)?\. If you finish before it exits, this run waits for it and gives you its result\. Also running here: [^,\s]+\.$/u,
  );

  const [result, ...others] = await awaitRunJobs(scopeKey);
  expect(others).toEqual([]);
  expect(result?.details).toMatchObject({ sessionId: job.sessionId, exitCode: 0 });
  expect(result?.text).toContain("BUILD_DONE");
  result?.acknowledge();
  expect(await awaitRunJobs(scopeKey)).toEqual([]);
  expect(getSession(service.sessionId)?.exited).toBe(false);
});

it("does not deliver a job again after the model collected it with process poll", async () => {
  const job = runningSession(
    (
      await oneShotExec().execute("job", {
        command: nodeCommand('setTimeout(() => console.log("POLLED"), 200);'),
        yieldMs: 1,
      })
    ).details,
  );
  const processTool = createProcessTool({ scopeKey });
  let polled;
  do {
    polled = await processTool.execute("poll", {
      action: "poll",
      sessionId: job.sessionId,
      timeout: 10_000,
    });
    acknowledgeInternalToolResult(polled);
  } while ((polled.details as { status?: string }).status === "running");
  expect(polled.details).toMatchObject({ status: "completed" });
  expect(await awaitRunJobs(scopeKey)).toEqual([]);
});

it("keeps an uncollected job for the run after history expiry but not after process remove", async () => {
  vi.useFakeTimers();
  const finishedJob = (id: string) => {
    const job = createProcessSessionFixture({ id, backgrounded: true, cleanupMs: 60_000 });
    Object.assign(job, { scopeKey, runWaitsForExit: true });
    addSession(job);
    appendOutput(job, "stdout", `${id.toUpperCase()}_BUILD`);
    markExited(job, 0, null, "completed");
    return job;
  };
  const job = finishedJob("expired");
  deleteSession(finishedJob("removed").id);
  await vi.advanceTimersByTimeAsync(61_000);
  vi.useRealTimers();
  expect(getFinishedSession(job.id)).toBeUndefined();
  const [result, ...others] = await awaitRunJobs(scopeKey);
  expect(others).toEqual([]);
  expect(result?.text).toContain("EXPIRED_BUILD");
  result?.acknowledge();
  expect(await awaitRunJobs(scopeKey)).toEqual([]);
});
