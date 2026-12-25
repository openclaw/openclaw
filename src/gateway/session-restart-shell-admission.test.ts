import { constants, existsSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { assert, expect, it, onTestFinished, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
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
import { loadSessionEntryReadOnly } from "../config/sessions/session-accessor.sqlite-exact-read.js";
import {
  loadTranscriptEventsSync,
  readTranscriptEventMessage,
} from "../config/sessions/session-accessor.sqlite-read.js";
import { readCommittedShellReceipts } from "../config/sessions/session-accessor.sqlite-transcript-identity.js";
import { appendTranscriptMessage } from "../config/sessions/session-accessor.sqlite-transcript-write.js";
import { admitSessionShellCall } from "../config/sessions/session-shell-call.js";
import {
  readShellResultObservation,
  shellCallReceipt,
  shellCallResultKey,
} from "../config/sessions/transcript-shell-receipt.js";
import { runExec } from "../process/exec.js";
import {
  prepareBackgroundShellMove,
  moveSessionOperationToBackground,
} from "../sessions/session-controller.background.js";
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
  const storedShellCalls = () => loadSessionEntryReadOnly(target)?.pendingShellCalls;
  return { db, target, seed, attempt, admit, pendingShellCalls, storedShellCalls };
}

it.skipIf(process.platform === "win32")(
  "admits more than 64 unpolled ordinary completions without clearing an unresolved sibling",
  async () =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const runId = "unpolled-owner";
      const { target, admit, pendingShellCalls } = seedShellSession(runId);
      const sibling = await admit("unresolved");
      const shell = createLazyExecTool({
        host: "gateway",
        ask: "off",
        security: "full",
        notifyOnExit: false,
        admitShellCall: admit,
        runId,
        sessionKey: target.sessionKey,
      });
      const gate = state.statePath("exit-gate");
      await runExec("/usr/bin/mkfifo", [gate]);
      const release = await open(gate, constants.O_RDWR | constants.O_NONBLOCK);
      try {
        for (let index = 0; index < 65; index++) {
          const exitCode = [0, 7, 126, 127][index % 4]!;
          const result = await shell.execute(`unpolled-${index}`, {
            command: `read release < '${gate}'; printf observed; exit ${exitCode}`,
            yieldMs: 10,
          });
          expect(result.details).toMatchObject({ status: "running" });
          const session = getSession((result.details as { sessionId: string }).sessionId);
          assert(session);
          try {
            expect(session).toMatchObject({ backgrounded: true, exited: false });
            expect(session.independentService).toBeUndefined();
            if (index === 0) {
              expect((await pendingShellCalls())?.calls).toHaveLength(2);
            }
          } finally {
            await release.write("go\n");
            await waitForExecSession(session);
          }
          expect(session.exitCode).toBe(exitCode);
          expect(session.aggregated).toBe("observed");
        }
        expect((await pendingShellCalls())?.calls).toEqual([
          { callId: "unresolved", key: sibling.key },
        ]);
        const outcomes = loadTranscriptEventsSync(target)
          .map(readTranscriptEventMessage)
          .filter((message) => message?.customType === "openclaw:shell-approval-outcome")
          .map((message) => message?.details);
        expect(outcomes).toEqual(
          Array.from({ length: 65 }, (_, index) => ({
            kind: "exited",
            exitCode: [0, 7, 126, 127][index % 4],
            toolCallId: `unpolled-${index}`,
          })),
        );
        for (let index = 0; index < 63; index++) {
          await admit(`still-unresolved-${index}`);
        }
        const forbidden = state.statePath("must-not-launch");
        await expect(
          shell.execute("overflow", { command: `printf unexpected > '${forbidden}'` }),
        ).rejects.toThrow("Too many shell commands are awaiting a saved result");
        expect(existsSync(forbidden)).toBe(false);
        expect((await pendingShellCalls())?.calls).toHaveLength(64);
      } finally {
        await release.close();
      }
    }),
);

