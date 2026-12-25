import { once } from "node:events";
import fs from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import { createTestOperatorAuthority } from "../../agents/admitted-run-context.test-support.js";
import { disposeAllSessionMcpRuntimes } from "../../agents/agent-bundle-mcp-manager-api.js";
import { prepareOperatorModelPolicy } from "../../agents/operator-model-policy.js";
import { registerChatAbortController } from "../../gateway/chat-abort.js";
import { diagnosticLogger } from "../../logging/diagnostic-runtime.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import {
  createReplyOperation,
  runAfterReplyOperationClear,
} from "../../sessions/session-controller.js";
import {
  beginSessionEffect,
  bindSessionControllerTarget,
  captureSessionTarget,
  isSessionMutationActive,
} from "../../sessions/session-controller.lifecycle.js";
import { resolvePendingInputEndCause } from "../../sessions/user-turn-transcript-processing.js";
import { closeOpenClawStateDatabaseAsync } from "../../state/openclaw-state-db.js";
import { enqueueFollowupRun, getFollowupQueueDepth } from "./queue.js";
import { createQueueTestRun } from "./queue.test-helpers.js";
import { clearSessionQueues } from "./queue/cleanup.js";
import {
  initSessionState,
  writeSessionStore as writeSessionStoreFast,
} from "./test/session.test-support.js";

vi.mock("../../plugin-sdk/browser-maintenance.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugin-sdk/browser-maintenance.js")>()),
  closeTrackedBrowserTabsForSessions: vi.fn(async () => 0),
}));

vi.mock("../../plugins/hook-runner-global.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/hook-runner-global.js")>()),
  getGlobalHookRunner: () => null,
}));

const tempDirs = createTempDirTracker();
afterAll(tempDirs.cleanup);

afterEach(async () => {
  vi.useRealTimers();
  await disposeAllSessionMcpRuntimes();
  await closeOpenClawStateDatabaseAsync();
});

async function rolloverFixture(suffix: string) {
  const storePath = path.join(tempDirs.make("openclaw-rollover-preemption-"), "sessions.json");
  const sessionKey = `agent:main:telegram:dm:rollover-${suffix}`;
  const sessionId = `session-before-${suffix}-rollover`;
  await writeSessionStoreFast(storePath, {
    [sessionKey]: { sessionId, updatedAt: Date.now() },
  });
  const target = captureSessionTarget({
    storeScope: storePath,
    sessionKey,
    aliases: [sessionId],
    incarnation: sessionId,
    agentId: "main",
  });
  return { storePath, sessionKey, sessionId, target };
}

function resetSession(storePath: string, sessionKey: string, from: string) {
  return initSessionState({
    ctx: {
      Body: "/new",
      RawBody: "/new",
      CommandBody: "/new",
      From: from,
      To: "bot",
      ChatType: "direct",
      SessionKey: sessionKey,
      Provider: "telegram",
      Surface: "telegram",
    },
    cfg: { session: { store: storePath, reset: { mode: "idle", idleMinutes: 999 } } },
  });
}

it("preempts a running turn and cancels two queued follow-ups before /new resets", async () => {
  const { storePath, sessionKey, sessionId, target } = await rolloverFixture("admission");
  const transcriptPath = path.join(path.dirname(storePath), `${sessionId}.jsonl`);
  await fs.writeFile(transcriptPath, '{"type":"message"}\n', "utf8");
  const runStarted = createDeferred();
  let runInterrupted = false;
  const activeRun = withSessionTurn(
    { sessionKey, sessionId, target },
    async (_operation, signal) => {
      runStarted.resolve();
      await once(signal, "abort");
      runInterrupted = true;
    },
  );
  await runStarted.promise;
  const waiting: AbortSignal[] = [];
  for (const prompt of ["first waiting follow-up", "second waiting follow-up"]) {
    const queued = createQueueTestRun(
      { prompt },
      {
        sessionKey,
        sessionId,
        agentId: "main",
        config: { session: { store: storePath } },
      },
    );
    expect(
      enqueueFollowupRun(
        sessionKey,
        queued,
        { mode: "followup", debounceMs: 60_000 },
        "none",
        undefined,
        false,
      ),
    ).toBe(true);
    waiting.push(queued.controllerInput!.abortSignal);
  }
  expect(getFollowupQueueDepth(sessionKey)).toBe(2);
  const initialization = resetSession(storePath, sessionKey, "user-rollover-admission");

  try {
    const result = await initialization;
    await activeRun;
    expect(runInterrupted).toBe(true);
    expect(result).toMatchObject({ sessionId, resetTriggered: true });
    expect(getFollowupQueueDepth(sessionKey)).toBe(0);
    expect(waiting.map((signal) => resolvePendingInputEndCause(signal))).toEqual([
      "reset",
      "reset",
    ]);
    expect(await fs.stat(transcriptPath).catch(() => null)).not.toBeNull();
  } finally {
    clearSessionQueues([sessionKey, sessionId], "reset");
    await Promise.allSettled([initialization, activeRun]);
  }
});

