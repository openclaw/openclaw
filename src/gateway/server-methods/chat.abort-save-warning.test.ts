// Preserve registry mocks before the cancellation entrypoints load.
// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expect, it, vi } from "vitest";
import * as subagentKill from "../../agents/subagents/registry/subagent-control-kill.js";
import { getRuntimeConfig } from "../../config/config.js";
import { loadSessionEntry, replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { SqliteWorkerError } from "../../infra/sqlite-worker-contract.js";
import { registerWorkerInferenceSessionControl } from "../worker-environments/inference-control-internal.js";
import { handleChatAbortRequestWithLifecycle } from "./chat-abort-handler.js";
import {
  createActiveRun,
  createChatAbortContext,
  invokeChatAbortHandler,
} from "./chat.abort.test-helpers.js";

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
