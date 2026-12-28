import { afterEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import {
  captureChannelSessionStop,
  abortSessionRunTargetWithOutcome,
} from "../../auto-reply/reply/abort-operation.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
  loadTranscriptEvents,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import * as transcript from "../../config/sessions/session-accessor.transcript.js";
import * as rewrite from "../../config/sessions/session-message-rewrite-domain.js";
import * as sourceAuthority from "../../config/sessions/session-source-authority.js";
import * as admission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import {
  beginSessionEffect,
  runSessionMutation,
  isSessionMutationActive,
  captureSessionTarget,
} from "../../sessions/session-controller.lifecycle.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import {
  getRpcSource,
  registerRpcSource,
  retireRpcSource,
} from "../../sessions/session-controller.rpc-sources.js";
import {
  captureSessionControllerStop,
  stopSession,
} from "../../sessions/session-controller.stop.js";
import * as stateEvents from "../../sessions/session-state-events.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import * as deadlines from "../../utils/absolute-deadline.js";
import { createChatAbortSignalReason, registerChatAbortController } from "../chat-abort.js";
import { makeClient } from "../server-broadcast.test-helpers.js";
import { createDirectChatContext } from "../server-chat.agent-events.test-helpers.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { createActiveRun } from "./chat.abort.test-helpers.js";
import { expectRpcError, expectRpcResult } from "./rpc-response.test-support.js";
import * as sessionChanges from "./session-change-event.js";
import { bindInProcessRequestMutationAuthority } from "./session-mutation-guards.js";
import * as settlementOwner from "./session-run-settlement.js";
import { sessionAbortHandlers } from "./sessions-abort.js";
import { sessionCompactHandlers } from "./sessions-compact.js";
import * as runner from "./sessions-compaction-runner.js";
import { sessionRewindHandlers } from "./sessions-rewind.js";
import type { GatewayRequestContext, GatewayRequestHandlerOptions } from "./types.js";

afterEach(() => vi.restoreAllMocks());

async function prepareTranscript(state: OpenClawTestState, sessionId: string) {
  const cfg = { agents: { entries: { main: {} } } };
  await state.writeConfig(cfg);
  const scope = {
    agentId: "main",
    sessionKey: `agent:main:dashboard:${sessionId}`,
    sessionId,
    storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
  };
  await replaceSessionEntry(scope, { sessionId, updatedAt: Date.now() });
  for (const content of ["First question", "Second question", "Third question"]) {
    await appendTranscriptMessage(scope, {
      cwd: state.workspaceDir,
      message: { role: "user", content, timestamp: 1 },
    });
  }
  return {
    scope,
    context: createDirectChatContext({ getRuntimeConfig: () => cfg }),
    target: captureSessionTarget({
      storeScope: scope.storePath,
      sessionKey: scope.sessionKey,
      incarnation: sessionId,
      agentId: scope.agentId,
    }),
  };
}

function mutate(
  action: "compact" | "rewind",
  key: string,
  context: GatewayRequestContext,
  admitted = false,
  full = false,
  signal?: AbortSignal,
) {
  const respond = vi.fn();
  const method = `sessions.${action}`;
  const options: GatewayRequestHandlerOptions = {
    req: { type: "req", id: action, method },
    signal,
    params:
      action === "compact"
        ? { key, maxLines: full ? undefined : 2 }
        : { sessionKey: key, entryId: "unused-while-busy" },
    client: full ? makeClient("starter", "operator", ["operator.write"]).client : null,
    isWebchatConnect: () => false,
    respond,
    context,
  };
  const pending = (action === "compact" ? sessionCompactHandlers : sessionRewindHandlers)[method]!(
    admitted ? bindInProcessRequestMutationAuthority(options, undefined, undefined) : options,
  );
  return { respond, pending };
}

async function abort(
  context: GatewayRequestContext,
  sessionKey: string,
  runId?: string,
  caller = "starter",
  method: "chat.abort" | "sessions.abort" = "chat.abort",
) {
  const respond = vi.fn();
  const handler = method === "chat.abort" ? handleChatAbortRequest : sessionAbortHandlers[method]!;
  await handler(
    bindInProcessRequestMutationAuthority(
      {
        req: { type: "req", id: "stop", method },
        params: method === "chat.abort" ? { sessionKey, runId } : { key: sessionKey, runId },
        client: makeClient(caller, "operator", [
          caller === "admin" ? "operator.admin" : "operator.write",
        ]).client,
        isWebchatConnect: () => false,
        respond,
        context,
      },
      undefined,
      undefined,
    ),
  );
  return respond.mock.calls[0];
}