it("cancels an unconsumed chat input when /new interrupts preparation before parent Stop", async ({
  signal,
}) => {
  const { storePath, sessionKey, sessionId, target } = await rolloverFixture("claimed");
  const source = registerChatAbortController({
    target,
    sessionKey,
    sessionId,
    runId: "preparing-chat",
    timeoutMs: 60_000,
  });
  if (!source.registered) {
    throw new Error("Expected a new chat input");
  }
  const input = source.entry.input;
  const effect = await beginSessionEffect({
    target,
    sourceInput: input,
    onInterrupt: (reason) => source.controller.abort(reason),
  });
  const claimed = createDeferred();
  const turn = withSessionTurn(
    { sessionKey, sessionId, target, controllerInput: input },
    async (_, turnSignal) => {
      claimed.resolve();
      await once(turnSignal, "abort", { signal });
      return resolvePendingInputEndCause(turnSignal);
    },
  ).finally(() => effect.release());
  try {
    await withinTest(claimed.promise, signal);
    const reset = resetSession(storePath, sessionKey, "user-claimed");
    const [cause, result] = await withinTest(Promise.all([turn, reset]), signal);
    expect(result.resetTriggered).toBe(true);
    expect(cause).toBe("reset");
    expect(resolvePendingInputEndCause(input.abortSignal)).toBe("reset");
  } finally {
    source.cleanup();
    effect.release();
  }
});

it("preserves the rollover timeout error when /new preemption does not settle", async () => {
  const { storePath, sessionKey, sessionId, target } = await rolloverFixture("timeout");
  const operation = createReplyOperation({
    sessionKey,
    sessionId,
    target,
    resetTriggered: false,
  });
  bindSessionControllerTarget(operation, target);
  const preemptAttempted = createDeferred();
  vi.spyOn(operation, "abort").mockImplementation(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    preemptAttempted.resolve();
    return false;
  });
  const initialization = resetSession(storePath, sessionKey, "user-rollover-timeout");
  void initialization.catch(() => {});
  try {
    await preemptAttempted.promise;
    expect(isSessionMutationActive(storePath, target.aliases)).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();

    await expect(initialization).rejects.toThrow(
      `timed out draining work before reply session rollover: ${sessionKey}`,
    );
  } finally {
    operation.complete();
    await initialization.catch(() => undefined);
  }
});

it("rejects /new before interrupting a session whose saved Access is forbidden", async () => {
  const { storePath, sessionKey, sessionId, target } = await rolloverFixture("access-denied");
  await writeSessionStoreFast(storePath, {
    [sessionKey]: { sessionId, updatedAt: Date.now(), cyberAccessProgram: "daybreak_red" },
  });
  const operation = createReplyOperation({ sessionKey, sessionId, target, resetTriggered: false });
  bindSessionControllerTarget(operation, target);
  const abort = vi.spyOn(operation, "abort");
  const cfg = { session: { store: storePath }, agents: { defaults: { model: "openai/fixture" } } };
  const operatorAuthority = createTestOperatorAuthority({
    profileId: "limited-operator",
    scopes: ["operator.write"],
    rolePolicy: { sessionAccessCap: "none", sandboxRequired: false, agents: "*" },
    modelPolicy: prepareOperatorModelPolicy({ cfg, policy: { allow: ["openai/fixture"] } }),
  });
  try {
    await expect(
      initSessionState({
        ctx: {
          Body: "/new",
          RawBody: "/new",
          CommandBody: "/new",
          From: "access-user",
          To: "bot",
          ChatType: "direct",
          SessionKey: sessionKey,
          Provider: "telegram",
          Surface: "telegram",
        },
        cfg,
        operatorAuthority,
      }),
    ).rejects.toThrow("Your role doesn’t allow Daybreak Red");
    expect(abort).not.toHaveBeenCalled();
  } finally {
    operation.complete();
  }
});

it.for([false, true])(
  "waits for the writer before /new when an after-clear callback throws (delivery barrier: %s)",
  async (deliveryBarrier, { signal }) => {
    const { storePath, sessionKey, sessionId, target } = await rolloverFixture(
      deliveryBarrier ? "cleanup-after-delivery" : "cleanup-at-completion",
    );
    const operation = createReplyOperation({
      sessionKey,
      sessionId,
      target,
      resetTriggered: false,
    });
    const interrupted = createDeferred();
    const finishWriter = createDeferred();
    const effect = await beginSessionEffect({
      target,
      onInterrupt: () => {
        interrupted.resolve();
      },
    });
    const writer = effect.run(() => finishWriter.promise);
    const release = vi.fn((_sessionId: string) => effect.release());
    using warning = vi.spyOn(diagnosticLogger, "warn").mockImplementation(() => {});
    runAfterReplyOperationClear(operation, () => {
      throw new Error("private cleanup detail");
    });
    runAfterReplyOperationClear(operation, release);
    const delivery = createDeferred();
    try {
      if (deliveryBarrier) {
        operation.completeWithAfterClearBarrier(delivery.promise);
        expect(release).not.toHaveBeenCalled();
        delivery.resolve();
      } else {
        operation.complete();
      }
      await withinTest(operation.ownerSettlement, signal);
      expect(release).toHaveBeenCalledExactlyOnceWith(sessionId);
      expect(warning).toHaveBeenCalledWith("reply operation after-clear callback failed");

      // Requesting release cannot hand the session to /new while the writer is still running.
      const reset = resetSession(storePath, sessionKey, "user-after-cleanup-failure");
      expect(await withinTest(Promise.race([interrupted.promise, reset]), signal)).toBeUndefined();
      expect(isSessionMutationActive(storePath, target.aliases)).toBe(true);
      finishWriter.resolve();
      await withinTest(effect.released, signal);
      expect(await withinTest(reset, signal)).toMatchObject({ sessionId, resetTriggered: true });
    } finally {
      delivery.resolve();
      finishWriter.resolve();
      effect.release();
      await writer;
    }
  },
);
