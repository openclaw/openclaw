import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createTempDirTracker } from "../../../test/helpers/temp-dir.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import {
  createAgentDatabaseInspectionRefusal,
  recordAgentDatabaseAdmissions,
} from "../../state/agent-database-admission.js";
import { queuedChatInputAdmission } from "../queued-chat-input-admission.js";
import {
  authorizationClient,
  sendAuthorizationRequest,
} from "../server-methods.authorization.test-support.js";
import { createRequestGatewayMethodRegistry } from "../server-methods.js";
import { authorizeGatewayRequestPreDispatch } from "./request-authorization.js";
import { expectRpcError } from "./rpc-response.test-support.js";
import type { GatewayRequestContext, GatewayRequestHandler } from "./types.js";

const tempDirs = createTempDirTracker();

beforeEach(() => {
  vi.stubEnv("OPENCLAW_STATE_DIR", tempDirs.make("send-startup-authorization-"));
});

afterEach(() => {
  recordAgentDatabaseAdmissions([], { source: "startup" });
  vi.unstubAllEnvs();
  tempDirs.cleanup();
});

function createSend(agentId: string, pending: boolean, idempotencyKey = "agent-only-startup") {
  const refusal = createAgentDatabaseInspectionRefusal({
    agentId,
    paths: [],
    pending,
    reason: pending ? "Synthetic inspection is pending." : "Synthetic inspection failed.",
  });
  recordAgentDatabaseAdmissions([refusal], { source: "startup" });
  const startup = {
    hasPendingAgents: pending,
    isAgentInputRecoveryPending: () => false,
    registerInputRecovery: () => {},
    waitForAgentPreparation: () => {
      throw new Error("Send must not wait for startup preparation");
    },
  };
  const handler = vi.fn<GatewayRequestHandler>(({ respond }) => respond(true, { sent: true }));
  return {
    handler,
    startup,
    refusal,
    send: () =>
      sendAuthorizationRequest(
        "send",
        {
          agentId: "work",
          to: "channel:C1",
          channel: "slack",
          message: "hello",
          idempotencyKey,
        },
        {
          scopes: ["operator.admin"],
          context: {
            getRuntimeConfig: () => ({
              agents: { ownership: "explicit", entries: { main: {}, work: {} } },
            }),
            agentDatabaseStartup: startup,
          },
          extraHandlers: { send: handler },
        },
      ),
  };
}

it("dispatches an admitted agent-only send while another agent is preparing", async () => {
  const { handler, send } = createSend("main", true, "healthy-agent-send");
  const respond = await send();
  expect(respond).toHaveBeenCalledWith(true, { sent: true });
  expect(handler).toHaveBeenCalledTimes(1);
});

it("allows saved peer recovery during startup without admitting new agent input", async () => {
  const runId = "saved-peer-input";
  const handler = vi.fn<GatewayRequestHandler>(({ respond }) => respond(true, { accepted: true }));
  const send = () =>
    sendAuthorizationRequest(
      "agent",
      { agentId: "main", message: "Retained guidance", idempotencyKey: runId },
      {
        scopes: ["operator.admin"],
        context: { unavailableGatewayMethods: new Set(["agent"]) },
        extraHandlers: { agent: handler },
      },
    );
  expectRpcError(await send(), { code: "UNAVAILABLE", retryable: true });
  expect(handler).not.toHaveBeenCalled();
  const message: PersistedUserTurnMessage = {
    role: "user",
    content: [{ type: "text", text: "Retained guidance" }],
    timestamp: 1,
    provenance: {
      kind: "inter_session",
      sourceTool: "sessions_send",
      sourceSessionKey: "agent:main:sender",
    },
  };
  const target = {
    agentId: "main",
    storePath: "unused.sqlite",
    sessionKey: "agent:main:recipient",
    sessionId: "recipient",
    inputId: "saved-input",
    runId,
    message,
    requestHash: "saved-hash",
  };
  expectRpcError(await queuedChatInputAdmission.run({ target }, send), {
    code: "UNAVAILABLE",
    retryable: true,
  });
  expect(handler).not.toHaveBeenCalled();
  expect(
    await queuedChatInputAdmission.run(
      { target: { ...target, messageJson: JSON.stringify(message) } },
      send,
    ),
  ).toHaveBeenCalledWith(true, { accepted: true });
  expect(handler).toHaveBeenCalledOnce();
});

