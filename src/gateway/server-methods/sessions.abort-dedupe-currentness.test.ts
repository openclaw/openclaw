// oxfmt-ignore
import { useChatAbortRegistryFixture } from "./chat.abort-registry.test-support.js";
import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  deleteSession,
  getSession,
  waitForExecSession,
  type ProcessSession,
} from "../../agents/bash-process-registry.js";
import type { AgentCommandDeliveryResult } from "../../agents/command/delivery-result.js";
import type { AgentCommandOpts } from "../../agents/command/types.js";
import { createLazyExecTool } from "../../agents/lazy-exec-tool.js";
import { getRuntimeConfig } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { getAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { usePreparedGatewayShellPath } from "../../infra/gateway-shell-path.test-support.js";
import { getProcessSupervisor } from "../../process/supervisor/index.js";
import { updateRpcSourceSessionId } from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { getAgentJobSession, waitForAgentJob } from "../agent-turn/agent-job.js";
import { dispatchAgentRunFromGateway } from "../agent-turn/agent-run-dispatch.js";
import { registerChatAbortController } from "../chat-abort.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { cancelGatewayWorkerSessionWork } from "../server-worker-placement-cancel.js";
import { sharingPolicyClient } from "../session-sharing.test-utils.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import { claimRpcSourceForTest } from "../test-helpers.rpc-source.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { captureRpcTargetForTest } from "./rpc-source-fixtures.test-support.js";
import { sessionAbortHandlers } from "./sessions-abort.js";
import { stopSession } from "./sessions.abort-lifecycle.test-support.js";
import type { RespondFn } from "./types.js";

usePreparedGatewayShellPath();

const fixture = useChatAbortRegistryFixture();
type CommandReply = Pick<AgentCommandDeliveryResult, "payloads"> & {
  meta: Partial<AgentCommandDeliveryResult["meta"]>;
};

const dispatchMocks = vi.hoisted(() => ({
  agentCommand: vi.fn<(options: AgentCommandOpts) => Promise<CommandReply>>(),
}));
vi.mock("../../commands/agent.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../commands/agent.js")>()),
  agentCommandFromGatewayIngress: dispatchMocks.agentCommand,
}));

async function abortTarget(id = "abort-receipt") {
  const scope = { agentId: "main", sessionKey: `agent:main:${id}`, sessionId: id };
  const runId = `run-${id}`;
  const context = createDirectChatContext({ getRuntimeConfig });
  await replaceSessionEntry(scope, { sessionId: scope.sessionId, updatedAt: 1 });
  const sourceTarget = await withGatewaySessionEntry(
    scope.sessionKey,
    { agentId: scope.agentId },
    (session) => captureRpcTargetForTest({ ...scope, storeScope: session.storePath }),
  );
  const register = (options: Partial<Parameters<typeof registerChatAbortController>[0]> = {}) =>
    registerChatAbortController({
      target: sourceTarget,
      ...scope,
      runId,
      timeoutMs: 60_000,
      ...options,
    });
  return { scope, runId, key: `agent:${runId}`, context, register };
}

async function startExecution(
  registration: ReturnType<typeof registerChatAbortController>,
  releaseOnAbort = false,
) {
  const entry = expectDefined(registration.entry, "registered RPC source");
  const release = await claimRpcSourceForTest(entry);
  if (releaseOnAbort) {
    registration.controller.signal.addEventListener("abort", release, { once: true });
  }
  registration.initializeTiming();
  expect(registration.markExecutionStarted()).toBe(true);
  return release;
}

function expectStopped(respond: RespondFn, runId: string) {
  expect(respond).toHaveBeenCalledExactlyOnceWith(
    true,
    { ok: true, abortedRunId: runId, status: "aborted" },
    undefined,
    undefined,
  );
}

