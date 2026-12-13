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
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { prepareMessageSendRun, startMessageSendRun } from "./message-tool-send-run.js";

const requesterSessionKey = "agent:main:main";
const config = {
  agents: { ownership: "explicit", entries: { main: {} } },
  session: { mainKey: "main", scope: "per-sender" },
  tools: { sessions: { visibility: "all" } },
} satisfies OpenClawConfig;

type GatewayRequest = Parameters<AgentToolGatewayRequestCaller>[0];

function postedResult(deliveryStatus: "sent" | "failed"): MessageActionResult {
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
    },
    dryRun: false,
  };
}

describe("message send with run", () => {
  let state: OpenClawTestState;
  let targetSessionKey: string;
  const callGateway = vi.fn(async (request: GatewayRequest) => {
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

  beforeEach(async () => {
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
    targetSessionKey = route!.sessionKey;
    for (const [sessionKey, sessionId] of [
      [requesterSessionKey, "requester-session"],
      [targetSessionKey, "target-session"],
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

  it("starts the destination session only after a confirmed post and answers there", async () => {
    const run = await prepare({});
    await expect(startMessageSendRun(run, postedResult("failed"), "call-1")).resolves.toEqual(
      expect.objectContaining({ status: "not_started", posted: false }),
    );
    expect(callGateway).not.toHaveBeenCalled();

    await expect(startMessageSendRun(run, postedResult("sent"), "call-2")).resolves.toEqual({
      status: "started",
      runId: "destination-run",
    });
    const agent = callGateway.mock.calls
      .filter(([request]) => request.method === "agent")
      .map(([request]) => request.params);
    expect(agent).toHaveLength(1);
    expect(isRecord(agent[0]) && agent[0]).toMatchObject({
      sessionKey: targetSessionKey,
      message: expect.stringContaining("Summarize"),
      deliver: true,
      channel: "slack",
      to: "channel:C42",
      inputProvenance: { kind: "inter_session", sourceSessionKey: requesterSessionKey },
    });
  });
});
