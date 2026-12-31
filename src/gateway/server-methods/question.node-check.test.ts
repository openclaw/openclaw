import { assert, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { createNodesTool } from "../../agents/tools/nodes-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import * as transcript from "../../config/sessions/transcript.js";
import { withExecRequestTurn } from "../../infra/exec-request-context.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";
import {
  broadcast,
  callQuestionRpc,
  installQuestionTestHooks,
  manager,
} from "./question.test-support.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

installQuestionTestHooks();

it.each([
  "approved",
  "expired",
  "stopped",
  "replaced",
  "restricted",
  "denied",
  "unpaired",
  "access denied",
] as const)("binds a one-shot node check to the requesting turn: %s", async (scenario) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = { agents: { entries: { main: {} } } };
    setRuntimeConfigSnapshot(cfg);
    const owner = ensureGatewayOwnerProfile("Local Owner");
    const client = createOperatorClient({ profileId: owner.id, scopes: ["operator.admin"] });
    client.internal = {
      authenticatedOperator: true,
      authenticatedControlUi: true,
      controlUiAdmin: true,
    };
    const sessionKey = "agent:main:dashboard:node-check";
    const sessionId = "session-a";
    const runId = "run-a";
    const identity = { sessionKey, sessionId, agentId: "main", runId };
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey },
      {
        sessionId,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: owner.id },
      },
    );
    const requests: unknown[] = [];
    const context = createContext(
      [
        [
          "node.list",
          "operator.read",
          "nodes",
          ({ respond }: GatewayRequestHandlerOptions) => {
            respond(true, { nodes: [{ nodeId: "device-a", displayName: "Laptop" }] });
          },
        ],
        [
          "node.describe",
          "operator.read",
          "nodes",
          ({ params, respond }: GatewayRequestHandlerOptions) => {
            requests.push(params);
            if (scenario === "access denied") {
              respond(false, undefined, { code: "INVALID_REQUEST", message: "unauthorized" });
              return;
            }
            if (scenario === "unpaired") {
              respond(false, undefined, { code: "INVALID_REQUEST", message: "unknown nodeId" });
              return;
            }
            respond(true, {
              nodeId: "device-a",
              connected: true,
              commands: ["camera.list", "private-command"],
            });
          },
        ],
      ],
      () => cfg,
    );
    context.resolveGatewayContext = () => context;
    context.questionManager = manager;
    context.broadcast = broadcast;
    const source = await prepareGatewayOperatorRunAuthority({ client, context });
    assert(source);
    const asked = createDeferredCore();
    const refused = createDeferredCore();
    vi.spyOn(context.logGateway, "warn").mockImplementation(() => refused.resolve());
    broadcast.mockImplementation((event) => {
      if (event === "question.requested") {
        asked.resolve();
      }
    });
    const notice = createDeferredCore<string>();
    const append = transcript.appendAssistantMessageToSessionTranscript;
    vi.spyOn(transcript, "appendAssistantMessageToSessionTranscript").mockImplementation(
      async (params) => {
        const result = await append(params);
        if (result.ok) {
          notice.resolve(params.text ?? "");
        } else {
          notice.reject(new Error(result.reason));
        }
        return result;
      },
    );
    const args = {
      action: "check_later",
      node: "device-a",
      invokeCommand: "camera.list",
      delayMs: 10000,
      timeoutMs: 30000,
    };
    try {
      const startCheck = (input: Record<string, unknown>, authorized = true) =>
        withExecRequestTurn({ identity }, () =>
          withPluginRuntimeGatewayRequestScope(
            {
              context,
              client,
              resolveGatewayContext: () => context,
              isWebchatConnect: () => true,
            },
            () =>
              withGatewayToolCallerIdentity(
                {
                  agentId: "main",
                  sessionKey,
                  operationalRunInstance: createOperationalRunInstanceRef(runId),
                  operatorAuthority: authorized ? source.authority : undefined,
                  requesterOrigin: { sessionKey, operatorProfileId: owner.id },
                  gatewayContextResolver: () => context,
                },
                () =>
                  createNodesTool({
                    agentSessionKey: sessionKey,
                    agentId: "main",
                    runId,
                    sessionId,
                  }).execute("call-a", input),
              ),
          ),
        );
      if (scenario === "approved") {
        await expect(startCheck(args, false)).rejects.toThrow("signed-in Gateway owner");
        await expect(startCheck({ ...args, invokeParamsJson: "{}" })).rejects.toThrow(
          "exact device ID",
        );
        await expect(startCheck({ ...args, delayMs: 30000 })).rejects.toThrow(
          "delayMs < timeoutMs",
        );
        await expect(startCheck({ ...args, node: "Laptop" })).rejects.toThrow("exact device ID");
        expect(manager.list()).toEqual([]);
      }
      const start = startCheck(args);
      await Promise.race([
        asked.promise,
        start.then(() => {
          throw new Error("missing approval");
        }),
      ]);
      const question = manager.list()[0]!;
      expect(question.questions[0]?.question).toContain("camera.list");
      expect(question.questions[0]?.question).toContain("device-a (display name: Laptop)");
      const answer = {
        id: question.id,
        answers: { answers: { check: [scenario === "denied" ? "Deny" : "Allow once"] } },
      };
      const resolve = (reviewer: typeof client) =>
        callQuestionRpc("question.resolve", answer, { cfg, client: reviewer });
      expect(
        (await resolve({ ...client, internal: { ...client.internal, syntheticClient: true } }))[0],
      ).toBe(false);
      const limited = createOperatorClient({
        profileId: owner.id,
        scopes: ["operator.questions", "operator.sessions.write"],
      });
      limited.internal = { authenticatedOperator: true, authenticatedControlUi: true };
      expect((await resolve(limited))[0]).toBe(false);
      const other = createOperatorClient({ profileId: "other", scopes: ["operator.admin"] });
      other.internal = {
        authenticatedOperator: true,
        authenticatedControlUi: true,
        controlUiAdmin: true,
      };
      expect((await resolve(other))[0]).toBe(false);
      args.node = "device-b";
      args.invokeCommand = "private-command";
      if (scenario === "denied") {
        const rejected = expect(start).rejects.toThrow("not approved");
        expect((await resolve(client))[0]).toBe(true);
        await rejected;
        expect(requests).toEqual([]);
        return;
      }
      const decisions = await Promise.all([resolve(client), resolve(client)]);
      expect(decisions.filter(([ok]) => ok)).toHaveLength(1);
      expect((await start).details).toMatchObject({ status: "scheduled", taskId: question.id });
      expect((await resolve(client))[0]).toBe(false);
      expect(requests).toEqual([]);
      source.release();
      if (scenario === "stopped") {
        const response = await invokeChatAbortHandler({
          handler: handleChatAbortRequest,
          context: createChatAbortContext({ getRuntimeConfig: () => cfg }),
          request: { sessionKey },
          client,
        });
        expect(response.mock.calls[0]?.slice(0, 2), response.mock.calls[0]?.[2]?.message).toEqual([
          true,
          expect.objectContaining({ aborted: true }),
        ]);
      } else if (scenario === "expired") {
        vi.setSystemTime(Date.now() + 30000);
      } else if (scenario === "replaced" || scenario === "restricted") {
        await upsertSessionEntryCore(
          { agentId: "main", sessionKey },
          {
            sessionId: scenario === "replaced" ? "session-b" : sessionId,
            updatedAt: Date.now(),
            ...(scenario === "restricted" ? { permissionMode: "read-only" as const } : {}),
          },
        );
      }
      await vi.advanceTimersByTimeAsync(10000);
      if (scenario === "approved" || scenario === "unpaired") {
        expect(await Promise.race([notice.promise, refused.promise])).toBe(
          scenario === "approved"
            ? "Node device-a is connected and advertises camera.list."
            : "Node check unavailable.",
        );
        expect(requests).toEqual([{ nodeId: "device-a" }]);
        expect(
          transcript.appendAssistantMessageToSessionTranscript,
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey, expectedSessionId: sessionId }),
        );
      } else {
        if (scenario !== "stopped") {
          await Promise.race([notice.promise, refused.promise]);
        }
        expect(requests).toEqual(scenario === "access denied" ? [{ nodeId: "device-a" }] : []);
        expect(transcript.appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
      }
    } finally {
      source.release();
    }
  });
});
