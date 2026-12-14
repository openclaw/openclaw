import "../test-utils/prepare-compiled-subprocesses.js";
import { afterEach, expect, it } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { stopSessionExecProcesses } from "./bash-process-control.js";
import { getSession } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import { nodeCommand, runningSession } from "./bash-tools.lifecycle.test-support.js";
import { awaitRunJobs, createProcessTool } from "./bash-tools.process.js";

const scopeKey = "agent:main:one-shot-jobs";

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
    /^Command still running \(session [^,]+, pid \d+\), \d+s elapsed(?:, times out in [^.]+)?\. If you finish before it exits, this run waits for it and gives you its result\. Also running here: [^,\s]+\.$/u,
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
  const polled = await createProcessTool({ scopeKey }).execute("poll", {
    action: "poll",
    sessionId: job.sessionId,
    timeout: 10_000,
  });
  expect(polled.details).toMatchObject({ status: "completed" });
  acknowledgeInternalToolResult(polled);
  expect(await awaitRunJobs(scopeKey)).toEqual([]);
});
