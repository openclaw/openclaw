import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { dispatchGatewayMethodInProcess } from "../../../gateway/server-plugin-in-process-dispatch.js";
import { isAcpSessionKey } from "../../../routing/session-key.js";
import { taskCompletionEvents } from "../../subagent-test-fixtures.test-helpers.js";
import { testing } from "./subagent-announce-delivery.test-support.js";
import { sendSubagentAnnounceDirectly } from "./subagent-announce-direct-delivery.js";

const ACP_TELEGRAM_PARENT_KEY = "agent:antigravity:acp:11111111-1111-4111-8111-111111111111";
const ACP_WEBCHAT_PARENT_KEY = "agent:antigravity:acp:22222222-2222-4222-8222-222222222222";

afterEach(() => {
  testing.setDepsForTest();
  vi.restoreAllMocks();
});

function createAcpParentSetup(params: {
  requesterSessionKey: string;
  requesterEntry: SessionEntry;
}) {
  const cfg: OpenClawConfig = {
    session: { store: "/synthetic/acp-parent-announce/sessions.json" },
  };
  const dispatchGatewayMethodInProcess = vi.fn<typeof dispatchGatewayMethodInProcess>(
    async (_method, agentParams) => ({
      status: "ok",
      inputProcessingCompleted: true,
      result: {
        payloads: [{ text: `ACP parent resumed for ${String(agentParams.sessionKey)}` }],
        deliveryStatus: { status: "sent", resultCount: 1 },
      },
    }),
  );
  testing.setDepsForTest({
    getRuntimeConfig: () => cfg,
    dispatchGatewayMethodInProcess,
    loadSessionEntryByKey: async (key) =>
      key === params.requesterSessionKey ? params.requesterEntry : undefined,
    loadRequesterSessionEntry: async (key, explicitAgentId) => ({
      cfg,
      canonicalKey: key,
      agentId: explicitAgentId ?? "antigravity",
      storePath: cfg.session?.store,
      entry: key === params.requesterSessionKey ? params.requesterEntry : undefined,
    }),
  });
  return { dispatchGatewayMethodInProcess };
}

describe("subagent announce wakeup for ACP parent sessions", () => {
  it("dispatches sessions_spawn completion wakeup into a Telegram-bound isAcpSessionKey parent", async () => {
    expect(isAcpSessionKey(ACP_TELEGRAM_PARENT_KEY)).toBe(true);
    const { dispatchGatewayMethodInProcess } = createAcpParentSetup({
      requesterSessionKey: ACP_TELEGRAM_PARENT_KEY,
      requesterEntry: {
        sessionId: "acp-tg-session-1",
        lifecycleRevision: "rev-1",
        updatedAt: 1,
        deliveryContext: {
          channel: "telegram",
          to: "-100123456:topic:42",
          accountId: "default",
          threadId: 42,
        },
      },
    });

    const result = await sendSubagentAnnounceDirectly({
      targetRequesterSessionKey: ACP_TELEGRAM_PARENT_KEY,
      requesterAgentId: "antigravity",
      triggerMessage: "Subagent finished",
      expectsCompletionMessage: true,
      completionTarget: "parent",
      sourceTool: "subagent_announce",
      sourceSessionKey: "agent:antigravity:subagent:child-1",
      directIdempotencyKey: "acp-parent-wake-tg-1",
      directOrigin: {
        channel: "telegram",
        to: "-100123456:topic:42",
        accountId: "default",
        threadId: 42,
      },
      internalEvents: taskCompletionEvents("child-1"),
    });

    expect(result).toMatchObject({ delivered: true, path: "direct" });
    expect(dispatchGatewayMethodInProcess).toHaveBeenCalledTimes(1);
    expect(dispatchGatewayMethodInProcess).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({
        sessionKey: ACP_TELEGRAM_PARENT_KEY,
        agentId: "antigravity",
        channel: "telegram",
        to: "-100123456:topic:42",
        threadId: "42",
        idempotencyKey: "acp-parent-wake-tg-1",
      }),
      expect.objectContaining({
        privateCompletion: true,
        expectFinal: true,
      }),
    );
  });

  it("dispatches A2A/sessions_send wakeup into a WebChat-bound isAcpSessionKey parent", async () => {
    expect(isAcpSessionKey(ACP_WEBCHAT_PARENT_KEY)).toBe(true);
    const { dispatchGatewayMethodInProcess } = createAcpParentSetup({
      requesterSessionKey: ACP_WEBCHAT_PARENT_KEY,
      requesterEntry: {
        sessionId: "acp-webchat-session-1",
        lifecycleRevision: "rev-2",
        updatedAt: 1,
        deliveryContext: {
          channel: "webchat",
          to: "webchat:dashboard-1",
          accountId: "default",
        },
      },
    });

    const result = await sendSubagentAnnounceDirectly({
      targetRequesterSessionKey: ACP_WEBCHAT_PARENT_KEY,
      requesterAgentId: "antigravity",
      triggerMessage: "A2A reply from finance agent",
      expectsCompletionMessage: true,
      sourceTool: "sessions_send",
      sourceSessionKey: "agent:finance:main",
      directIdempotencyKey: "acp-parent-wake-webchat-1",
      directOrigin: {
        channel: "webchat",
        to: "webchat:dashboard-1",
        accountId: "default",
      },
      internalEvents: taskCompletionEvents("finance-a2a"),
    });

    expect(result).toMatchObject({ delivered: true, path: "direct" });
    expect(dispatchGatewayMethodInProcess).toHaveBeenCalledTimes(1);
    expect(dispatchGatewayMethodInProcess).toHaveBeenCalledWith(
      "agent",
      expect.objectContaining({
        sessionKey: ACP_WEBCHAT_PARENT_KEY,
        agentId: "antigravity",
        channel: "webchat",
        to: "webchat:dashboard-1",
        idempotencyKey: "acp-parent-wake-webchat-1",
      }),
      expect.objectContaining({
        expectFinal: true,
      }),
    );
  });
});
