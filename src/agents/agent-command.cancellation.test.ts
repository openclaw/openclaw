import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  nextEventLoopTurn,
  withinTest,
} from "../../test/helpers/promise.js";
import { admitReplyTurn } from "../auto-reply/reply/reply-turn-admission.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { runExclusiveSessionStoreWrite } from "../config/sessions/store-writer.js";
import { withSessionTurn } from "../sessions/session-controller.admission.js";
import { getCurrentSessionControllerOwner as currentOwner } from "../sessions/session-controller.context.js";
import * as controllerDiagnostics from "../sessions/session-controller.diagnostics.js";
import { runInDetachedAsyncContext } from "../shared/detached-async-context.js";
import {
  agentCommand,
  agentCommandFromGatewayIngress,
  GATEWAY_INGRESS_ARGS,
  compactionTestRuntime as runtime,
  compactionTestState as state,
  makeCompactionResult,
  registerAgentCommandCompactionTestHooks,
  requireCompactionStorePath,
} from "./agent-command.compaction.test-support.js";
import { ensureAgentWorkspace } from "./workspace.js";
import * as worktrees from "./worktrees/run-lease.js";

afterEach(() => clearRuntimeConfigSnapshot());

registerAgentCommandCompactionTestHooks();

beforeEach(() => setRuntimeConfigSnapshot(expectDefined(state.cfg, "compaction fixture config")));

type Owner = NonNullable<ReturnType<typeof currentOwner>>;
const identity = { sessionId: "outer", sessionKey: "agent:main:explicit:outer" };
const commandOptions = { ...identity, message: "test" };
const result = (sessionId: string) =>
  makeCompactionResult({ sessionId, text: "done", runner: "embedded" });

async function withCommandTarget(run: (owner: Owner) => Promise<void>) {
  const target = { ...identity, agentId: "main", storePath: requireCompactionStorePath() };
  await runtime.replaceSessionEntry(target, { sessionId: target.sessionId, updatedAt: Date.now() });
  return withSessionTurn(target, (operation) =>
    run(expectDefined(operation, "outer command owner")),
  );
}

it.each(["owned", "detached"] as const)("scopes %s command identity", async (ownership) => {
  const reportedId = "reported";
  const onSessionIdChanged = vi.fn();

  await withCommandTarget(async (outer) => {
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      expect(currentOwner()).toBe(ownership === "owned" ? outer : undefined);
      params.opts.onSessionIdChanged?.(reportedId);
      return result(params.sessionId);
    });

    await agentCommand({
      ...commandOptions,
      ...(ownership === "detached" ? { sessionEffects: "internal" as const } : {}),
      onSessionIdChanged,
    });

    expect(state.runAgentAttemptMock).toHaveBeenCalledOnce();
    expect(onSessionIdChanged).toHaveBeenCalledExactlyOnceWith(reportedId);
    expect(currentOwner()).toBe(outer);
    expect(outer.sessionId).toBe(ownership === "owned" ? reportedId : identity.sessionId);
    expect(outer.hasOwnedSessionId(reportedId)).toBe(ownership === "owned");
    expect(outer).toMatchObject({ abortSignal: { aborted: false }, result: null });
  });
});

it("lets the memory flush before compaction report to the command turn's watchdog", async () => {
  await withCommandTarget(async (outer) => {
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      await params.beforeRecoveryCompaction?.({
        sessionId: params.sessionId,
        provider: "openai",
        model: "gpt-5.5",
        authProfileIdSource: "auto",
        contextTokenBudget: 100_000,
      });
      return result(params.sessionId);
    });

    await agentCommand(commandOptions);

    const flush = expectDefined(state.runMemoryFlushIfNeededMock.mock.calls[0]?.[0], "flush");
    expect(flush.watchdog).toBe(outer.watchdog);
    expect(flush.replyOperation).toBeUndefined();
  });
});

