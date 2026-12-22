import { existsSync, readFileSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestAdmittedRunContext } from "../agents/admitted-run-context.test-support.js";
import { getSession, waitForExecSession } from "../agents/bash-process-registry.js";
import { createProcessTool } from "../agents/bash-tools.process.js";
import { createShellCallAdmission } from "../agents/embedded-agent-runner/run/attempt-shell-call.js";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../agents/embedded-agent-runner/runs.test-support.js";
import { createLazyExecTool } from "../agents/lazy-exec-tool.js";
import { markShellCallResult } from "../agents/shell-call-receipt.js";
import { createTestReplyOperation } from "../auto-reply/reply/reply-run-registry.test-helpers.js";
import { writeSessionEntry } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { applySessionEntryOperation } from "../config/sessions/session-accessor.sqlite-entry.js";
import {
  loadTranscriptEventsSync,
  readTranscriptEventMessage,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { admitSessionShellCall } from "../config/sessions/session-shell-call.js";
import {
  readShellResultObservation,
  shellCallReceipt,
  shellCallResultKey,
} from "../config/sessions/transcript-shell-receipt.js";
import { moveSessionOperationToBackground } from "../sessions/session-controller.background.js";
import { assertSessionControllerOperation } from "../sessions/session-controller.identity.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";

const shellWriteOptions = { preserveActivity: true, skipMaintenance: true };

function seedShellSession(runId: string) {
  const db = openOpenClawAgentDatabase({ agentId: "main" });
  const target = {
    agentId: "main",
    sessionId: `${runId}-window`,
    sessionKey: "agent:main:main",
    storePath: db.path,
    expectedWriterRunId: runId,
    expectedLifecycleRevision: "rev",
  };
  const seed = {
    sessionId: target.sessionId,
    lifecycleRevision: target.expectedLifecycleRevision,
    activeWriterRunId: runId,
    updatedAt: 1,
  };
  writeSessionEntry(db, target.sessionKey, seed);
  const attempt = {
    admittedRunContext: createTestAdmittedRunContext(runId),
    runId,
    sessionKey: target.sessionKey,
    sessionTarget: target,
  };
  const admit = createShellCallAdmission(attempt)!;
  const pendingShellCalls = async () =>
    (await applySessionEntryOperation(target, { kind: "shell-call", runId }, shellWriteOptions))
      ?.pendingShellCalls;
  return { db, target, seed, attempt, admit, pendingShellCalls };
}

it.each([
  "manual-cancel",
  "signal",
  "memory-limit",
  "overall-timeout",
  "no-output-timeout",
] as const)(
  "keeps a supervisor %s uncertain even when the host reports a numeric exit code",
  (exitReason) => {
    const receipt = shellCallReceipt("run", "call");
    const result = markShellCallResult(
      { details: { status: "failed", exitCode: 137, exitReason, durationMs: 1, aggregated: "" } },
      receipt,
    );
    expect(readShellResultObservation(result)?.key).toBe(receipt.key);
    expect(shellCallResultKey(result, "run", "call")).toBeUndefined();
  },
);

it.each([
  { label: "short", callId: "actual-call" },
  { label: "long", callId: `call_123__thought__${"YWJj".repeat(7_500)}` },
])("launches and reconciles only the saved result for a $label call ID", async ({ callId }) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const runId = "original";
    const { db, target, seed, attempt, admit, pendingShellCalls } = seedShellSession(runId);
    const options = { host: "gateway", ask: "off", admitShellCall: admit } as const;
    const shell = createLazyExecTool({ ...options, security: "full" });
    const saveResult = (
      toolName: string,
      toolCallId: string,
      result: { content: unknown; details: unknown },
    ) =>
      appendTranscriptMessage(target, {
        message: {
          role: "toolResult",
          toolName,
          toolCallId,
          content: result.content,
          details: result.details,
          idempotencyKey: shellCallResultKey(result, runId, toolCallId),
          timestamp: Date.now(),
        },
      });
    const file = state.statePath("shell-effect");
    const invoke = () => shell.execute(callId, { command: `printf ok > '${file}'; printf done` });
    const denied = createLazyExecTool({ ...options, security: "deny" });
    await expect(
      denied.execute("denied-command", { command: "printf prohibited" }),
    ).rejects.toThrow("security=deny");
    expect(await pendingShellCalls()).toBeUndefined();
    const result = await invoke();
    expect(readFileSync(file, "utf8")).toBe("ok");
    expect(result.content).toMatchObject([{ text: expect.stringContaining("done") }]);
    const key = shellCallResultKey(result, runId, callId);
    expect(shellCallResultKey(result, runId, "outer-controller")).toBeUndefined();
    writeSessionEntry(db, target.sessionKey, { ...seed, label: "renamed" });
    const pending = (await pendingShellCalls())?.calls;
    expect(pending).toHaveLength(1);
    if (callId.length > 1024) {
      expect(pending?.[0]?.callId).toBeUndefined();
      expect(pending?.[0]?.callIdDigest).toMatch(/^[\w-]{43}$/);
    }
    expect(key?.startsWith(pending![0]!.key + "/")).toBe(true);
    await expect(invoke()).rejects.toThrow("already admitted");
    if (callId.length > 1024) {
      const siblingId = `${callId.slice(0, -4)}YWJk`;
      const sibling = await shell.execute(siblingId, { command: "printf sibling" });
      expect(sibling.content).toMatchObject([{ text: expect.stringContaining("sibling") }]);
      expect(shellCallResultKey(result, runId, siblingId)).toBeUndefined();
      await saveResult("exec", siblingId, sibling);
      expect((await pendingShellCalls())?.calls).toEqual(pending);
    }
    await saveResult("exec", callId, result);
    const saved = loadTranscriptEventsSync(target).map(readTranscriptEventMessage);
    expect(saved).toContainEqual(
      expect.objectContaining({ role: "toolResult", toolCallId: callId }),
    );
    expect(await pendingShellCalls()).toBeUndefined();
    const running = await shell.execute("background", {
      command: "sleep 0.15 && printf polled",
      background: true,
    });
    expect(running.details).toMatchObject({ status: "running" });
    expect(shellCallResultKey(running, runId, "background")).toBeUndefined();
    const sessionId = (running.details as { sessionId: string }).sessionId;
    const processSession = getSession(sessionId);
    if (processSession) {
      await waitForExecSession(processSession);
    }
    const processTool = createProcessTool();
    const poll = (id: string) =>
      processTool.execute(id, { action: "poll", sessionId, timeout: 5000 });
    const result1 = await poll("poll-one");
    const result2 = await poll("poll-two");
    expect(result1.details).toMatchObject({
      status: "completed",
      exitCode: 0,
      aggregated: "polled",
    });
    const observation = shellCallResultKey(result2, runId, "poll-two");
    expect(observation).toEqual(expect.any(String));
    expect(observation).not.toBe(shellCallResultKey(result1, runId, "poll-one"));
    expect(shellCallResultKey(result2, "another-run", "poll-two")).toBeUndefined();
    expect((await pendingShellCalls())?.calls).toHaveLength(1);
    await saveResult("process", "poll-two", result2);
    expect(await pendingShellCalls()).toBeUndefined();
    for (let index = 0; index < 64; index++) {
      const call = { callId: `pending-${index}`, key: `receipt-${index}` };
      await applySessionEntryOperation(
        target,
        { kind: "shell-call", runId, call },
        shellWriteOptions,
      );
    }
    const expectRefused = async (refusedId: string, message: string) => {
      const path = state.statePath(refusedId);
      await expect(
        shell.execute(refusedId, { command: `printf unexpected > '${path}'` }),
      ).rejects.toThrow(message);
      expect(existsSync(path)).toBe(false);
    };
    await expectRefused("overflow", "Too many shell commands are awaiting a saved result");
    writeSessionEntry(db, target.sessionKey, { ...seed, activeWriterRunId: "replacement" });
    await expectRefused("new-call", "restart receipt could not be saved");
    expect(createShellCallAdmission({ ...attempt, oneShotCliRun: true })).toBeUndefined();
  }),
);

