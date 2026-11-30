import { afterEach, expect, it, vi } from "vitest";
import { createTestReplyOperation } from "../../auto-reply/reply/reply-run-registry.test-helpers.js";
import * as events from "../../auto-reply/reply/session-event-handoff.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import { createContext } from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import * as exec from "../../infra/exec-request-context.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { resetGatewayWorkAdmission } from "../../process/gateway-work-admission.js";
import { withSessionControllerOwner } from "../../sessions/session-controller.context.js";
import { captureSessionTarget } from "../../sessions/session-controller.target.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { withGatewayToolCallerIdentity } from "./gateway-caller-context.js";
import { createSessionsYieldTool } from "./sessions-yield-tool.js";

afterEach(() => {
  vi.restoreAllMocks();
  resetGatewayWorkAdmission();
});

it("releases the reply to subsequent input while a single native exit is pending", async () => {
  await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    const sessionKey = "agent:main:terminal-test";
    const sessionId = "terminal-test-session";
    const runId = "terminal-test-run";
    const scope = { agentId: "main", sessionKey };
    const config = { agents: { entries: { main: { workspace: state.workspaceDir } } } };
    setRuntimeConfigSnapshot(config);
    await upsertSessionEntryCore(scope, { sessionId, updatedAt: 1 });
    const target = captureSessionTarget({
      storeScope: resolveSessionStorePathCore(undefined, { agentId: "main" }),
      sessionKey,
      incarnation: sessionId,
    });
    const operation = createTestReplyOperation({ sessionId, sessionKey, target });
    operation.setPhase("running");
    operation.attachBackend({ kind: "embedded", runId, cancel: () => {} });
    const cleanup = createDeferredCore();
    const terminal = createDeferredCore<{ exitCode: number; outputTail: string }>();
    const received = createDeferredCore<string>();
    const release = vi.fn();
    const onHandoff = vi.fn();
    const enqueue = vi
      .spyOn(events, "enqueueSessionEventForHost")
      .mockImplementation((text, opts) => {
        expect(opts).toMatchObject({
          ...scope,
          source: "tool_handoff",
          expectedTarget: { sessionId },
        });
        received.resolve(text);
        return {
          id: "receipt",
          cancel: () => false,
          accepted: Promise.resolve({ ok: true }),
          settled: Promise.resolve({
            status: "completed",
            executionStarted: true,
            delivered: false,
          }),
        };
      });
    const context = createContext([], () => config);
    context.resolveGatewayContext = () => context;
    const invoke = () =>
      withSessionControllerOwner(operation, async () => {
        const tool = createSessionsYieldTool({
          sessionId,
          runId,
          observeCommandExit: async (handle) =>
            handle === "572" ? { exit: terminal.promise, release, onHandoff } : undefined,
          onYield: () => operation.completeWithAfterClearBarrier(cleanup.promise),
        });
        expect((await tool.execute("miss", { commandSessionId: "573" })).details).toMatchObject({
          status: "nothing_pending",
        });
        expect(onHandoff).not.toHaveBeenCalled();
        expect((await tool.execute("yield", { commandSessionId: "572" })).details).toMatchObject({
          status: "yielded",
        });
        expect(onHandoff).toHaveBeenCalledOnce();
      });
    try {
      await withPluginRuntimeGatewayRequestScope(
        { context, resolveGatewayContext: () => context, isWebchatConnect: () => false },
        () =>
          withOperatorToolGatewayAuthority(
            { scopes: ["operator.admin"], operatorRoleActor: { kind: "system" } },
            () =>
              exec.withExecRequestTurn({ identity: { ...scope, sessionId, runId } }, () =>
                withGatewayToolCallerIdentity(scope, invoke),
              ),
          ),
      );

      cleanup.resolve();
      await operation.ownerSettlement;
      const successor = createTestReplyOperation({ sessionKey, sessionId, target });
      successor.setPhase("running");
      expect(enqueue).not.toHaveBeenCalled();
      successor.complete();
      terminal.resolve({ exitCode: 7, outputTail: "terminal stderr" });
      expect(await received.promise).toContain("Command session 572 exited with code 7");
      expect(await received.promise).toContain("EXTERNAL_UNTRUSTED_CONTENT");
      expect(await received.promise).toContain("terminal stderr");
      expect(enqueue).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(release).toHaveBeenCalled());
    } finally {
      cleanup.resolve();
      terminal.resolve({ exitCode: 7, outputTail: "terminal stderr" });
      operation.complete();
    }
  });
});
