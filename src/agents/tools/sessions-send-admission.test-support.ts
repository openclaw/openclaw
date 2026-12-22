import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { vi } from "vitest";
import { awaitGateBeforeSettlement } from "../../../test/helpers/promise.js";
import {
  appendTranscriptMessage,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { captureGatewayDeviceRevocation } from "../../gateway/device-revocation.js";
import { withOperatorToolGatewayAuthority } from "../../gateway/server-plugin-in-process-dispatch.js";
import {
  createContext,
  createOperatorClient,
} from "../../gateway/server-plugin-in-process-dispatch.test-support.js";
import { withPluginRuntimeGatewayRequestScope } from "../../plugins/runtime/gateway-request-scope.js";
import "../test-helpers/fast-openclaw-tools-sessions.js";
import * as inProcessGateway from "./in-process-gateway.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import * as sessionsSendDelivery from "./sessions-send-tool.delivery.js";
import { createSessionsSendTool } from "./sessions-send-tool.js";
export const requesterSessionKey = "agent:main:main";
export const targetSessionKey = "agent:main:dashboard:admission-target";
export const targetIdentity = {
  agentId: "main",
  sessionKey: targetSessionKey,
  sessionId: "target-session",
};
export const runId = "sessions-send-admission-run";
export const config = {
  agents: { ownership: "explicit", entries: { main: {} } },
  session: { mainKey: "main", scope: "per-sender" },
  tools: { sessions: { visibility: "all" }, agentToAgent: { enabled: true } },
} satisfies OpenClawConfig;

export type GatewayRequest = Parameters<AgentToolGatewayRequestCaller>[0];
export function unexpectedRequest(request: GatewayRequest): never {
  throw new Error(`Unexpected Gateway method: ${request.method}`);
}
export function mockGateway(
  handle: (request: GatewayRequest) => Promise<unknown> = async (request) =>
    unexpectedRequest(request),
  list = false,
) {
  return vi.fn().mockImplementation((request: GatewayRequest) => {
    if (request.method === "sessions.resolve") {
      return Promise.resolve({ key: targetSessionKey, agentId: "main" });
    }
    if (list && request.method === "sessions.list") {
      return Promise.resolve({
        sessions: [{ key: targetSessionKey, agentId: "main", kind: "direct" }],
      });
    }
    return handle(request);
  });
}
export function mockAgentGateway(
  handle: (request: GatewayRequest) => Promise<unknown>,
  list = false,
) {
  return mockGateway(
    async (request) => (request.method === "agent" ? handle(request) : unexpectedRequest(request)),
    list,
  );
}
export function operatorFixture(name: string) {
  const context = createContext([], () => config);
  const owner = createOperatorClient({ profileName: `${name}-owner`, scopes: ["operator.write"] });
  const source = captureGatewayDeviceRevocation(
    context,
    { deviceId: `${name}-device`, role: "operator" },
    () => true,
  );
  return { context, owner, source };
}
export function createTool(options: Parameters<typeof createSessionsSendTool>[0] = {}) {
  return createSessionsSendTool({
    agentSessionKey: requesterSessionKey,
    config,
    idempotencyKey: runId,
    ...options,
  });
}
export function execute(
  tool: ReturnType<typeof createTool>,
  id: string,
  input: Record<string, unknown> = {},
) {
  return tool.execute(id, {
    sessionKey: targetSessionKey,
    message: "Continue the task",
    mode: "followup",
    timeoutSeconds: 0,
    ...input,
  });
}
export function putSession(sessionKey: string, entry: Parameters<typeof replaceSessionEntry>[1]) {
  return replaceSessionEntry({ agentId: "main", sessionKey }, entry);
}
export function interceptGateway(callGateway: AgentToolGatewayRequestCaller) {
  const gateway = vi
    .spyOn(inProcessGateway, "callAgentToolGatewayRequest")
    .mockImplementation(callGateway);
  const mutation = vi
    .spyOn(sessionsSendDelivery, "callSessionsSendGateway")
    .mockImplementation(callGateway);
  return () => {
    gateway.mockRestore();
    mutation.mockRestore();
  };
}
export function requestParams(callGateway: ReturnType<typeof mockGateway>, method: string) {
  return callGateway.mock.calls
    .filter(([request]) => request.method === method)
    .map(([request]) => request.params);
}
export function assertPendingAtGate<T>(gate: Promise<void>, pending: Promise<T>, label: string) {
  return awaitGateBeforeSettlement(
    gate,
    pending.then((result) => {
      throw new Error(`${label} settled early: ${JSON.stringify(result)}`);
    }),
    `${label} did not reach its gate`,
  );
}
export function inOperatorScope<T>(
  context: ReturnType<typeof createContext>,
  owner: ReturnType<typeof createOperatorClient>,
  source: ReturnType<typeof captureGatewayDeviceRevocation>,
  work: () => Promise<T>,
) {
  return withPluginRuntimeGatewayRequestScope(
    {
      client: owner,
      context,
      isWebchatConnect: () => false,
      hasCurrentClientAuthority: source.isCurrent,
    },
    () =>
      withOperatorToolGatewayAuthority(
        {
          authenticatedUserProfile: owner.authenticatedUserProfile,
          scopes: owner.connect.scopes ?? [],
        },
        work,
      ),
  );
}
export async function completeRun(request: GatewayRequest, sessionKey: string, sessionId: string) {
  if (!isRecord(request.params) || typeof request.params.runId !== "string") {
    throw new Error("Expected agent wait run ID");
  }
  await appendTranscriptMessage(
    { agentId: "main", sessionKey, sessionId },
    {
      message: {
        role: "assistant",
        __openclaw: { runId: request.params.runId },
        phase: "final_answer",
        stopReason: "stop",
        content: [{ type: "text", text: "Task complete" }],
      },
    },
  );
  return { status: "ok", terminalReply: { disposition: "visible", text: "Task complete" } };
}
