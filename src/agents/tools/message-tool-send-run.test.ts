import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { MessageActionResult } from "../../infra/outbound/message-action-contracts.js";
import { resolveOutboundSessionRoute } from "../../infra/outbound/outbound-session.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import {
  createOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { createSessionConversationTestRegistry } from "../../test-utils/session-conversation-registry.js";
import { finalizeAgentToolAvailability } from "../agent-tool-availability.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { createMessageTool } from "./message-tool-execution.js";
import { prepareMessageSendRun } from "./message-tool-send-run.js";

const mocks = vi.hoisted(() => ({ dispatch: vi.fn() }));

vi.mock("../../infra/outbound/message-action-runner.js", async () => ({
  ...(await vi.importActual<typeof import("../../infra/outbound/message-action-runner.js")>(
    "../../infra/outbound/message-action-runner.js",
  )),
  runMessageAction: mocks.dispatch,
}));

// mock-isolation: secret resolution would otherwise contact an operator Gateway.
vi.mock("../../cli/command-secret-gateway.js", () => ({
  resolveCommandSecretRefsViaGateway: async ({ config }: { config: unknown }) => ({
    resolvedConfig: config,
    diagnostics: [],
  }),
}));

const requesterSessionKey = "agent:main:main";
const config = {
  agents: { ownership: "explicit", entries: { main: {} } },
  session: { mainKey: "main", scope: "per-sender" },
  tools: { sessions: { visibility: "all" } },
} satisfies OpenClawConfig;

type GatewayRequest = Parameters<AgentToolGatewayRequestCaller>[0];

function postedResult(
  deliveryStatus: "sent" | "failed" | "partial_failed",
  routeKey: string,
  threadId?: string,
): MessageActionResult {
  return {
    kind: "send",
    channel: "slack",
    action: "send",
    to: "channel:C42",
    handledBy: "core",
    payload: {},
    sendResult: {
      channel: "slack",
      to: "channel:C42",
      via: "direct",
      mediaUrl: null,
      deliveryStatus,
      result: { channel: "slack", messageId: "1700.2" },
      ...(deliveryStatus === "partial_failed" ? { sentBeforeError: true } : {}),
    },
    sessionRoute: { sessionKey: routeKey, ...(threadId ? { threadId } : {}) },
    dryRun: false,
  };
}