it.each([true, false])(
  "refuses an agent-only send before dispatch while inspection is pending=%s",
  async (pending) => {
    const { handler, send, startup, refusal } = createSend("work", pending);

    const respond = await send();
    expect(handler).not.toHaveBeenCalled();
    expectRpcError(respond, {
      code: "UNAVAILABLE",
      retryable: pending,
      ...(pending
        ? { details: { reason: "startup-sidecars", method: "send" } }
        : { details: refusal }),
    });

    recordAgentDatabaseAdmissions([], { source: "startup" });
    startup.hasPendingAgents = false;
    expect(await send()).toHaveBeenCalledWith(true, { sent: true });
    expect(handler).toHaveBeenCalledTimes(1);
  },
);

it.each([
  [["operator.read"], { code: "FORBIDDEN", message: "missing scope: operator.admin" }],
  [["operator.admin"], { code: "INVALID_REQUEST", message: "unknown method: github.detail" }],
])(
  "asks %j callers to retry an unregistered method until startup methods unlock",
  async (scopes, afterStartup) => {
    const unavailableGatewayMethods = new Set(["chat.send"]);
    const request = () =>
      sendAuthorizationRequest(
        "github.detail",
        {},
        { scopes, context: { unavailableGatewayMethods } },
      );

    expectRpcError(await request(), {
      code: "UNAVAILABLE",
      retryable: true,
      details: { reason: "startup-sidecars", method: "github.detail" },
    });
    expectRpcError(
      await sendAuthorizationRequest(
        "github.detail",
        {},
        { scopes: [], connect: { role: "node" }, context: { unavailableGatewayMethods } },
      ),
      { code: "INVALID_REQUEST", message: "unauthorized role: node" },
    );

    unavailableGatewayMethods.clear();
    expectRpcError(await request(), afterStartup);
  },
);

it("keeps admitted method authority after preparation; refuses the next request", async () => {
  const client = authorizationClient("method-check-once", ["operator.admin"]);
  const methodRegistry = createRequestGatewayMethodRegistry({ "demo.checkOnce": () => {} });
  const context = { getRuntimeConfig: () => ({}) } as GatewayRequestContext;
  const request = {
    method: "demo.checkOnce",
    requestParams: {},
    client,
    context,
    methodRegistry,
    assertPreparationCurrent: () => {
      client.invalidated = true;
    },
  };
  expect(await authorizeGatewayRequestPreDispatch(request)).toMatchObject({ error: null });
  expect(await authorizeGatewayRequestPreDispatch(request)).toMatchObject({
    error: { code: "FORBIDDEN", message: "This connection lost access. Reconnect and try again." },
  });
});

it("refuses a new request from an ended run, not session authorization inside an admitted one", async () => {
  const client = authorizationClient("ended-run", ["operator.admin"]);
  const identity = { agentId: "main", sessionKey: "agent:main:main" };
  client.internal = { ...client.internal, agentRuntimeIdentity: identity as never };
  const methodRegistry = createRequestGatewayMethodRegistry({ "demo.endedRun": () => {} });
  const context = {
    getRuntimeConfig: () => ({}),
    validateAgentRuntimeApprovalAuthority: () => false,
  } as unknown as GatewayRequestContext;
  const request = { method: "demo.endedRun", requestParams: {}, client, context, methodRegistry };
  expect(await authorizeGatewayRequestPreDispatch(request)).toMatchObject({
    error: { code: "INVALID_REQUEST", message: expect.stringContaining("agent run has ended") },
  });
  expect(await authorizeGatewayRequestPreDispatch({ ...request, admitted: true })).toMatchObject({
    error: null,
  });
});