it.each(["revoked while queued", "revoked after starting"] as const)(
  "checks ingress authority at turn admission (%s)",
  async (scenario) => {
    const queued = createDeferred();
    const revoked = new Error("Node pairing removed");
    let sourceCurrent = true;
    const assertTurnAdmissionCurrent = vi.fn(() => {
      if (!sourceCurrent) {
        throw revoked;
      }
    });
    const claimLog = vi.spyOn(controllerDiagnostics, "logSessionControllerSourceClaim");
    claimLog.mockImplementation((input, status) => {
      if (status === "waiting" && input.mailbox.key === identity.sessionKey) {
        queued.resolve();
      }
    });
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      sourceCurrent = false;
      return result(params.sessionId);
    });
    let command: Promise<unknown> | undefined;
    try {
      await withCommandTarget(async () => {
        const opts = {
          ...commandOptions,
          allowModelOverride: false,
          assertTurnAdmissionCurrent,
        };
        command = runInDetachedAsyncContext(() =>
          agentCommandFromGatewayIngress(opts, ...GATEWAY_INGRESS_ARGS),
        );
        void command.catch(() => {});
        await awaitGateBeforeSettlement(queued.promise, command, "Ingress did not queue");
        expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
        expect(assertTurnAdmissionCurrent).not.toHaveBeenCalled();
        if (scenario === "revoked while queued") {
          sourceCurrent = false;
        }
      });
      if (scenario === "revoked while queued") {
        await expect(command).rejects.toBe(revoked);
        expect(state.runMemoryFlushIfNeededMock).not.toHaveBeenCalled();
        expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
      } else {
        await expect(command).resolves.toBeDefined();
        expect(state.runAgentAttemptMock).toHaveBeenCalledOnce();
      }
      expect(assertTurnAdmissionCurrent).toHaveBeenCalledOnce();
    } finally {
      claimLog.mockRestore();
      await command?.catch(() => {});
    }
  },
);

it("admits a new reply after the watchdog stops a stalled workspace lookup", async () => {
  const entered = createDeferred<Owner>();
  const release = createDeferred();
  using lookup = vi.spyOn(worktrees, "resolveWorktreeForPath").mockImplementationOnce(async () => {
    entered.resolve(expectDefined(currentOwner(), "queued command"));
    await release.promise;
    return undefined;
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  const command = withCommandTarget(async (owner) => {
    await agentCommandFromGatewayIngress(
      { ...commandOptions, allowModelOverride: false, abortSignal: owner.abortSignal },
      ...GATEWAY_INGRESS_ARGS,
    );
  });
  const outcome = command.catch((error: unknown) => error);
  try {
    const owner = await awaitGateBeforeSettlement(entered.promise, command, "Lookup did not start");
    expect(owner.phase).toBe("queued");
    vi.setSystemTime(owner.watchdog.snapshot().semanticDeadlineAtMs);
    await owner.watchdog.tick();
    expect(owner.result).toMatchObject({ kind: "failed", code: "run_stalled" });
    await nextEventLoopTurn();
    const next = await admitReplyTurn({
      ...identity,
      agentId: "main",
      storePath: requireCompactionStorePath(),
      kind: "visible",
      resetTriggered: false,
      waitForActive: false,
    });
    if (next.status === "owned") {
      next.operation.complete();
    }
    expect(next.status).toBe("owned");
  } finally {
    vi.useRealTimers();
    release.resolve();
    await outcome;
  }
  await lookup.mock.results[0]?.value;
  expect(state.runAgentAttemptMock).not.toHaveBeenCalled();
  expect(ensureAgentWorkspace).not.toHaveBeenCalled();
});

it("starts a command while a different session holds its store writer", async ({ signal }) => {
  await withCommandTarget(async () => {
    const entered = createDeferred();
    const release = createDeferred();
    const writer = runExclusiveSessionStoreWrite(
      requireCompactionStorePath(),
      async () => {
        entered.resolve();
        await release.promise;
      },
      { identities: ["agent:main:other"] },
    );
    await entered.promise;
    state.runAgentAttemptMock.mockResolvedValueOnce(result(identity.sessionId));
    const command = agentCommand(commandOptions);
    try {
      await withinTest(command, signal);
      expect(state.runAgentAttemptMock).toHaveBeenCalledOnce();
    } finally {
      release.resolve();
      await Promise.allSettled([writer, command]);
    }
  });
});

it("cancels a nested command without aborting its outer turn", async () => {
  const caller = new AbortController();
  const reason = new Error("nested command cancelled");
  const entered = createDeferred();
  const release = createDeferred();
  let attemptSignal: AbortSignal | undefined;

  await withCommandTarget(async (outer) => {
    state.runAgentAttemptMock.mockImplementationOnce(async (params) => {
      expect(currentOwner()).toBe(outer);
      attemptSignal = params.opts.abortSignal;
      entered.resolve();
      await release.promise;
      attemptSignal?.throwIfAborted();
      return result(params.sessionId);
    });
    const command = agentCommand({ ...commandOptions, abortSignal: caller.signal });
    const outcome = command.catch((error: unknown) => error);
    try {
      await awaitGateBeforeSettlement(entered.promise, command, "Runtime did not start");
      caller.abort(reason);
      expect(attemptSignal?.aborted).toBe(true);
      expect(attemptSignal?.reason).toBe(reason);
      expect(outer).toMatchObject({ abortSignal: { aborted: false }, result: null });
      release.resolve();
      expect(await outcome).toBe(reason);
      expect(currentOwner()).toBe(outer);
      expect(outer).toMatchObject({ abortSignal: { aborted: false }, result: null });
    } finally {
      caller.abort(reason);
      release.resolve();
      await outcome;
    }
  });
});
