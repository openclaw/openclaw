// Whatsapp tests cover approval auth plugin behavior.
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { beforeEach, describe, expect, it } from "vitest";
import { getWhatsAppApprovalApprovers, whatsappApprovalAuth } from "./approval-auth.js";
import { setWhatsAppRuntime } from "./runtime.js";

describe("whatsappApprovalAuth", () => {
  beforeEach(() => setWhatsAppRuntime(createPluginRuntimeMock()));

  it.each([
    { name: "admitted sender", scoped: ["+15551230000"], policy: "open", allowed: true },
    { name: "empty scope", scoped: [], policy: "open", allowed: false },
    { name: "excluded sender", scoped: ["+15551239999"], policy: "open", allowed: false },
    { name: "disabled group", scoped: ["*"], policy: "disabled", allowed: false },
  ] as const)(
    "retains manual approval fallback only for an admitted group sender: $name",
    async (scenario) => {
      const conversationId = "120363000001@g.us";
      const cfg = {
        channels: {
          whatsapp: {
            allowFrom: [],
            groupPolicy: scenario.policy,
            groups: { [conversationId]: { allowFrom: [...scenario.scoped] } },
          },
        },
      };
      expect(getWhatsAppApprovalApprovers({ cfg })).toEqual([]);
      const result = await whatsappApprovalAuth.authorizeActorActionAsync({
        cfg,
        senderId: "+15551230000",
        conversationId,
        action: "approve",
        approvalKind: "exec",
      });
      expect(result.authorized).toBe(scenario.allowed);
    },
  );

  it("authorizes direct WhatsApp recipients and ignores group entries", () => {
    expect(
      whatsappApprovalAuth.authorizeActorAction({
        cfg: { channels: { whatsapp: { allowFrom: ["+1 (555) 123-0000"] } } },
        senderId: "15551230000@s.whatsapp.net",
        action: "approve",
        approvalKind: "exec",
      }),
    ).toEqual({ authorized: true });

    expect(
      getWhatsAppApprovalApprovers({
        cfg: { channels: { whatsapp: { allowFrom: ["12345-67890@g.us"] } } },
      }),
    ).toEqual([]);

    expect(
      whatsappApprovalAuth.authorizeActorAction({
        cfg: { channels: { whatsapp: { allowFrom: ["+15551230000"] } } },
        senderId: "+15551239999",
        action: "approve",
        approvalKind: "exec",
      }),
    ).toEqual({
      authorized: false,
      reason: "❌ You are not authorized to approve exec requests on WhatsApp.",
    });
  });

  it("does not treat defaultTo as an explicit approval approver", () => {
    expect(
      getWhatsAppApprovalApprovers({
        cfg: { channels: { whatsapp: { allowFrom: [], defaultTo: "+15551230000" } } },
      }),
    ).toEqual([]);

    expect(
      whatsappApprovalAuth.authorizeActorAction({
        cfg: { channels: { whatsapp: { allowFrom: [], defaultTo: "+15551230000" } } },
        senderId: "+15551230000",
        action: "approve",
        approvalKind: "exec",
      }),
    ).toEqual({ authorized: true });
  });

  it("supports explicit wildcard approval approvers", () => {
    expect(
      whatsappApprovalAuth.authorizeActorAction({
        cfg: { channels: { whatsapp: { allowFrom: ["*"] } } },
        senderId: "+15551230000",
        action: "approve",
        approvalKind: "plugin",
      }),
    ).toEqual({ authorized: true });
  });
});