it.each(["queued", "prepare"] as const)(
  "stops %s compaction without stopping the preceding mutation",
  (phase) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { scope, context, target } = await prepareTranscript(state, "cancel-compact");
      const release = createDeferredCore();
      const holding =
        phase === "queued"
          ? runSessionMutation({ target, kind: "read-marker", run: () => release.promise })
          : undefined;
      const prepare = vi
        .spyOn(runner, "prepareGatewaySessionCompaction")
        .mockImplementation(() => new Promise(() => {}));
      const capture = () => captureSessionControllerStop({ targets: [target] }).mutations;
      try {
        for (const route of ["session", "exact", "channel", "keep-input", "foreign-input"]) {
          const { respond, pending } = mutate("compact", scope.sessionKey, context, true, true);
          const mutation = await vi.waitFor(() => {
            const current = capture()[0];
            if (!current || (phase === "prepare" && !prepare.mock.calls.length)) {
              throw new Error("Waiting for compaction");
            }
            return current;
          });
          const { runId } = mutation;
          expect(mutation.phase).toBe(holding ? "queued" : "active");
          if (route === "keep-input" || route === "foreign-input") {
            const foreign = route === "foreign-input";
            const queued = createActiveRun(scope.sessionKey, {
              ...scope,
              queued: true,
              runId: "queued-chat",
              owner: { connId: foreign ? "other-writer" : "starter" },
            });
            registerRpcSource("queued-chat", queued);
            setRuntimeConfigSnapshot(context.getRuntimeConfig());
            try {
              if (foreign) {
                const denied = await abort(context, scope.sessionKey, undefined, "invited");
                expect(denied?.[2]).toMatchObject({ message: "unauthorized" });
                expect(mutation.cancel.signal.aborted).toBe(false);
              }
              const reply = await abort(
                context,
                scope.sessionKey,
                undefined,
                "starter",
                foreign ? "chat.abort" : "sessions.abort",
              );
              expect(reply?.[1]).toEqual(
                foreign
                  ? { ok: true, aborted: true, runIds: [runId] }
                  : { ok: true, status: "aborted", abortedRunId: runId },
              );
              expect(getRpcSource("queued-chat")).toBe(queued);
              expect(queued.input.abortSignal.aborted).toBe(false);
            } finally {
              clearRuntimeConfigSnapshot();
              retireRpcSource("queued-chat", queued);
              if (!mutation.cancel.signal.aborted) {
                await abort(context, scope.sessionKey, runId);
              }
            }
          } else if (route === "channel") {
            const selected = captureChannelSessionStop({
              ...scope,
              key: scope.sessionKey,
              resolveGatewayContext: context.resolveGatewayContext,
            });
            const recordAbortTarget = vi.fn(async () => {});
            const result = await abortSessionRunTargetWithOutcome({
              recordAbortTarget,
              messageIdentity: { id: "stop" },
              capture: selected,
              commandTarget: selected,
              hookContext: { sessionKey: scope.sessionKey },
              retirements: [],
            }).completed;
            expect(result.aborted).toBe(true);
            expect(recordAbortTarget).not.toHaveBeenCalled();
            await result.settled;
          } else {
            const exact = route === "exact" ? runId : undefined;
            const denied = await abort(context, scope.sessionKey, exact, "invited");
            if (exact) {
              expect(denied?.[2]).toMatchObject({ message: "unauthorized" });
            } else {
              expect(denied?.[1]).toEqual({ ok: true, aborted: false, runIds: [] });
            }
            expect(mutation.cancel.signal.aborted).toBe(false);
            expect((await abort(context, scope.sessionKey, exact))?.[1]).toEqual({
              ok: true,
              aborted: true,
              runIds: [runId],
            });
          }
          expect(capture()).toHaveLength(0);
          await pending;
          expectRpcResult(respond, {
            ok: true,
            key: scope.sessionKey,
            compacted: false,
            reason: "Stopped before compaction finished.",
          });
          expect(isSessionMutationActive(scope.storePath, [scope.sessionKey])).toBe(
            Boolean(holding),
          );
          prepare.mockClear();
        }
        expect((await abort(context, scope.sessionKey))?.[1]).toMatchObject({
          aborted: false,
          runIds: [],
        });
      } finally {
        release.resolve();
        await holding;
      }
      await runSessionMutation({ target, run: async () => {} });
    }),
);