describe("message send with run", () => {
  let state: OpenClawTestState;
  let targetSessionKey: string;
  const callGateway = vi.fn().mockImplementation(async (request: GatewayRequest) => {
    if (request.method === "sessions.resolve") {
      return { key: targetSessionKey, agentId: "main" };
    }
    if (request.method !== "agent") {
      throw new Error(`Unexpected Gateway method: ${request.method}`);
    }
    return { runId: "destination-run" };
  });
  const sessionsSend = { agentSessionKey: requesterSessionKey, config, callGateway };
  const prepare = (args: Record<string, unknown>, overrides = {}) =>
    prepareMessageSendRun({
      args: {
        action: "send",
        channel: "slack",
        target: "channel:C42",
        message: "Summarize",
        ...args,
      },
      cfg: config,
      channel: "slack",
      agentId: "main",
      ownSessionKeys: [requesterSessionKey],
      sessionsSend,
      ...overrides,
    });

  const agentCalls = () =>
    callGateway.mock.calls.flatMap((call: unknown[]) => {
      const request = call[0];
      return isRecord(request) && request.method === "agent" && isRecord(request.params)
        ? [request.params]
        : [];
    });
  const executeRun = async (
    opts: { sessionsSendCallable?: boolean; sessionsSendConfig?: OpenClawConfig } = {},
  ) => {
    const tool = createMessageTool({
      config,
      agentSessionKey: requesterSessionKey,
      sessionsSend: { ...sessionsSend, config: opts.sessionsSendConfig ?? config },
    });
    const peer = { name: "sessions_send", description: "", parameters: {} };
    finalizeAgentToolAvailability(opts.sessionsSendCallable === false ? [tool] : [tool, peer]);
    const result = await tool.execute("call-1", {
      action: "send",
      channel: "slack",
      target: "channel:C42",
      message: "Summarize",
      run: true,
    });
    return isRecord(result.details) ? result.details : {};
  };

  beforeEach(async () => {
    mocks.dispatch.mockReset();
    state = await createOpenClawTestState({ scenario: "minimal" });
    setRuntimeConfigSnapshot(config);
    setActivePluginRegistry(createSessionConversationTestRegistry());
    callGateway.mockClear();
    const route = await resolveOutboundSessionRoute({
      cfg: config,
      channel: "slack",
      agentId: "main",
      target: "channel:C42",
    });
    if (!route) {
      throw new Error("expected a Slack session route");
    }
    targetSessionKey = route.sessionKey;
    for (const { sessionKey, sessionId } of [
      { sessionKey: requesterSessionKey, sessionId: "requester-session" },
      { sessionKey: targetSessionKey, sessionId: "target-session" },
    ]) {
      await replaceSessionEntry(
        { agentId: "main", sessionKey },
        { sessionId, updatedAt: Date.now() },
      );
    }
  });

  afterEach(async () => {
    await state.cleanup();
  });

  it("refuses before posting when the destination cannot be started", async () => {
    await expect(prepare({}, { sessionsSend: undefined })).rejects.toThrow(/sessions_send/);
    await expect(prepare({ media: "https://example.com/a.png" })).rejects.toThrow(/text message/);
    await expect(prepare({ target: "channel:C99" })).rejects.toThrow(/no existing session/);
    await expect(prepare({}, { ownSessionKeys: [targetSessionKey] })).rejects.toThrow(
      /reply directly/,
    );
    await expect(prepare({})).resolves.toMatchObject({
      sessionKey: targetSessionKey,
      message: "Summarize",
    });
  });

  it.each([
    { name: "failed post", deliveryStatus: "failed" as const, posted: false },
    { name: "partial post", deliveryStatus: "partial_failed" as const, posted: true },
    {
      name: "post to another conversation",
      routeKey: "agent:main:slack:channel:c99",
      posted: true,
    },
  ])("does not start the destination session after a $name", async (scenario) => {
    mocks.dispatch.mockResolvedValue(
      postedResult(scenario.deliveryStatus ?? "sent", scenario.routeKey ?? targetSessionKey),
    );
    const details = await executeRun();
    expect(details.run).toMatchObject({ status: "not_started", posted: scenario.posted });
    expect(agentCalls()).toHaveLength(0);
  });

  it("refuses before posting when sessions_send is not callable", async () => {
    await expect(executeRun({ sessionsSendCallable: false })).rejects.toThrow(/sessions_send/);
    expect(mocks.dispatch).not.toHaveBeenCalled();
  });

  it("reports a confirmed post whose destination turn is denied", async () => {
    mocks.dispatch.mockResolvedValue(postedResult("sent", targetSessionKey));
    const details = await executeRun({
      sessionsSendConfig: { ...config, tools: { sessions: { visibility: "self" } } },
    });
    expect(details.run).toMatchObject({ status: "not_started", posted: true });
    expect(agentCalls()).toHaveLength(0);
  });

  it("starts one destination turn after a confirmed post and answers in that conversation", async () => {
    mocks.dispatch.mockResolvedValue(postedResult("sent", targetSessionKey, "1700.1"));
    const details = await executeRun();
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
    expect(details.run).toEqual({ status: "started", runId: "destination-run" });
    const agent = agentCalls();
    expect(agent).toHaveLength(1);
    expect(agent[0]).toMatchObject({
      sessionKey: targetSessionKey,
      message: expect.stringContaining("Summarize"),
      deliver: true,
      channel: "slack",
      to: "channel:C42",
      threadId: "1700.1",
      inputProvenance: { kind: "inter_session", sourceSessionKey: requesterSessionKey },
    });
  });
});
