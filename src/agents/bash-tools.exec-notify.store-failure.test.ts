import "../test-utils/prepare-compiled-subprocesses.js";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import {
  createDiagnosticTraceContext,
  getActiveDiagnosticTraceContext,
  type DiagnosticTraceContext,
} from "../infra/diagnostic-trace-context.js";
import { SystemEventQueueFullError } from "../infra/system-events.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { addSession } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import { maybeNotifyOnExit, prepareExecExitNotification } from "./bash-tools.exec-notify.js";

const enqueue = vi.hoisted(() => vi.fn());
// mock-isolation: Capture the completion wake without starting a session turn.
vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: enqueue,
}));
vi.mock("../sessions/owed.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../sessions/owed.js")>()),
  owe: vi.fn(async () => {
    throw new Error("database is locked");
  }),
}));

const wake = {
  id: "wake",
  cancel: () => true,
  accepted: Promise.resolve({ ok: true }),
  settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
};

async function finishCommand(
  sessionKey: string,
  diagnosticTrace?: DiagnosticTraceContext,
  id = "finished",
) {
  await withOpenClawTestState({ label: "exec-notify" }, async (state) => {
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId: "exec-notify",
      updatedAt: Date.now(),
    });
    const process = createProcessSessionFixture({ id, backgrounded: true });
    process.diagnosticTrace = diagnosticTrace;
    Object.assign(process, {
      agentId: "main",
      sessionKey,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      exitCode: 0,
      startedByRunId: "launch-A",
    });
    try {
      await prepareExecExitNotification(process, false, false);
      addSession(process);
      await maybeNotifyOnExit(process, "completed", false);
    } finally {
      resetProcessRegistryForTests();
    }
  });
}

afterEach(() => enqueue.mockReset());

it("keeps the full process handle in the completion wake header", async () => {
  const sessionKey = "agent:main:exec-notify-handle-header";
  enqueue.mockImplementation(() => wake);
  await finishCommand(sessionKey, undefined, "cool-kelp:8037339be233");
  expect(enqueue.mock.calls[0]?.[0]).toContain("Exec completed (cool-kelp:8037339be233,");
});

it("delivers a finished command's result when its owed row cannot be stored", async () => {
  const sessionKey = "agent:main:exec-owe-failure";
  const launch = createDiagnosticTraceContext();
  let parent: DiagnosticTraceContext | undefined;
  enqueue.mockImplementation(() => {
    parent = getActiveDiagnosticTraceContext();
    return wake;
  });
  await finishCommand(sessionKey, launch);
  expect(parent).toMatchObject({
    traceId: launch.traceId,
    parentSpanId: launch.spanId,
    spanId: expect.any(String),
  });
  expect(parent?.spanId).not.toBe(launch.spanId);
  expect(enqueue).toHaveBeenCalledTimes(1);
  expect(enqueue.mock.calls[0]?.[0]).toContain("Exec completed");
  expect(enqueue.mock.calls[0]?.[1]).toMatchObject({
    agentId: "main",
    sessionKey,
    source: "exec",
    sourceRunId: "launch-A",
    execResultStored: false,
  });
});

it("tries an unsaved cron result once when the chat's queue is full", async () => {
  enqueue.mockImplementation(() => {
    throw new SystemEventQueueFullError();
  });
  await finishCommand("agent:main:cron:nightly:run:busy");
  // Longer than the wait between two attempts of a saved result.
  await delay(1_200);
  expect(enqueue).toHaveBeenCalledTimes(1);
});