it.each(["before", "after", "deadline"])("settles the trim across its final grant: %s", (when) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { scope, context, target } = await prepareTranscript(state, "trim-grant");
    const before = await loadTranscriptEvents(scope);
    let stop: ReturnType<typeof stopSession> | undefined;
    const deadline = new AbortController();
    sqliteWorkerOwnerProbe.admission(admission, (request, grant, admit) => {
      if (request.stage !== "commit" || stop) {
        admit(request, grant);
        return;
      }
      const cancel = () =>
        stopSession({
          source: "client-session",
          reason: createChatAbortSignalReason("rpc", "user-stop"),
          capture: captureSessionControllerStop({ targets: [target] }),
          hookContext: { sessionKey: scope.sessionKey },
        });
      if (when === "before") {
        stop = cancel();
      }
      admit(request, grant);
      if (when === "after") {
        stop = cancel();
      } else if (when === "deadline") {
        deadline.abort(new Error("Compaction timed out"));
      }
    });
    const { pending, respond } = mutate(
      "compact",
      scope.sessionKey,
      context,
      true,
      false,
      deadline.signal,
    );
    await pending;
    const outcome = await stop?.completed;
    if (when === "before") {
      expect(outcome).toMatchObject({ aborted: true });
      expect(await loadTranscriptEvents(scope)).toEqual(before);
      expectRpcResult(respond, expect.objectContaining({ compacted: false }));
    } else {
      expect(await loadTranscriptEvents(scope)).toHaveLength(2);
      if (when === "deadline") {
        expect(deadline.signal.aborted).toBe(true);
      } else {
        expect(outcome).toMatchObject({ aborted: false, alreadyFinalizing: true });
      }
      expectRpcResult(respond, expect.objectContaining({ compacted: true, kept: 2 }));
    }
  }),
);

it.each(["worker", "source"])(
  "preserves the durable trim and freezes Stop even if %s cleanup stalls",
  (stage) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { scope, context, target } = await prepareTranscript(state, "committed-trim");
      const cfg = context.getRuntimeConfig();
      context.getRuntimeConfig = () => ({
        ...cfg,
        agents: { ...cfg.agents, defaults: { compaction: { timeoutSeconds: 1 } } },
      });
      const changed = vi.spyOn(sessionChanges, "emitSessionsChanged");
      expect((await loadTranscriptEvents(scope)).length).toBeGreaterThan(2);
      const entered = createDeferredCore();
      const resume = createDeferredCore();
      if (stage === "worker") {
        const execute = rewrite.executeSessionMessageRewriteOperation;
        vi.spyOn(rewrite, "executeSessionMessageRewriteOperation").mockImplementation(
          async (...args) => {
            const result = await execute(...args);
            if (args[2].type === "session.transcript.manualCompact") {
              entered.resolve();
              await resume.promise;
            }
            return result;
          },
        );
      } else {
        const release = sourceAuthority.releaseSessionSourceAuthorities;
        vi.spyOn(sourceAuthority, "releaseSessionSourceAuthorities").mockImplementation(
          async (...args) => {
            await release(...args);
            if (captureSessionControllerStop({ targets: [target] }).mutations.length) {
              entered.resolve();
              await resume.promise;
            }
          },
        );
      }
      const { pending, respond } = mutate("compact", scope.sessionKey, context, true);
      try {
        await awaitGateBeforeSettlement(
          entered.promise,
          Promise.resolve(pending),
          "Trim skipped release",
        );
        expect(await loadTranscriptEvents(scope)).toHaveLength(2);
        expect(respond).not.toHaveBeenCalled();
        expect((await abort(context, scope.sessionKey, undefined, "admin"))?.[1]).toEqual({
          ok: true,
          aborted: false,
          runIds: [],
        });
        await pending;
        expectRpcResult(respond, expect.objectContaining({ compacted: true, kept: 2 }));
        expect(changed).toHaveBeenCalledWith(
          context,
          expect.objectContaining({ reason: "compact", compacted: true }),
        );
        expect(context.logGateway.warn).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ stage: "trim cleanup" }),
        );
      } finally {
        resume.resolve();
        await pending;
      }
      expect(respond).toHaveBeenCalledOnce();
    }),
);

