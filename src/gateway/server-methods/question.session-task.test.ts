import { assert, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import * as taskPlugin from "../../agents/tools/session-task-plugin.js";
import { createSessionsTool } from "../../agents/tools/sessions-tool.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import * as transcript from "../../config/sessions/transcript.js";
import { withExecRequestTurn } from "../../infra/exec-request-context.js";
import * as localId from "../../node-host/local-id.js";
import * as management from "../../plugins/management-mutations.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { ensureGatewayOwnerProfile } from "../../state/user-profiles.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as catalog from "../node-catalog-read.js";
import { NodeRegistry } from "../node-registry.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import {
  createContext,
  createOperatorClient,
} from "../server-plugin-in-process-dispatch.test-support.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { createChatAbortContext, invokeChatAbortHandler } from "./chat.abort.test-helpers.js";
import { nodeReadHandlers } from "./nodes.read.js";
import { pluginMutationHandlers } from "./plugins-mutations.js";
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
  "catalog failure",
  "reload",
  "expanded reload",
  "expired during reload",
  "pending",
  "peer",
  "revoke",
  "peer replaced",
] as const)("binds a scoped task to the requesting turn: %s", async (scenario) => {
  await withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async () => {
    const cfg = {
      tools: { sessions: { visibility: "all" as const } },
      agents: { entries: { main: {} } },
    };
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
    const peer = { sessionKey: "agent:main:dashboard:peer", sessionId: "session-peer" };
    const external = scenario === "peer" || scenario === "peer replaced";
    if (external) {
      await upsertSessionEntryCore(
        { agentId: "main", sessionKey: peer.sessionKey },
        {
          sessionId: peer.sessionId,
          updatedAt: 1,
          createdActor: { type: "human", source: "profile", id: owner.id },
        },
      );
    }
    const requests: unknown[] = [];
    let paired = false;
    const digest = "ab".repeat(32);
    const reloads: unknown[] = [];
    vi.spyOn(taskPlugin, "pinReload").mockResolvedValue(digest);
    vi.spyOn(localId, "resolveLocalNodeId").mockResolvedValue(null);
    vi.spyOn(catalog, "readKnownNodeCatalog").mockImplementation(async () => {
      if (requests.length && scenario === "catalog failure") {
        throw new Error("sensitive error");
      }
      return {
        connectedNodes: [],
        nodes:
          requests.length && scenario === "unpaired"
            ? []
            : [
                {
                  nodeId: "device-a",
                  paired: paired && (!requests.length || scenario !== "pending"),
                  connected: true,
                  commands: ["camera.list", "private-command"],
                },
              ],
      };
    });
    const context = createContext(
      [
        [
          "sessions.resolve",
          "operator.read",
          "sessions",
          ({ respond }: GatewayRequestHandlerOptions) =>
            respond(true, { key: peer.sessionKey, agentId: "main" }),
        ],
        ["node.list", "operator.read", "nodes", nodeReadHandlers["node.list"]!],
        [
          "node.describe",
          "operator.read",
          "nodes",
          (request: GatewayRequestHandlerOptions) => {
            requests.push(request.params);
            if (scenario === "access denied") {
              request.respond(false, undefined, {
                code: "INVALID_REQUEST",
                message: "unauthorized",
              });
              return;
            }
            return nodeReadHandlers["node.describe"]!(request);
          },
        ],
        [
          "plugins.reload",
          "operator.admin",
          "plugins",
          (request: GatewayRequestHandlerOptions) => {
            reloads.push({ params: request.params, bound: request.exactReload });
            return pluginMutationHandlers["plugins.reload"]!(request);
          },
        ],
      ],
      () => cfg,
    );
    const applied: unknown[] = [];
    vi.spyOn(management, "reloadManagedPlugin").mockImplementation(async (options) => {
      const pluginIds = scenario === "expanded reload" ? ["demo", "other"] : ["demo"];
      const application = await options.applyRuntime({
        config: cfg,
        reason: "reload",
        pluginIds,
        expectedSourceDigests: options.plugins[0]?.sourceDigests,
      });
      return { pluginIds, application };
    });
    context.applyPluginLifecycleChange = async (change) => {
      change.assertInvokerOwned?.();
      applied.push(change.exactReload);
      if (scenario === "expired during reload") {
        vi.setSystemTime(Date.now() + 30000);
        change.assertInvokerOwned?.();
      }
      return {
        operationId: "test",
        generation: 2,
        pluginIds: ["demo"],
        sourceDigests: { demo: digest },
      };
    };
    context.nodeRegistry = new NodeRegistry();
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
    const first = { action: "check_node", node: "device-a", command: "camera.list" };
    const reload = { action: "reload_plugin", pluginId: "demo" };
    const args = {
      action: "delegate",
      steps: [
        first,
        ...(external ? [{ ...first, command: "camera.list" }] : []),
        ...(["pending", "reload", "expanded reload", "expired during reload"].includes(scenario)
          ? [reload]
          : []),
      ],
      ...(external
        ? { sessionKey: peer.sessionKey, expectedSessionId: peer.sessionId }
        : { delayMs: 10000 }),
      timeoutMs: 30000,
    };
    try {
      const startCheck = (
        input: Record<string, unknown>,
        authorized = true,
        who: { sessionKey: string; sessionId: string } = identity,
      ) =>
        withExecRequestTurn({ identity: { ...identity, ...who } }, () =>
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
                  sessionKey: who.sessionKey,
                  assertToolAllowed: () => {},
                  operationalRunInstance: createOperationalRunInstanceRef(runId),
                  operatorAuthority: authorized ? source.authority : undefined,
                  requesterOrigin: { sessionKey, operatorProfileId: owner.id },
                  gatewayContextResolver: () => context,
                },
                () =>
                  createSessionsTool({
                    agentSessionKey: who.sessionKey,
                    requesterAgentIdOverride: "main",
                    config: cfg,
                    senderIsOwner: authorized,
                    runId,
                    agentSessionId: who.sessionId,
                  }).execute("call-a", input),
              ),
          ),
        );
      if (scenario === "approved") {
        await expect(startCheck(args, false)).rejects.toThrow("unavailable");
        await expect(startCheck({ ...args, invokeParamsJson: "{}" })).rejects.toThrow(
          "fixed steps",
        );
        await expect(startCheck({ ...args, delayMs: 30000 })).rejects.toThrow(
          "delayMs < timeoutMs",
        );
        await expect(startCheck(args)).rejects.toThrow("paired device ID");
        await expect(startCheck({ ...args, steps: [{ ...first, params: {} }] })).rejects.toThrow(
          "check_node",
        );
        await expect(startCheck({ ...args, steps: [{ action: "node.invoke" }] })).rejects.toThrow(
          "check_node",
        );
        expect(manager.list()).toEqual([]);
      }
      paired = true;
      const start = startCheck(args);
      await Promise.race([
        asked.promise,
        start.then(() => {
          throw new Error("missing approval");
        }),
      ]);
      const question = manager.list()[0]!;
      expect(question.questions[0]?.question).toContain("camera.list");
      expect(question.questions[0]?.question).toContain("device-a");
      const answer = {
        id: question.id,
        answers: { answers: { task: [scenario === "denied" ? "Deny" : "Allow once"] } },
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
      if (scenario === "reload") {
        expect(question.questions[0]?.question).toContain("Reload plugin demo");
        expect(question.questions[0]?.question).toContain(digest);
      }
      reload.pluginId = "other";
      first.node = "device-b";
      first.command = "private-command";
      if (scenario === "denied") {
        const rejected = expect(start).rejects.toThrow("not approved");
        expect((await resolve(client))[0]).toBe(true);
        await rejected;
        expect(requests).toEqual([]);
        return;
      }
      const decisions = await Promise.all([resolve(client), resolve(client)]);
      expect(decisions.filter(([ok]) => ok)).toHaveLength(1);
      expect((await start).details).toMatchObject({
        status: external ? "pending" : "scheduled",
        taskId: question.id,
      });
      expect((await resolve(client))[0]).toBe(false);
      expect(requests).toEqual([]);
      const resume = { action: "resume_task", taskId: question.id };
      if (scenario === "revoke") {
        await expect(startCheck({ ...resume, action: "revoke_task" })).resolves.toMatchObject({
          details: { status: "revoked" },
        });
      }
      source.release();
      if (external) {
        await expect(startCheck(resume, false)).rejects.toThrow("No pending task");
        await expect(startCheck({ ...resume, steps: [] }, false, peer)).rejects.toThrow("only");
        await expect(startCheck(resume, false, { ...peer, sessionId: "new-peer" })).rejects.toThrow(
          "No pending task",
        );
        if (scenario === "peer replaced") {
          await upsertSessionEntryCore(
            { agentId: "main", sessionKey: peer.sessionKey },
            { sessionId: "new-peer", updatedAt: Date.now() },
          );
        }
        const claims = await Promise.allSettled([
          startCheck(resume, false, peer),
          startCheck(resume, false, peer),
        ]);
        expect(claims.filter((c) => c.status === "fulfilled")).toEqual([
          {
            status: "fulfilled",
            value: expect.objectContaining({
              details: { status: "accepted", taskId: question.id },
            }),
          },
        ]);
      }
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
      const success = "Node device-a is connected and advertises camera.list.";
      const unavailable = "Node check unavailable. Verify pairing before trying again.";
      const cancelled = "Task expired or authorization changed. No further steps ran.";
      const failure = "Node check failed. Check nodes status and request a new task.";
      const expected: Partial<Record<typeof scenario, string>> = {
        approved: success,
        unpaired: unavailable,
        peer: success + " " + success,
        pending: unavailable + " Remaining steps skipped.",
        "catalog failure": failure,
        "access denied": failure,
        "expanded reload":
          success + " Reload failed or unconfirmed. Inspect the plugin before retrying.",
        reload: success + " Reloaded plugin demo.",
        "expired during reload":
          success + " Outcome unconfirmed. Inspect the target before retrying.",
        expired: cancelled,
        "peer replaced": cancelled,
      };
      if (expected[scenario]) {
        const result = await Promise.race([notice.promise, refused.promise]);
        expect(result).toBe(`Task ${question.id}: ${expected[scenario]}`);
        expect(applied).toEqual(
          ["reload", "expired during reload"].includes(scenario) ? ["demo"] : [],
        );
        expect(reloads).toEqual(
          ["reload", "expanded reload", "expired during reload"].includes(scenario)
            ? [
                {
                  bound: "demo",
                  params: { plugins: [{ pluginId: "demo", sourceDigests: { demo: digest } }] },
                },
              ]
            : [],
        );
        const count =
          scenario === "peer" ? 2 : ["expired", "peer replaced"].includes(scenario) ? 0 : 1;
        expect(requests).toEqual(Array.from({ length: count }, () => ({ nodeId: "device-a" })));
        expect(
          transcript.appendAssistantMessageToSessionTranscript,
        ).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ sessionKey, expectedSessionId: sessionId }),
        );
      } else {
        if (scenario !== "stopped" && scenario !== "revoke") {
          await Promise.race([notice.promise, refused.promise]);
        }
        expect(requests).toEqual([]);
        expect(transcript.appendAssistantMessageToSessionTranscript).not.toHaveBeenCalled();
      }
    } finally {
      source.release();
    }
  });
});
