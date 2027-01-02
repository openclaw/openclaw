import "../test-utils/prepare-compiled-subprocesses.js";
import { expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { clearAgentRunContext, registerAgentRunContext } from "../infra/agent-run-registry.js";
import * as owedStore from "../sessions/owed.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { readBackgroundProcessActivity } from "./bash-process-observation.js";
import { addSession, markExited, markProcessAwaitedByYield } from "./bash-process-registry.js";
import { createProcessSessionFixture } from "./bash-process-registry.test-helpers.js";
import { resetProcessRegistryForTests } from "./bash-process-registry.test-support.js";
import {
  awaitExecsForYield,
  maybeNotifyOnExit,
  prepareExecExitNotification,
} from "./bash-tools.exec-notify.js";

const enqueue = vi.hoisted(() => vi.fn());
const logInfo = vi.hoisted(() => vi.fn());
// mock-isolation: Capture the completion wake without starting a session turn.
vi.mock("../auto-reply/reply/session-event-handoff.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auto-reply/reply/session-event-handoff.js")>()),
  enqueueSessionEventForHost: enqueue,
}));
vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logInfo,
}));

it("logs ids when a yielded session's command exit wake is handed to delivery", async () => {
  await withOpenClawTestState({ label: "exec-yield-trail" }, async (state) => {
    const sessionKey = "agent:main:exec-yield-trail";
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId: "exec-yield-trail",
      updatedAt: Date.now(),
    });
    enqueue.mockReturnValue({
      id: "wake",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    });
    const process = createProcessSessionFixture({
      id: "yield-trail",
      command: "echo secret-command-text",
      backgrounded: true,
    });
    Object.assign(process, {
      agentId: "main",
      sessionKey,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      exitCode: 0,
    });
    try {
      await prepareExecExitNotification(process, false, false);
      addSession(process);
      await markProcessAwaitedByYield(process, "yielded-run");

      await maybeNotifyOnExit(process, "completed", false);

      const lines = logInfo.mock.calls.map(([line]) => String(line));
      expect(lines).toEqual([
        expect.stringMatching(
          /^exec: delivering exit wake exec:\S+ for yield-trail \(normal session; yielded run yielded-run\)\.$/,
        ),
      ]);
      expect(lines.join("\n")).not.toContain("secret-command-text");
    } finally {
      resetProcessRegistryForTests();
    }
  });
});

it.each([
  {
    label: "keeps resuming the turn that first waited when another turn yields on it",
    secondRun: "other-cli-turn",
    resumes: undefined,
    expected: "first-cli-turn",
  },
  {
    label: "keeps the command from a wake that continues a different turn",
    secondRun: "other-cli-wake",
    resumes: "other-cli-turn",
    expected: "first-cli-turn",
  },
  {
    label: "hands the command to the turn that continues the first wait",
    secondRun: "first-cli-wake",
    resumes: "first-cli-turn",
    expected: "first-cli-wake",
  },
])("$label", async ({ secondRun, resumes, expected }) => {
  await withOpenClawTestState({ label: "exec-yield-owner" }, async (state) => {
    const sessionKey = "agent:main:exec-yield-owner";
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId: "exec-yield-owner",
      updatedAt: Date.now(),
    });
    enqueue.mockReset();
    enqueue.mockReturnValue({
      id: "wake",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: true }),
    });
    const process = createProcessSessionFixture({ id: "yield-owner", backgrounded: true });
    Object.assign(process, {
      agentId: "main",
      sessionKey,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
      exitCode: 0,
    });
    registerAgentRunContext(secondRun, {
      sessionKey,
      ...(resumes ? { resumesRunId: resumes } : {}),
    });
    try {
      await prepareExecExitNotification(process, false, false);
      addSession(process);
      await awaitExecsForYield([process], "first-cli-turn");
      await awaitExecsForYield([process], secondRun);

      await maybeNotifyOnExit(process, "completed", false);

      expect(enqueue.mock.calls.at(-1)?.[1]).toMatchObject({ resumesRunId: expected });
    } finally {
      clearAgentRunContext(secondRun);
      resetProcessRegistryForTests();
    }
  });
});

it("stops holding the chat when the result's turn cannot start, and still delivers the result", async () => {
  await withOpenClawTestState({ label: "exec-start-failed" }, async (state) => {
    const sessionKey = "agent:main:exec-start-failed";
    setRuntimeConfigSnapshot({ agents: { entries: { main: {} } } });
    openOpenClawStateDatabase({ env: state.env });
    writeSessionEntry(openOpenClawAgentDatabase({ agentId: "main", env: state.env }), sessionKey, {
      sessionId: "exec-start-failed",
      updatedAt: Date.now(),
    });
    const wake = (outcome: object) => ({
      id: "wake",
      cancel: () => true,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve(outcome),
    });
    let stored: owedStore.Owed | undefined;
    vi.spyOn(owedStore, "owe").mockImplementation(async (owed) => {
      stored = owed;
      return true;
    });
    vi.spyOn(owedStore, "readPendingOwed").mockImplementation(async () => stored);
    enqueue.mockReset();
    enqueue.mockImplementation(() => {
      stored = undefined;
      return wake({ status: "completed", executionStarted: true, delivered: true });
    });
    enqueue.mockReturnValueOnce(
      wake({ status: "failed", executionStarted: false, delivered: false, error: "unavailable" }),
    );
    const process = createProcessSessionFixture({ id: "start-failed", backgrounded: true });
    Object.assign(process, {
      agentId: "main",
      sessionKey,
      scopeKey: sessionKey,
      notifyOnExit: true,
      notifyOnExitEmptySuccess: true,
    });
    const waiting = () =>
      readBackgroundProcessActivity({ agentId: "main", scopeKeys: [sessionKey] })?.waiting;
    try {
      await prepareExecExitNotification(process, false, false);
      addSession(process);
      await markProcessAwaitedByYield(process, "yielded-run");
      markExited(process, 0, null, "completed");
      await maybeNotifyOnExit(process, "completed", false);
      expect(waiting()).toBe(true);
      await vi.waitFor(() => expect(waiting()).not.toBe(true), { timeout: 5_000 });
      expect(enqueue).toHaveBeenCalledOnce();
      await vi.waitFor(() => expect(enqueue).toHaveBeenCalledTimes(2), { timeout: 10_000 });
      expect(enqueue.mock.calls[1]?.[0]).toContain("Exec completed");
    } finally {
      vi.restoreAllMocks();
      resetProcessRegistryForTests();
    }
  });
});