it.each([
  { method: "sessions.abort", hidden: false, rotated: false },
  { method: "sessions.abort", hidden: false, rotated: true },
  { method: "chat.abort", hidden: false, rotated: false },
  { method: "chat.abort", hidden: false, rotated: true },
  { method: "chat.abort", hidden: true, rotated: false },
] as const)(
  "$method stops direct-agent residual exec without rewriting its completed receipt (hidden=$hidden, new session id=$rotated)",
  async ({ method, hidden, rotated }) => {
    const { scope, runId, key, context, register } = await abortTarget(
      `${method}-${hidden}-${rotated}`,
    );
    const ownerDeviceId = "completed-exec-owner";
    const registration = register({ ownerDeviceId, controlUiVisible: !hidden });
    const releaseExecution = await startExecution(registration);
    let processSession: ProcessSession | undefined;
    const terminalReply = { disposition: "visible" as const, text: "Still running." };
    const emitFinal = vi.fn();
    try {
      dispatchMocks.agentCommand.mockImplementationOnce(async (options) => {
        const tool = createLazyExecTool({
          ...scope,
          runId,
          config: getRuntimeConfig(),
          host: "gateway",
          mode: "full",
          ask: "off",
          cwd: fixture.stateDir,
          scopeKey: scope.sessionKey,
          allowBackground: true,
          notifyOnExit: false,
          preparedStoreEnvironment: {},
        });
        const result = await tool.execute(
          "residual-command",
          {
            command: `node -e "require('fs').watch('.', () => {})"`,
            yieldMs: 10,
            timeoutSeconds: 60,
          },
          options.abortSignal,
        );
        const details = asOptionalRecord(result.details);
        if (details?.status !== "running" || typeof details.sessionId !== "string") {
          throw new Error("Expected an ordinary command to yield its process handle");
        }
        processSession = expectDefined(getSession(details.sessionId), "running ordinary command");
        return { payloads: [], meta: { terminalReply } };
      });
      await withEnvAsync({ OPENCLAW_EXEC_SHELL_SNAPSHOT: "0" }, () =>
        dispatchAgentRunFromGateway({
          admittedRunEntry: registration.entry,
          ingressOpts: {
            ...scope,
            runId,
            message: "Start a command and return while it is still running.",
            allowModelOverride: false,
            abortSignal: registration.controller.signal,
          },
          runId,
          dedupeKeys: [key],
          abortController: registration.controller,
          cleanupAbortController: () => {
            releaseExecution();
            registration.cleanup();
          },
          io: { emitAcceptance: vi.fn(), emitFinal },
          context,
        }),
      );
      expect(emitFinal).toHaveBeenCalledWith(
        [true, expect.objectContaining({ status: "ok" }), undefined],
        expect.objectContaining({ runId }),
      );
      const command = expectDefined(processSession, "direct Gateway command process");
      const receipt = expectDefined(context.dedupe.get(key), "completed model receipt");
      const completion = () => waitForAgentJob({ runId, source: "agent", timeoutMs: 0 });
      const completed = await completion();
      expect(completed).toMatchObject({ status: "ok", terminalReply });
      expect(rpcSourceTesting.size).toBe(0);
      expect(command.exited).toBe(false);
      const stop = async (deviceId: string, exact = true) => {
        const respond = vi.fn<RespondFn>();
        const handler =
          method === "chat.abort" ? handleChatAbortRequest : sessionAbortHandlers[method]!;
        await handler({
          req: { type: "req", id: "stop-completed-exec", method },
          params:
            method === "chat.abort"
              ? { sessionKey: scope.sessionKey, ...(exact ? { runId } : {}) }
              : { key: scope.sessionKey },
          context,
          client: sharingPolicyClient({ deviceId }),
          respond,
          isWebchatConnect: () => false,
        });
        return respond;
      };
      if (hidden) {
        const preserved = await stop(ownerDeviceId, false);
        expect(preserved).toHaveBeenCalledExactlyOnceWith(true, {
          ok: true,
          aborted: false,
          runIds: [],
        });
        expect(command.exited).toBe(false);
        expect(command.cancellationRequested).not.toBe(true);
      }
      if (method === "chat.abort") {
        const denied = await stop("unrelated-device");
        expect(denied).toHaveBeenCalledExactlyOnceWith(
          false,
          undefined,
          expect.objectContaining({ code: "INVALID_REQUEST", message: "unauthorized" }),
        );
        expect(command.exited).toBe(false);
        expect(command.cancellationRequested).not.toBe(true);
        expect(context.dedupe.get(key)).toBe(receipt);
      }
      if (rotated) {
        const sessionId = `${scope.sessionId}-next`;
        await replaceSessionEntry(scope, { sessionId, updatedAt: 2 });
        await cancelGatewayWorkerSessionWork(context, {
          sessionId,
          sessionKeys: [scope.sessionKey],
          agentId: scope.agentId,
          assertCurrent() {},
        });
        expect(command.exited).toBe(false);
        expect(command.cancellationRequested).not.toBe(true);
      }
      const stopped = await stop(ownerDeviceId, !rotated);
      expect(stopped).toHaveBeenCalledOnce();
      expect(stopped.mock.calls[0]?.slice(0, 2)).toEqual([
        true,
        method === "chat.abort"
          ? { ok: true, aborted: true, runIds: [runId] }
          : { ok: true, abortedRunId: runId, status: "aborted" },
      ]);
      expect(command).toMatchObject({ exited: true, exitReason: "manual-cancel" });
      expect(command.finalizationFailed).not.toBe(true);
      expect(context.dedupe.get(key)).toBe(receipt);
      expect(await completion()).toEqual(completed);
    } finally {
      releaseExecution();
      registration.cleanup();
      if (processSession) {
        getProcessSupervisor().cancel(processSession.id, "manual-cancel");
        await waitForExecSession(processSession);
        deleteSession(processSession.id);
      }
    }
  },
);

it("sessions.abort preserves queue metadata for an undispatched agent receipt", async () => {
  const { scope, runId, key, context, register } = await abortTarget("queued-abort-receipt");
  const registration = register({ kind: "agent" });
  registration.initializeTiming();
  const respond = vi.fn<RespondFn>();
  try {
    await stopSession(scope.sessionKey, respond, context, { runId }, null);
    expectStopped(respond, runId);
    expect(context.dedupe.get(key)?.payload).toMatchObject({
      runId,
      status: "timeout",
      stopReason: "rpc",
      timeoutPhase: "queue",
      providerStarted: false,
    });
  } finally {
    registration.cleanup();
  }
});

it("sessions.abort records the rotated RPC source identity on its terminal receipt", async () => {
  const { scope, runId, context, register } = await abortTarget("rotated-abort-receipt");
  const rotatedSessionId = "rotated-abort-receipt-session";
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  const registration = register({ lifecycleGeneration, kind: "chat-send" });
  const entry = expectDefined(registration.entry, "registered RPC source");
  const releaseExecution = await startExecution(registration, true);
  await replaceSessionEntry(scope, { sessionId: rotatedSessionId, updatedAt: 2 });
  updateRpcSourceSessionId(entry, rotatedSessionId);
  context.chatRunState.getOrCreate(runId).buffer = "Rotated abort partial";
  const respond = vi.fn<RespondFn>();
  try {
    await stopSession(scope.sessionKey, respond, context, { runId }, null);
    expectStopped(respond, runId);
    const expectedSession = {
      ...scope,
      sessionId: rotatedSessionId,
      lifecycleGeneration,
    };
    expect(getAgentJobSession(runId, "chat")).toEqual(expectedSession);
  } finally {
    releaseExecution();
    registration.cleanup();
    context.chatRunState.clearRun(runId);
  }
});
