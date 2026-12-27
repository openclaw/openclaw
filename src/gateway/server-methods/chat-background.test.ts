import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { registerSubagentRun } from "../../agents/subagents/registry/subagent-registry.js";
import {
  getSubagentRunByChildSessionKey,
  resetSubagentRegistryForTests,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import {
  appendTranscriptMessage,
  loadSessionEntry,
} from "../../config/sessions/session-accessor.js";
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

it("keeps Stop on the foreground turn until the moved turn is explicitly targeted", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const scope = await seedHistorySession("background", {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "other" },
    });
    await appendTranscriptMessage(scope, {
      message: { role: "user", content: "Count the boxes.", timestamp: 1 },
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
        backgroundInput: () => ({ messageId: "first-input", label }),
      },
      target,
    );
    const abort = vi.fn();
    const save = vi.fn(async (_background: boolean) => {});
    const handle = {
      ...createEmbeddedRunHandle({ runId, abort }),
      canMoveToBackground: () => true,
      backgroundShellWriter: () => save,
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
      save.mockRejectedValueOnce(new Error("write failed"));
      expect((await chatRpc(context, owner, "chat.background", params))[0]).toBe(false);
      expect(handle.moveToBackground).not.toHaveBeenCalled();
      expect((await readHistory())[1]).toMatchObject({
        inFlightRun: { runId, canMoveToBackground: true },
      });
      handle.moveToBackground.mockReturnValueOnce(false);
      expect(await chatRpc(context, owner, "chat.background", params)).toEqual([
        true,
        { moved: false },
      ]);
      expect(save.mock.calls).toEqual([[true, "first-input"], [true, "first-input"], [false]]);
      const moved = [true, { moved: true }];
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
        sessionInfo: { hasActiveRun: true, activeRunIds: [runId] },
      });
      expect(history[1]).not.toHaveProperty("inFlightRun");
      expect((await readHistory(other))[1]).toMatchObject({
        backgroundRuns: [{ runId, label, canStop: false }],
      });
      const cursor = asOptionalRecord(history[1])?.deltaCursor;
      expect(cursor).toBeTypeOf("string");
      const delta = async () =>
        (
          await chatRpc(context, owner, "chat.history", { sessionKey: scope.sessionKey, cursor })
        )[1];
      const legacy = await delta();
      expect(legacy).toMatchObject({ kind: "delta" });
      expect(legacy).not.toHaveProperty("backgroundRuns");
      owner.connect.caps = ["chat-background-runs"];
      expect(await delta()).toMatchObject({ kind: "delta", backgroundRuns: [{ runId, label }] });
      const next = await registerActiveRpcSourceForTest(
        "next",
        { kind: "agent", requester: { connectionId: owner.connId } },
        target,
      );
      expect(await chatRpc(context, owner, "chat.background", params)).toEqual(moved);
      expect(handle.moveToBackground).toHaveBeenCalledTimes(2);
      const stop = () =>
        chatRpc(context, owner, "sessions.abort", { key: scope.sessionKey, userInitiated: true });
      expect((await stop())[1]).toMatchObject({ abortedRunId: "next" });
      expect(next.input.abortSignal.aborted).toBe(true);
      expect((await stop())[1]).toMatchObject({ status: "no-active-run" });
      expect(first.input.abortSignal.aborted).toBe(false);
      const startChild = async (id: string, requesterTurnRunId: string) => {
        const child = await seedHistorySession(`subagent:${id}`, {
          spawnedBy: scope.sessionKey,
          parentSessionKey: scope.sessionKey,
        });
        await registerSubagentRun({
          runId: id,
          childSessionKey: child.sessionKey,
          childAgentId: child.agentId,
          sessionEntry: loadSessionEntry(child),
          requesterSessionKey: scope.sessionKey,
          requesterDisplayKey: scope.sessionKey,
          requesterAgentId: scope.agentId,
          requesterTurnRunId,
          task: "Check the count",
          cleanup: "keep",
        });
        return () => getSubagentRunByChildSessionKey(child.sessionKey);
      };
      const movedChild = await startChild("moved", runId);
      expect((await readHistory())[1]).not.toHaveProperty("hasForegroundSubagent");
      const remaining = await startChild("remaining", "next");
      expect((await readHistory())[1]).toMatchObject({ hasForegroundSubagent: true });
      owner.connect.scopes = ["operator.admin"];
      await stop();
      const survivor = await movedChild();
      expect(survivor?.runId).toBe("moved");
      expect(survivor?.endedReason).toBeUndefined();
      expect(await remaining()).toMatchObject({
        endedReason: "subagent-killed",
      });
      expect(first.input.abortSignal.aborted).toBe(false);
      expect(await chatRpc(context, owner, "chat.abort", params)).toMatchObject([
        true,
        { aborted: true, runIds: [runId] },
      ]);
      expect(first.input.abortSignal.aborted).toBe(true);
      expect(abort).toHaveBeenCalledOnce();
      expect(await movedChild()).toMatchObject({ endedReason: "subagent-killed" });
    } finally {
      await resetSubagentRegistryForTests({ persist: false });
      await events.dispose();
      detachActiveEmbeddedRun(scope.sessionId, handle);
    }
  }));