it("fences a trim that resumes after Stop acknowledged cancellation", () =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { scope, context } = await prepareTranscript(state, "late-trim");
    const before = await loadTranscriptEvents(scope);
    const entered = createDeferredCore<() => void>();
    vi.spyOn(transcript, "trimSessionTranscriptForManualCompact").mockImplementation(
      (_scope, { authority }) => {
        if (!authority) {
          throw new Error("Missing trim guard");
        }
        entered.resolve(authority.assertHostCurrent);
        return new Promise(() => {});
      },
    );
    const { pending, respond } = mutate("compact", scope.sessionKey, context, true);
    const guard = await awaitGateBeforeSettlement(
      entered.promise,
      Promise.resolve(pending),
      "Trim never started",
    );
    guard();
    expect((await abort(context, scope.sessionKey, undefined, "admin"))?.[1]).toMatchObject({
      aborted: true,
      runIds: [expect.any(String)],
    });
    expect(guard).toThrow();
    await pending;
    expectRpcResult(
      respond,
      expect.objectContaining({ compacted: false, reason: "Stopped before compaction finished." }),
    );
    expect(await loadTranscriptEvents(scope)).toEqual(before);
  }));

it.each([false, true])(
  "accounts for a confirmed native result after the cleanup deadline (replaced=%s)",
  (replaced) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { scope, context } = await prepareTranscript(state, "native-cleanup");
      const entry = {
        sessionId: scope.sessionId,
        updatedAt: 1,
        compactionCount: 2,
        totalTokens: 120,
      };
      await replaceSessionEntry(scope, entry);
      let expire: (() => void) | undefined;
      const schedule = deadlines.scheduleAbsoluteDeadline;
      vi.spyOn(deadlines, "scheduleAbsoluteDeadline").mockImplementation(
        (at, callback, now, options) => {
          if (options?.unref && !expire) {
            expire = callback;
          }
          return schedule(at, callback, now, options);
        },
      );
      vi.spyOn(runner, "prepareGatewaySessionCompaction").mockResolvedValue({ entry });
      vi.spyOn(runner, "runGatewaySessionCompaction").mockImplementation(async (params, host) => {
        host?.onTranscriptCommitted?.();
        if (replaced) {
          await replaceSessionEntry(scope, { ...entry, lifecycleRevision: "next" });
        }
        expire?.();
        expect(params.abortSignal?.aborted).toBe(true);
        return {
          ok: true,
          compacted: true,
          compactionKind: "native-harness",
          result: { tokensBefore: 120, tokensAfter: 40 },
        };
      });
      const { pending, respond } = mutate("compact", scope.sessionKey, context, true, true);
      await pending;
      expectRpcResult(
        respond,
        expect.objectContaining({
          compacted: true,
          result: { tokensBefore: 120, tokensAfter: 40 },
        }),
      );
      expect(loadSessionEntry({ ...scope, readConsistency: "latest" })).toMatchObject(
        replaced
          ? { lifecycleRevision: "next", compactionCount: 2, totalTokens: 120 }
          : { compactionCount: 3, totalTokens: 40, totalTokensFresh: true },
      );
    }),
);

it.each(["prepare", "record"] as const)("bounds a stalled %s inside the lifecycle lock", (phase) =>
  withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const { scope, context, target } = await prepareTranscript(state, "timeout-compact");
    const changed = vi.spyOn(sessionChanges, "emitSessionsChanged");
    const entered = createDeferredCore();
    const hang = () => {
      entered.resolve();
      return new Promise<never>(() => {});
    };
    if (phase === "prepare") {
      vi.spyOn(runner, "prepareGatewaySessionCompaction").mockImplementation(hang);
    } else {
      vi.spyOn(stateEvents, "recordSessionCompacted").mockImplementation(hang);
    }
    const cfg = context.getRuntimeConfig();
    context.getRuntimeConfig = () => ({
      ...cfg,
      agents: { ...cfg.agents, defaults: { compaction: { timeoutSeconds: 1 } } },
    });
    const { pending, respond } = mutate(
      "compact",
      scope.sessionKey,
      context,
      true,
      phase === "prepare",
    );
    await awaitGateBeforeSettlement(
      entered.promise,
      Promise.resolve(pending),
      "Stage never entered",
    );
    if (phase === "record") {
      const mutation = captureSessionControllerStop({ targets: [target] }).mutations[0];
      expect(mutation?.isAbortFrozen?.()).toBe(true);
      expect((await abort(context, scope.sessionKey, mutation?.runId, "admin"))?.[1]).toEqual({
        ok: true,
        aborted: false,
        runIds: [],
      });
    }
    await pending;
    if (phase === "prepare") {
      expectRpcError(respond, { code: "UNAVAILABLE", message: "Compaction timed out" });
    } else {
      expectRpcResult(respond, expect.objectContaining({ ok: true, compacted: true, kept: 2 }));
      expect(changed).toHaveBeenCalledWith(
        context,
        expect.objectContaining({ reason: "compact", compacted: true }),
      );
      expect(context.logGateway.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ stage: "record" }),
      );
    }
    await runSessionMutation({ target, run: async () => {} });
  }),
);