it
  .skipIf(process.platform === "win32")
  .each([
    "poll-first",
    "poll-reconciled",
    "receipt-first",
    "lifecycle",
    "replacement-new-call",
    "replacement",
    "revocation",
    "replacement-after-read",
    "revocation-after-read",
    "same-writer-after-read",
    "write-failure",
  ] as const)("preserves the original receipt fence during %s", async (scenario) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const runId = "racing-owner";
    const { db, target, seed, admit, pendingShellCalls, storedShellCalls } =
      seedShellSession(runId);
    const sibling = await admit("sibling");
    const entered = createDeferred();
    const commit = createDeferred();
    let attempts = 0;
    let commandKey = "";
    let commitInterceptions = 0;
    let writerChangeCompleted = false;
    let restorePersist: (() => void) | undefined;
    const shell = createLazyExecTool({
      host: "gateway",
      ask: "off",
      security: "full",
      notifyOnExit: false,
      runId,
      sessionKey: target.sessionKey,
      admitShellCall: async (callId) => {
        const receipt = await admit(callId);
        commandKey = receipt.key;
        return {
          ...receipt,
          recordDeferredOutcome: async (
            ...args: Parameters<typeof receipt.recordDeferredOutcome>
          ) => {
            attempts++;
            entered.resolve();
            await commit.promise;
            await receipt.recordDeferredOutcome(...args);
          },
        };
      },
    });
    const gate = state.statePath("exit-gate");
    await runExec("/usr/bin/mkfifo", [gate]);
    const release = await open(gate, constants.O_RDWR | constants.O_NONBLOCK);
    let session: ReturnType<typeof getSession>;
    try {
      const running = await shell.execute("command", {
        command: `read release < '${gate}'; printf observed; exit 7`,
        yieldMs: 10,
      });
      expect(running.details).toMatchObject({ status: "running" });
      session = getSession((running.details as { sessionId: string }).sessionId);
      assert(session);
      const sessionId = session.id;
      expect(storedShellCalls()?.calls).toHaveLength(2);
      let before = storedShellCalls()?.calls;
      const changeWriter = async () => {
        const revoked = scenario.startsWith("revocation");
        const writer = scenario === "same-writer-after-read" ? runId : "replacement";
        const changed = await applySessionEntryOperation(
          target,
          revoked
            ? { kind: "writer-revoke", runId }
            : {
                kind: "writer-claim",
                runId: writer,
                expected: {
                  sessionId: target.sessionId,
                  lifecycleRevision: seed.lifecycleRevision,
                },
              },
          shellWriteOptions,
        );
        expect(changed?.activeWriterRunId).toBe(revoked ? undefined : writer);
        expect(storedShellCalls()?.calls).toEqual(before);
      };
      if (scenario.endsWith("after-read")) {
        const persistence = await import("../config/sessions/session-accessor.js");
        const persist = persistence.persistSessionTranscriptTurn;
        const held = vi
          .spyOn(persistence, "persistSessionTranscriptTurn")
          .mockImplementationOnce(async (...args) => {
            commitInterceptions++;
            await changeWriter();
            writerChangeCompleted = true;
            return await persist(...args);
          });
        restorePersist = () => held.mockRestore();
      }
      if (scenario === "lifecycle") {
        writeSessionEntry(db, target.sessionKey, { ...seed, lifecycleRevision: "replacement" });
        await applySessionEntryOperation(target, {
          kind: "shell-call",
          runId,
          call: { callId: "new-lifecycle-call", key: "new-lifecycle-key" },
        });
        before = storedShellCalls()?.calls;
      } else if (scenario === "replacement-new-call") {
        writeSessionEntry(db, target.sessionKey, { ...seed, activeWriterRunId: "replacement" });
        await applySessionEntryOperation(target, {
          kind: "shell-call",
          runId: "replacement",
          call: { callId: "new-call", key: "replacement-key" },
        });
        before = storedShellCalls()?.calls;
      } else if (scenario === "replacement" || scenario === "revocation") {
        await changeWriter();
      } else if (scenario === "write-failure") {
        db.db.exec(
          "CREATE TRIGGER reject_shell_observation BEFORE INSERT ON transcript_events BEGIN SELECT RAISE(ABORT, 'synthetic receipt write failure'); END",
        );
      }
      await release.write("go\n");
      expect(
        await Promise.race([
          entered.promise.then(() => "recording"),
          waitForExecSession(session).then(() => "released"),
        ]),
      ).toBe("recording");
      const savePoll = async () => {
        const result = await createProcessTool({
          agentId: "main",
          sessionKey: target.sessionKey,
        }).execute("poll", {
          action: "poll",
          sessionId,
        });
        expect(result.details).toMatchObject({ status: "completed", exitCode: 7 });
        const observation = shellCallResultKey(result, runId, "poll");
        expect(observation).toEqual(expect.any(String));
        await appendTranscriptMessage(target, {
          message: {
            role: "toolResult",
            toolName: "process",
            toolCallId: "poll",
            content: result.content,
            details: result.details,
            idempotencyKey: observation,
            timestamp: Date.now(),
          },
        });
      };
      if (scenario === "poll-first" || scenario === "poll-reconciled") {
        await savePoll();
        expect(readCommittedShellReceipts(db, target.sessionId, [commandKey, sibling.key])).toEqual(
          new Set([commandKey]),
        );
        expect(storedShellCalls()?.calls).toEqual(before);
        if (scenario === "poll-reconciled") {
          expect((await pendingShellCalls())?.calls).toEqual([
            { callId: "sibling", key: sibling.key },
          ]);
        }
      }
      commit.resolve();
      await waitForExecSession(session);
      expect(attempts).toBe(1);
      expect(commitInterceptions).toBe(scenario.endsWith("after-read") ? 1 : 0);
      expect(writerChangeCompleted).toBe(scenario.endsWith("after-read"));
      expect(session).toMatchObject({ exitCode: 7, finalizing: false });
      expect(session.finalizationFailed).toBeUndefined();
      if (scenario === "write-failure") {
        db.db.exec("DROP TRIGGER reject_shell_observation");
      }
      if (scenario === "receipt-first") {
        await savePoll();
      }
      const saved = loadTranscriptEventsSync(target)
        .map(readTranscriptEventMessage)
        .filter((message) => message !== undefined);
      const observations = saved.filter(
        (message) => message?.customType === "openclaw:shell-approval-outcome",
      );
      const recorded =
        scenario === "poll-first" ||
        scenario === "receipt-first" ||
        scenario === "same-writer-after-read";
      const observed = recorded || scenario === "poll-reconciled";
      expect(observations).toHaveLength(recorded ? 1 : 0);
      expect(readCommittedShellReceipts(db, target.sessionId, [commandKey, sibling.key])).toEqual(
        new Set(observed ? [commandKey] : []),
      );
      if (scenario === "poll-first" || scenario === "receipt-first") {
        expect(saved).toHaveLength(2);
        expect(saved.map((message) => message?.idempotencyKey)).toEqual([
          expect.stringContaining(commandKey + "/"),
          expect.stringContaining(commandKey + "/"),
        ]);
      }
      expect(storedShellCalls()?.calls).toEqual(
        scenario === "poll-reconciled" ? [{ callId: "sibling", key: sibling.key }] : before,
      );
      expect((await pendingShellCalls())?.calls).toEqual(
        observed ? [{ callId: "sibling", key: sibling.key }] : before,
      );
      if (scenario === "write-failure") {
        expect((await pendingShellCalls())?.calls).toEqual(before);
        await savePoll();
        expect((await pendingShellCalls())?.calls).toEqual([
          { callId: "sibling", key: sibling.key },
        ]);
        expect(attempts).toBe(1);
      }
    } finally {
      commit.resolve();
      if (session && !session.exited) {
        await release.write("go\n");
      }
      if (session) {
        await waitForExecSession(session);
      }
      restorePersist?.();
      await release.close();
      if (scenario === "write-failure") {
        db.db.exec("DROP TRIGGER IF EXISTS reject_shell_observation");
      }
    }
  }),
);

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
    expect(readShellResultObservation(result, "run")?.key).toBe(receipt.key);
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
  const original = createShellCallAdmission({ ...session.attempt, replyOperation: moved })!;
  assert("setBackground" in original && original.setBackground);
  const save = original.setBackground;
  const handle = {
    ...createEmbeddedRunHandle({ runId: "original" }),
    backgroundShellWriter: () => save,
    moveToBackground: () => true,
  };
  attachActiveEmbeddedRun(sessionId, handle, sessionKey, undefined, "main", moved);
  onTestFinished(() => {
    detachActiveEmbeddedRun(sessionId, handle);
    moved.complete();
  });
  const move = async () => {
    const commit = async () =>
      moveSessionOperationToBackground(moved, "original-chat", "Inventory");
    const prepare = prepareBackgroundShellMove(moved, "question");
    expect(await (prepare ? prepare(commit) : commit())).toBe(true);
  };
  return { ...session, moved, move, original, saveMove: save };
}

