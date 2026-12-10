// Preserve registry mocks before the cancellation entrypoints load.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import { withWorkerPreload } from "../../../test/helpers/runtime-preload.js";
import * as subagentKill from "../../agents/subagents/registry/subagent-control-kill.js";
import { getRuntimeConfig } from "../../config/config.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { registerWorkerInferenceSessionControl } from "../worker-environments/inference-control-internal.js";
import {
  handleChatAbortRequest,
  handleChatAbortRequestWithLifecycle,
} from "./chat-abort-handler.js";
import {
  armTestProducer,
  createAbortTestRunState,
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

vi.mock("../../infra/worker-cpu.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../infra/worker-cpu.js")>();
  const trigger =
    "CREATE TEMP TRIGGER IF NOT EXISTS reject_abort_reply BEFORE INSERT ON transcript_events " +
    "WHEN json_extract(NEW.event_json, '$.message.openclawAbort.runId') = 'run-save-failure' " +
    "BEGIN SELECT RAISE(ABORT, 'fixture transcript write failed'); END";
  // Install the fault on the writing connection after canonical schema admission.
  const preload = `
    import { DatabaseSync } from "node:sqlite";
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql) {
      if (sql.startsWith('insert into "transcript_events"')) {
        this.exec(${JSON.stringify(trigger)});
      }
      return prepare.call(this, sql);
    };
  `;
  return {
    ...actual,
    createCpuTrackedWorker(
      ...[filename, options]: Parameters<typeof actual.createCpuTrackedWorker>
    ) {
      return actual.createCpuTrackedWorker(filename, withWorkerPreload(options, preload));
    },
  };
});

const fixture = useChatAbortRegistryFixture();

async function queueCollector(sessionKey: string, groupId: string, runId: string) {
  fixture.queueRun({
    groupId,
    runId,
    start: vi.fn(async () => {}),
    activeRunIds: ["occupied-slot"],
  });
  await fixture.registerRun({
    runId,
    childSessionKey: sessionKey,
    childAgentId: "main",
    sessionEntry: loadSessionEntry({ agentId: "main", sessionKey }),
    requesterSessionKey: "agent:main:main",
    requesterDisplayKey: "main",
    task: "queued collector",
    queued: true,
    expectsCompletionMessage: false,
  });
  await fixture.settle();
}

it.each([false, true])(
  "preserves queued worker persistence failure with killFailure=%s",
  async (killFails) => {
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:subagent:queued-worker-failure",
      sessionId: "queued-worker-failure-session",
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
    await queueCollector(scope.sessionKey, "queued-worker-failure", "queued-collector");
    const killFailure = new Error("collector cancellation failed");
    const workerFailure = new Error("worker cancellation persistence failed", {
      cause: new SqliteWorkerError("worker result lost", "outcome-unknown"),
    });
    const service = {};
    registerWorkerInferenceSessionControl(service, {
      hasSession: () => true,
      reserveSessionDrain: () => {
        throw new Error("unexpected drain reservation");
      },
      resolveSessionTargetForRunId: () => undefined,
      captureSessionCancellation: () => ({
        runIds: ["worker-run"],
        settled: Promise.resolve(),
        executing: false,
        cancel: (control) => {
          control?.assertCurrent?.();
          control?.onCancelled?.("worker-run");
          return Promise.reject(workerFailure);
        },
      }),
    });
    const active = createActiveRun(scope.sessionKey, scope);
    const context = createChatAbortContext({
      getRuntimeConfig,
      workerEnvironmentService: service,
      sources: [["worker-run", active]],
    });
    const kill = vi
      .spyOn(subagentKill, "killSubagentRunAdmin")
      .mockImplementationOnce(async (params, control) => {
        await control?.prepareRead?.();
        await control?.beforeSessionKill?.();
        if (killFails) {
          throw killFailure;
        }
        const result = { found: false, killed: false } as const;
        params.onResult?.(result);
        return result;
      });
    const respond = vi.fn();
    try {
      const pending = invokeChatAbortHandler({
        handler: (options) =>
          handleChatAbortRequestWithLifecycle(options, { cascadeDescendants: true }),
        context,
        request: { sessionKey: scope.sessionKey },
        client: { connect: { scopes: ["operator.admin"] } },
        respond,
      });
      if (killFails) {
        await expect(pending).rejects.toMatchObject({ errors: [killFailure, workerFailure] });
      } else {
        await expect(pending).rejects.toBe(workerFailure);
      }
      expect(active.input.abortSignal.aborted).toBe(true);
      expect(kill).toHaveBeenCalledOnce();
      expect(respond).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  },
);

it.each(["run", "session"] as const)(
  "reports a failed SQLite append through the chat error event (%s Stop)",
  async (route) => {
    const scope = {
      agentId: "main",
      sessionKey: "agent:main:subagent:save-warning",
      sessionId: "save-warning-session",
    };
    await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: Date.now() });
    const runId = "run-save-failure";
    const active = createActiveRun(scope.sessionKey, scope);
    const context = createChatAbortContext({
      getRuntimeConfig,
      getSessionEventSubscriberConnIds: () => new Set(),
      sources: [[runId, active]],
      chatRunState: createAbortTestRunState([[runId, { buffer: "Already streamed reply" }]]),
    });
    armTestProducer(context, runId, active);
    const respond = await invokeChatAbortHandler({
      handler: handleChatAbortRequest,
      context,
      client: { connId: "save-warning-owner", connect: { scopes: ["operator.admin"] } },
      request: { sessionKey: scope.sessionKey, ...(route === "run" ? { runId } : {}) },
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ aborted: true }));
    await expect(active.adapter.abortedPartialSave).resolves.toContain(
      "could not be saved to history",
    );
    // The fixture's SQLite trigger, not snapshot preparation, refused the write.
    expect(context.logGateway.warn).toHaveBeenCalledWith(
      expect.stringContaining("fixture transcript write failed"),
    );
    expect(context.broadcast).toHaveBeenCalledWith(
      "chat",
      expect.objectContaining({
        runId,
        state: "error",
        stopReason: "aborted-partial-persistence-failed",
      }),
      expect.anything(),
    );
    expect(JSON.stringify(await loadTranscriptEvents(scope))).not.toContain(
      "Already streamed reply",
    );
  },
);
