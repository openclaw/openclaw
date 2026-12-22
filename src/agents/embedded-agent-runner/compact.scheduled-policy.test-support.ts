import { expect, it, vi } from "vitest";
import { createOpenClawCodingToolsMock } from "./compact.hooks.harness.js";
export function registerScheduledPolicyTest(
  compactWorkspace: (
    overrides: Record<string, unknown>,
  ) => Promise<{ ok: boolean; reason?: string }>,
) {
  it("rebuilds scheduled capabilities with the creator group and no second sender filter", async () => {
    const scheduledToolPolicy = {
      version: 1,
      mode: "account",
      ownerSessionKey: "agent:main:whatsapp:group:team",
      ownerAccountId: "default",
    };
    const result = await compactWorkspace({
      config: {
        tools: { toolsBySender: { "*": { deny: ["read"] } } },
        channels: { whatsapp: { groups: { team: { tools: { allow: ["read"] } } } } },
      },
      messageProvider: "whatsapp",
      agentAccountId: "delivery",
      scheduledToolPolicy,
      senderIsOwner: false,
      toolsAllow: ["read", "sessions_search", "sessions_history"],
    });
    expect(result.ok, result.reason).toBe(true);
    expect(createOpenClawCodingToolsMock.mock.calls[0]?.[0]).toMatchObject({
      scheduledToolPolicy,
      conversationCapabilityProfile: {
        sender: { isOwner: false },
        policy: { groupPolicy: { allow: ["read"] }, senderPolicy: undefined },
      },
    });
  });
}
export function compactionTool<T extends object>(name: string, fields: T) {
  return {
    name,
    label: name,
    description: name,
    parameters: { type: "object", properties: {} },
    execute: vi.fn(),
    ...fields,
  };
}