function backgroundShellSession() {
  const session = seedShellSession("original");
  const { sessionId, sessionKey } = session.target;
  const moved = createTestReplyOperation({ sessionId, sessionKey });
  const handle = {
    ...createEmbeddedRunHandle({ runId: "original" }),
    moveToBackground: () => true,
  };
  attachActiveEmbeddedRun(sessionId, handle, sessionKey, undefined, "main", moved);
  onTestFinished(() => {
    detachActiveEmbeddedRun(sessionId, handle);
    moved.complete();
  });
  expect(moveSessionOperationToBackground(moved, "original-chat", "Inventory")).toBe(true);
  return { ...session, moved };
}

it("keeps a background command's receipt until its result is saved", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { target, attempt, moved, db, seed, pendingShellCalls } = backgroundShellSession();
    const pending = await createShellCallAdmission({ ...attempt, replyOperation: moved })!("first");
    const replyOperation = createTestReplyOperation({ sessionId: target.sessionId });
    onTestFinished(() => replyOperation.complete());
    const runId = "foreground";
    const foreground = { ...seed, activeWriterRunId: runId };
    writeSessionEntry(db, target.sessionKey, foreground);
    const admit = createShellCallAdmission({
      ...attempt,
      runId,
      admittedRunContext: createTestAdmittedRunContext(runId),
      replyOperation,
      sessionTarget: { ...target, expectedWriterRunId: runId },
    })!;
    const second = await admit("second");
    expect(await pendingShellCalls()).toMatchObject({
      runId,
      calls: [{ callId: "second", key: second.key }],
      otherRuns: [{ runId: "original", calls: [{ callId: "first", key: pending.key }] }],
    });
    const sessions = await import("../config/sessions/session-accessor.js");
    const persist = sessions.persistSessionTranscriptTurn;
    using save = vi
      .spyOn(sessions, "persistSessionTranscriptTurn")
      .mockImplementationOnce((...args) => {
        writeSessionEntry(db, target.sessionKey, { ...foreground, status: "done" });
        return persist(...args);
      });
    await pending.recordBackgroundOutcome!({ kind: "exited", exitCode: 0 });
    expect(save).toHaveBeenCalledOnce();
    expect(await pendingShellCalls()).toEqual({
      runId,
      calls: [{ callId: "second", key: second.key }],
    });
    await second.recordDeferredOutcome({ kind: "exited", exitCode: 0 });
    const cleared = await applySessionEntryOperation(target, { kind: "shell-call", runId });
    expect(cleared?.pendingShellCalls).toBeUndefined();
  }));

