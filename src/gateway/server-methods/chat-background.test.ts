import { expect, it, vi } from "vitest";
import {
  attachActiveEmbeddedRun,
  detachActiveEmbeddedRun,
} from "../../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { createAgentEventTestHarness } from "../server-chat.agent-events.test-harness.js";
import { withGatewaySessionEntry } from "../session-utils-store.js";
import { seedHistorySession } from "./chat-history-fixtures.test-support.js";
import { createHistoryReadContext } from "./chat-history.test-helpers.js";
import { chatRpc } from "./chat-rpc-fixture.test-support.js";
import { registerActiveRpcSourceForTest } from "./rpc-source-fixtures.test-support.js";
import { identifiedClient } from "./sessions-read-cache.test-support.js";

it("moves only the starter's workflow command and shows the action only to them", () =>
  withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    await captureRuntimeConfigAsyncReader()();
    const runId = "workflow-run";
    const scope = await seedHistorySession("background", {
      activeWriterRunId: runId,
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "other" },
    });
    const context = await createHistoryReadContext();
    const owner = { ...identifiedClient("starter"), connId: "starter" };
    const other = { ...identifiedClient("other"), connId: "other" };
    const params = { ...scope, runId };
    const target = await withGatewaySessionEntry(
      scope.sessionKey,
      { agentId: scope.agentId },
      (session) => ({ ...scope, storeScope: session.storePath }),
    );
    const source = await registerActiveRpcSourceForTest(
      runId,
      {
        kind: "chat-send",
        requester: { connectionId: owner.connId },
        backgroundInput: () => ({ messageId: "question", label: "Check the orders." }),
      },
      target,
    );
    const move = vi.fn(async () => true);
    const handle = {
      ...createEmbeddedRunHandle({ runId, abort: vi.fn() }),
      commandBackground: { available: () => true, move },
    };
    attachActiveEmbeddedRun(
      scope.sessionId,
      handle,
      scope.sessionKey,
      undefined,
      scope.agentId,
      source.input.claim?.operation,
    );
    try {
      const events = createAgentEventTestHarness({ resolveChatRunSource: () => source });
      events.register("agent-run", scope.sessionKey, runId);
      await events.emit("agent-run", "run_status", { phase: "running_tool" });
      const broadcast = events.agent().at(-1)?.[2];
      const projectFor = broadcast?.prepareSessionProjection?.();
      const offered = (client: typeof owner) =>
        projectFor?.(client)?.payload?.data?.canMoveToBackground;
      expect([offered(owner), offered(other)]).toEqual([true, false]);
      await events.handler.dispose();

      const readOnly = { ...owner, connect: { ...owner.connect, scopes: ["operator.read"] } };
      expect((await chatRpc(context, readOnly, "chat.background", params))[0]).toBe(false);
      expect(
        await chatRpc(context, owner, "chat.background", { ...params, sessionId: "old" }),
      ).toMatchObject([false, undefined, { code: "INVALID_REQUEST" }]);
      expect(await chatRpc(context, other, "chat.background", params)).toMatchObject([
        false,
        undefined,
        { code: "FORBIDDEN" },
      ]);
      expect(move).not.toHaveBeenCalled();

      expect(await chatRpc(context, owner, "chat.background", params)).toMatchObject([
        true,
        { moved: true },
      ]);
      expect(move).toHaveBeenCalledExactlyOnceWith({
        label: "Check the orders.",
        replyToId: "question",
      });
    } finally {
      detachActiveEmbeddedRun(scope.sessionId, handle);
    }
  }));