it("keeps a running command's receipt across a move and a second command", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { target, attempt, original, saveMove, move, db, seed, pendingShellCalls } =
      backgroundShellSession();
    const pending = await original("first");
    await saveMove(true);
    await saveMove(false);
    expect(loadSessionEntryReadOnly(target)?.pendingShellCalls).toEqual({
      runId: "original",
      calls: [{ callId: "first", key: pending.key }],
    });
    await move();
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
    const pendingReply = { runId: "original", background: true, replyToId: "question", calls: [] };
    expect(await pendingShellCalls()).toEqual({
      runId,
      calls: [{ callId: "second", key: second.key }],
      otherRuns: [pendingReply],
    });
    await second.recordDeferredOutcome({ kind: "exited", exitCode: 0 });
    const cleared = await applySessionEntryOperation(target, { kind: "shell-call", runId });
    expect(cleared?.pendingShellCalls).toEqual(pendingReply);
  }));

it.each(["before the first command", "after command exit"])("keeps the moved question %s", (when) =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { original, move, storedShellCalls } = backgroundShellSession();
    if (when === "after command exit") {
      const receipt = await original("finished");
      await receipt.recordDeferredOutcome(
        { kind: "exited", exitCode: 0 },
        { requireAdmittingWriter: true },
      );
    }
    await move();
    expect(storedShellCalls()).toEqual({
      runId: "original",
      calls: [],
      background: true,
      replyToId: "question",
    });
  }),
);

