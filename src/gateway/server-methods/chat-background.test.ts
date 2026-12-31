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
import type { GatewayClient } from "./types.js";

const stopAuthorizations = vi.hoisted(() => ({ prepared: 0, released: 0 }));
// mock-isolation: Count the Stop authorizations a move prepares so each one is shown to be released.
vi.mock(import("../session-sharing-authorization-async.js"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    resolveSessionMutationAuthorizationAsync: async (request) => {
      const result = await actual.resolveSessionMutationAuthorizationAsync(request);
      const authorization = result.authorization;
      const release = authorization?.release;
      if (request.method === "sessions.processes.stop" && authorization && release) {
        stopAuthorizations.prepared += 1;
        authorization.release = () => {
          stopAuthorizations.released += 1;
          release();
        };
      }
      return result;
    },
  };
});

const sessionScoped = ["operator.sessions.read", "operator.sessions.write"];

it.each([
  {
    starter: "a full operator",
    scopes: ["operator.read", "operator.write"],
    creator: "other",
    moves: true,
  },
  { starter: "an invitee who can send", scopes: sessionScoped, creator: "other", moves: false },
  {
    starter: "the chat's owner with session access",
    scopes: sessionScoped,
    creator: "starter",
    moves: true,
  },
])(
  "moves the workflow command of $starter only if they can stop it in Details",
  ({ scopes, creator, moves }) =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
      await captureRuntimeConfigAsyncReader()();
      const runId = "workflow-run";
      const scope = await seedHistorySession("background", {
        activeWriterRunId: runId,
        visibility: "shared",
        createdActor: { type: "human", source: "profile", id: creator },
      });
      const context = await createHistoryReadContext();
      const starter = identifiedClient("starter");
      const owner = { ...starter, connId: "starter", connect: { ...starter.connect, scopes } };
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
        const offered = (client: GatewayClient) =>
          projectFor?.(client)?.payload?.data?.canMoveToBackground;
        expect([offered(owner), offered(other)]).toEqual([true, false]);
        await events.handler.dispose();
        if (!moves) {
          expect((await chatRpc(context, owner, "chat.background", params))[0]).toBe(false);
          expect(move).not.toHaveBeenCalled();
          expect(stopAuthorizations.released).toBe(stopAuthorizations.prepared);
          return;
        }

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
        expect(stopAuthorizations.prepared).toBeGreaterThan(0);
        expect(stopAuthorizations.released).toBe(stopAuthorizations.prepared);
      } finally {
        detachActiveEmbeddedRun(scope.sessionId, handle);
      }
    }),
);