it("admits a background command while the foreground writer changes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { target, moved, db, seed, pendingShellCalls } = backgroundShellSession();
    const receipt = await admitSessionShellCall({
      target,
      fallbackFence: target,
      runId: "original",
      callId: "first",
      assertBackgroundOwner: () => assertSessionControllerOperation(moved),
      captureNotice: async () => {
        writeSessionEntry(db, target.sessionKey, { ...seed, activeWriterRunId: "foreground" });
        return undefined;
      },
    });
    expect((await pendingShellCalls())?.calls).toEqual([{ callId: "first", key: receipt.key }]);
  }));

it("keeps pending approvals uncertain and records a deferred outcome only for its original call", async () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { db, target, seed, admit, pendingShellCalls } = seedShellSession("approval-owner");
    const pending = await admit("waiting");
    const denied = await admit("denied");
    await denied.recordDeferredOutcome({ kind: "not-dispatched" });
    await denied.recordDeferredOutcome({ kind: "not-dispatched" });
    for (let index = 0; index < 65; index++) {
      const completed = await admit(`completed-${index}`);
      await completed.recordDeferredOutcome({ kind: "exited", exitCode: index === 0 ? 3 : 0 });
    }
    expect((await pendingShellCalls())?.calls).toEqual([{ callId: "waiting", key: pending.key }]);
    const observedOutcomes = () =>
      loadTranscriptEventsSync(target)
        .map(readTranscriptEventMessage)
        .filter((message) => message?.customType === "openclaw:shell-approval-outcome")
        .map((message) => message?.details);
    const outcomes = observedOutcomes();
    expect(outcomes).toHaveLength(66);
    expect(outcomes).toContainEqual({ kind: "not-dispatched", toolCallId: "denied" });
    expect(outcomes).toContainEqual({ kind: "exited", exitCode: 3, toolCallId: "completed-0" });
    writeSessionEntry(db, target.sessionKey, { ...seed, activeWriterRunId: "replacement" });
    await applySessionEntryOperation(target, {
      kind: "shell-call",
      runId: "replacement",
      call: { callId: "new", key: "replacement-key" },
    });
    await pending.recordDeferredOutcome({ kind: "exited", exitCode: 0 });
    expect(observedOutcomes()).toHaveLength(66);
  }));
