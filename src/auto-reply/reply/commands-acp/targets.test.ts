import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAdmittedRunOperatorAuthority as createTestOperatorAuthority } from "../../../agents/admitted-run-context.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import {
  registerSessionBindingAdapter,
  unregisterSessionBindingAdapter,
  type ConversationRef,
  type SessionBindingAdapter,
  type SessionBindingRecord,
} from "../../../infra/outbound/session-binding-service.js";
import { buildCommandTestParams } from "../commands.test-harness.js";
import { resolveAcpTargetSessionKey } from "./targets.js";

const gatewayRequest = vi.hoisted(() => vi.fn());
vi.mock("../../../agents/tools/in-process-gateway.js", () => ({
  bindAgentToolGatewayRequest: () => gatewayRequest,
}));

const cfg = {
  agents: { ownership: "explicit", entries: { main: {}, work: {}, other: {} } },
  session: { mainKey: "main", scope: "per-sender" },
} satisfies OpenClawConfig;
const boundSessionKey = "agent:work:acp:bound";
const binding: SessionBindingRecord = {
  bindingId: "target-owner-binding",
  targetKind: "session",
  targetSessionKey: boundSessionKey,
  status: "active",
  boundAt: 1,
  conversation: { channel: "webchat", accountId: "default", conversationId: "room" },
};
function resolveBinding(ref: ConversationRef): SessionBindingRecord | null {
  return ref.channel === binding.conversation.channel &&
    ref.accountId === binding.conversation.accountId &&
    ref.conversationId === binding.conversation.conversationId
    ? binding
    : null;
}
const adapter: SessionBindingAdapter = {
  channel: "webchat",
  accountId: "default",
  listBySession: (key) => (key === boundSessionKey ? [binding] : []),
  resolveByConversation: resolveBinding,
  resolveByConversationAsync: async (ref) => resolveBinding(ref),
};
beforeEach(() => {
  gatewayRequest.mockReset();
  registerSessionBindingAdapter(adapter);
});
afterEach(() => {
  unregisterSessionBindingAdapter({ channel: "webchat", accountId: "default", adapter });
});

function createParams(body = "/acp status") {
  return buildCommandTestParams(body, cfg, {
    Provider: "webchat",
    Surface: "webchat",
    OriginatingChannel: "webchat",
    OriginatingTo: "room",
    AccountId: "default",
    CommandSource: "native",
    CommandTargetSessionKey: "agent:main:main",
  });
}

it("prefers the conversation binding over the native command context", async () => {
  await expect(resolveAcpTargetSessionKey({ commandParams: createParams() })).resolves.toEqual({
    ok: true,
    agentId: "work",
    sessionKey: boundSessionKey,
  });
  expect(gatewayRequest).not.toHaveBeenCalled();
});

it.each([
  { agents: "*" as const, allowed: true },
  { agents: ["main"], allowed: false },
  { agents: ["work"], allowed: true },
])(
  "applies the operator's agent limit to a bound target ($agents)",
  async ({ agents, allowed }) => {
    const params = createParams();
    params.opts = {
      operatorAuthority: createTestOperatorAuthority({
        profileId: "restricted-acp-operator",
        assertCurrent: () => {},
        scopes: ["operator.admin"],
        rolePolicy: { sessionAccessCap: "write", sandboxRequired: false, agents },
      }),
    };
    const result = await resolveAcpTargetSessionKey({ commandParams: params });
    if (allowed) {
      expect(result).toEqual({ ok: true, agentId: "work", sessionKey: boundSessionKey });
    } else {
      expect(result).toEqual({
        ok: false,
        error: expect.stringContaining("does not include this agent"),
      });
    }
  },
);

it("prefers an explicit ACP argument over the binding and native chat target", async () => {
  const explicitSessionKey = "agent:other:acp:selected";
  gatewayRequest.mockResolvedValue({ key: explicitSessionKey, agentId: "other" });
  await expect(
    resolveAcpTargetSessionKey({
      commandParams: createParams(`/acp status ${explicitSessionKey}`),
      token: explicitSessionKey,
    }),
  ).resolves.toEqual({ ok: true, agentId: "other", sessionKey: explicitSessionKey });
  expect(gatewayRequest).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      method: "sessions.resolve",
      params: expect.objectContaining({
        key: explicitSessionKey,
        allowMissing: true,
        agentId: "other",
      }),
    }),
  );
});
