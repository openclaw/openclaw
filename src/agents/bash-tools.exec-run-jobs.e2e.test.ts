import "../test-utils/prepare-compiled-subprocesses.js";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { acknowledgeInternalToolResult } from "../../packages/agent-core/src/internal-hooks.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { usePreparedGatewayShellPath } from "../infra/gateway-shell-path.test-support.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../test-utils/openclaw-test-state.js";
import { stopSessionExecProcesses } from "./bash-process-control.js";
import { getSession } from "./bash-process-registry.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { createExecTool } from "./bash-tools.exec-run.js";
import {
  completionConfig,
  nodeCommand,
  runningSession,
} from "./bash-tools.lifecycle.test-support.js";
import { awaitRunJob, createProcessTool } from "./bash-tools.process.js";

usePreparedGatewayShellPath();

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
  expect(notice).toContain(`Also running in this conversation: ${service.sessionId} (`);
  expect(notice).toContain("Use process (list/poll/log/write/send-keys/submit/paste/kill/clear)");
  expect(notice).toContain("Automatic completion wake is unavailable");

  const delivered = await awaitRunJob(scopeKey);
  expect(delivered?.result.details).toMatchObject({ sessionId: job.sessionId, exitCode: 0 });
  expect(JSON.stringify(delivered?.result.content)).toContain("BUILD_DONE");
  delivered?.acknowledge();
  expect(await awaitRunJob(scopeKey)).toBeUndefined();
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
  expect(await awaitRunJob(scopeKey)).toBeUndefined();
});