it("admits a background command while the foreground writer changes", () =>
  withOpenClawTestState({ scenario: "minimal" }, async () => {
    const { target, moved, move, db, seed, pendingShellCalls } = backgroundShellSession();
    await move();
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
    const { db, target, seed, admit, pendingShellCalls, storedShellCalls } =
      seedShellSession("approval-owner");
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
    const afterRelease = await admit("approved-after-release");
    const deniedAfterRelease = await admit("denied-after-release");
    const beforeRelease = storedShellCalls()?.calls;
    await applySessionEntryOperation(
      target,
      { kind: "writer-revoke", runId: "approval-owner" },
      shellWriteOptions,
    );
    expect(loadSessionEntryReadOnly(target)?.activeWriterRunId).toBeUndefined();
    expect(storedShellCalls()?.calls).toEqual(beforeRelease);
    await afterRelease.recordDeferredOutcome({ kind: "exited", exitCode: 7 });
    await deniedAfterRelease.recordDeferredOutcome({ kind: "not-dispatched" });
    expect(observedOutcomes()).toHaveLength(68);
    expect(observedOutcomes()).toContainEqual({
      kind: "exited",
      exitCode: 7,
      toolCallId: "approved-after-release",
    });
    expect(observedOutcomes()).toContainEqual({
      kind: "not-dispatched",
      toolCallId: "denied-after-release",
    });
    expect((await pendingShellCalls())?.calls).toEqual([{ callId: "waiting", key: pending.key }]);
    writeSessionEntry(db, target.sessionKey, { ...seed, activeWriterRunId: "replacement" });
    await applySessionEntryOperation(target, {
      kind: "shell-call",
      runId: "replacement",
      call: { callId: "new", key: "replacement-key" },
    });
    await pending.recordDeferredOutcome({ kind: "exited", exitCode: 0 });
    expect(observedOutcomes()).toHaveLength(68);
  }));
