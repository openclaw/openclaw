import { expect, it, vi } from "vitest";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/users.js";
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
import { identifiedClient } from "./sessions-read-cache.test-support.js";

it("moves only the requested live turn and stops it without stopping the next turn", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const scope = await seedHistorySession("background");
    const context = await createHistoryReadContext();
    const owner = identifiedClient(GATEWAY_OWNER_PROFILE_ID);
    owner.connect.scopes = ["operator.admin"];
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
      { kind: "chat-send", backgroundInput: { messageId: "first-input", label: () => label } },
      target,
    );
    const abort = vi.fn();
    const handle = {
      ...createEmbeddedRunHandle({ runId, abort }),
      canMoveToBackground: () => true,
      moveToBackground: vi.fn(() => true),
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
      expect(handle.moveToBackground).not.toHaveBeenCalled();
      await emitAgentEvent(events, runId, "run_status", {
        phase: "waiting_for_model",
        reason: "response",
      });
      expect(context.broadcast).toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({ runId, state: "status", canMoveToBackground: true }),
        expect.anything(),
      );
      const readHistory = () =>
        chatRpc(context, owner, "chat.history", { sessionKey: scope.sessionKey });
      expect((await readHistory())[1]).toMatchObject({
        inFlightRun: { runId, canMoveToBackground: true },
      });
      const moved = [true, { moved: true, runs: [{ runId, label }] }];
      expect(await chatRpc(context, owner, "chat.background", params)).toEqual(moved);
      vi.mocked(context.broadcast).mockClear();
      await emitAgentEvent(events, runId, "assistant", { text: "Working" }, { seq: 2 });
      expect(context.broadcast).not.toHaveBeenCalled();
      const history = await readHistory();
      expect(history[1]).toMatchObject({
        backgroundRuns: [{ runId, label }],
        sessionInfo: { hasActiveRun: false, activeRunIds: [] },
      });
      expect(history[1]).not.toHaveProperty("inFlightRun");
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
