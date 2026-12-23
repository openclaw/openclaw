import { expect, it, vi } from "vitest";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  createHistoryEventHandler,
  emitAgentEvent,
} from "../server-chat.agent-events.test-helpers.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import { seedHistorySession } from "./chat-history-fixtures.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatRpc } from "./chat-rpc-fixture.test-support.js";
import { registerActiveRpcSourceForTest } from "./rpc-source-fixtures.test-support.js";
import { emitSessionsChanged } from "./session-change-event.js";
import { identifiedClient } from "./sessions-read-cache.test-support.js";

it("moves only the requested live turn and stops it without stopping the next turn", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const scope = await seedHistorySession("background", {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "other" },
    });
    const context = await createHistoryReadContext({
      getSessionEventSubscriberConnIds: () => new Set(["starter"]),
    });
    const owner = { ...identifiedClient("starter"), connId: "starter" };
    const other = { ...identifiedClient("other"), connId: "other" };
    const runId = "inventory";
    const params = { ...scope, runId };
    const label = "Count the boxes.";
    const target = await withGatewaySessionEntry(
      scope.sessionKey,
      { agentId: scope.agentId },
      (session) => ({ ...scope, storeScope: session.storePath }),
    );
    const first = await registerActiveRpcSourceForTest(
      runId,
      {
        kind: "chat-send",
        requester: { connectionId: owner.connId },
        backgroundInput: { messageId: "first-input", label: () => label },
      },
      target,
    );
    const abort = vi.fn();
    const handle = {
      ...createEmbeddedRunHandle({ runId, abort }),
      canMoveToBackground: () => true,
      saveBackgroundShellCalls: vi.fn(async () => {}),
      moveToBackground: vi.fn(() => {
        emitSessionsChanged(context, { ...scope, reason: "update" }, { accessChanged: false });
        return true;
      }),
    };
    attachActiveEmbeddedRun(
      scope.sessionId,
      handle,
      scope.sessionKey,
      undefined,
      scope.agentId,
      first.input.claim?.operation,
    );
    context.chatRunState.registry.add(runId, { sessionKey: scope.sessionKey, clientRunId: runId });
    const events = await createHistoryEventHandler(context);
    try {
      const readOnly = { ...owner, connect: { ...owner.connect, scopes: ["operator.read"] } };
      expect((await chatRpc(context, readOnly, "chat.background", params))[0]).toBe(false);
      expect(
        (await chatRpc(context, owner, "chat.background", { ...params, sessionId: "old" }))[0],
      ).toBe(false);
      for (const method of ["chat.abort", "chat.background"]) {
        expect(await chatRpc(context, other, method, params)).toMatchObject([
          false,
          undefined,
          { code: "INVALID_REQUEST", message: "unauthorized" },
        ]);
      }
      expect(handle.moveToBackground).not.toHaveBeenCalled();
      await emitAgentEvent(events, runId, "run_status", {
        phase: "waiting_for_model",
        reason: "response",
      });
      expect(context.broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({ runId, state: "status" }),
        expect.anything(),
      );
      const status = vi.mocked(context.broadcast).mock.calls.find(([event]) => event === "chat");
      expect(status?.[1]).not.toHaveProperty("canMoveToBackground");
      const readHistory = (reader = owner) =>
        chatRpc(context, reader, "chat.history", { sessionKey: scope.sessionKey });
      expect((await readHistory())[1]).toMatchObject({
        inFlightRun: { runId, canMoveToBackground: true },
      });
      expect((await readHistory(other))[1]).not.toHaveProperty("inFlightRun.canMoveToBackground");
      handle.saveBackgroundShellCalls.mockRejectedValueOnce(new Error("write failed"));
      expect((await chatRpc(context, owner, "chat.background", params))[0]).toBe(false);
      expect(handle.moveToBackground).not.toHaveBeenCalled();
      expect((await readHistory())[1]).toMatchObject({
        inFlightRun: { runId, canMoveToBackground: true },
      });
      const moved = [true, { moved: true, runs: [{ runId, label }] }];
      expect(await chatRpc(context, owner, "chat.background", params)).toEqual(moved);
      expect(context.broadcastToConnIds).toHaveBeenCalledWith(
        "sessions.changed",
        expect.objectContaining({ sessionKey: scope.sessionKey, reason: "chat.background" }),
        new Set(["starter"]),
        expect.anything(),
      );
      vi.mocked(context.broadcast).mockClear();
      await emitAgentEvent(events, runId, "assistant", { text: "Working" }, { seq: 2 });
      expect(context.broadcast).not.toHaveBeenCalled();
      const history = await readHistory();
      expect(history[1]).toMatchObject({
        backgroundRuns: [{ runId, label }],
        sessionInfo: { hasActiveRun: false, activeRunIds: [] },
      });
      expect(history[1]).not.toHaveProperty("inFlightRun");
      expect((await readHistory(other))[1]).toMatchObject({
        backgroundRuns: [{ runId, label, canStop: false }],
      });
      const next = await registerActiveRpcSourceForTest("next", { kind: "chat-send" }, target);
      expect(await chatRpc(context, owner, "chat.background", params)).toEqual(moved);
      expect(handle.moveToBackground).toHaveBeenCalledOnce();
      expect(await chatRpc(context, owner, "chat.abort", params)).toMatchObject([
        true,
        { aborted: true, runIds: [runId] },
      ]);
      expect(first.input.abortSignal.aborted).toBe(true);
      expect(abort).toHaveBeenCalledOnce();
      expect(next.input.abortSignal.aborted).toBe(false);
    } finally {
      await events.dispose();
      detachActiveEmbeddedRun(scope.sessionId, handle);
    }
  }));