function observeSettlement(fakeTime = false) {
  const entered = createDeferredCore();
  const settle = settlementOwner.waitForTerminalSessionRunSettlement;
  let settled: boolean | undefined;
  vi.spyOn(settlementOwner, "waitForTerminalSessionRunSettlement").mockImplementation((params) => {
    if (fakeTime) {
      vi.useFakeTimers();
    }
    const result = settle(params).then((value) => {
      settled = value;
      return value;
    });
    entered.resolve();
    return result;
  });
  return { entered: entered.promise, result: () => settled };
}

it.each(["committed", "failed"] as const)(
  "waits for a %s reply owner to finish its transcript write before compacting",
  (outcome) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { scope, context, target } = await prepareTranscript(state, "terminal-compact");
      const operation = createReplyOperation({
        ...scope,
        target,
        resetTriggered: false,
      });
      if (outcome === "failed") {
        operation.fail("run_failed");
      } else {
        operation.freezeAbort();
      }
      const waiting = observeSettlement();
      const { respond, pending: compact } = mutate("compact", scope.sessionKey, context, true);
      try {
        await awaitGateBeforeSettlement(
          waiting.entered,
          Promise.resolve(compact),
          "Compaction returned before joining the terminal reply owner",
        );
        await appendTranscriptMessage(scope, {
          cwd: state.workspaceDir,
          message: { role: "assistant", content: "Final answer", timestamp: 2 },
        });
        expect(respond).not.toHaveBeenCalled();
        operation.complete();
        await compact;
        expectRpcResult(respond, expect.objectContaining({ compacted: true, kept: 2 }));
        expect(await loadTranscriptEvents(scope)).toContainEqual(
          expect.objectContaining({
            message: expect.objectContaining({ content: "Final answer" }),
          }),
        );
      } finally {
        operation.complete();
        await compact;
      }
    }),
);

it.each(["compact", "rewind"] as const)(
  "refuses %s immediately when a newer live admission coexists with an older terminal writer",
  (action) =>
    withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      const { scope, context, target } = await prepareTranscript(state, "live-settlement");
      const terminal = registerChatAbortController({
        runId: "older-terminal",
        ...scope,
        target,
        timeoutMs: 60_000,
        projectSessionActive: false,
      });
      if (!terminal.entry) {
        throw new Error("Missing terminal registration");
      }
      terminal.entry.adapter.projectSessionTerminalObservedAt = Date.now();
      const live = await beginSessionEffect({
        scope: scope.storePath,
        identities: [scope.sessionKey, scope.sessionId],
        assertAllowed: () => {},
      });
      const settlement = observeSettlement(true);
      const { respond, pending: mutation } = mutate(action, scope.sessionKey, context);
      try {
        await awaitGateBeforeSettlement(
          settlement.entered,
          Promise.resolve(mutation),
          "Mutation skipped settlement",
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(settlement.result()).toBe(false);
        vi.useRealTimers();
        await mutation;
        expectRpcError(respond, {
          message: expect.stringContaining(
            action === "compact" ? "has an active run" : "while the agent is working",
          ),
        });
        expect(live.isActive()).toBe(true);
        expect(getRpcSource("older-terminal")).toBe(terminal.entry);
      } finally {
        terminal.cleanup();
        live.release();
        if (vi.isFakeTimers()) {
          await vi.advanceTimersByTimeAsync(0);
        }
        vi.useRealTimers();
        await mutation;
      }
    }),
);
