import { createNativeApprovalTestFixture } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it } from "vitest";
import { whatsappApprovalCapability } from "./approval-native.js";

const fixture = createNativeApprovalTestFixture({
  channel: "whatsapp",
  capability: whatsappApprovalCapability,
  buildConfig: (options = {}) => {
    const { channel, approvals } = options;
    return { channels: { whatsapp: { enabled: true, ...channel } }, approvals };
  },
});
const { buildConfig, buildExecRequest, buildPluginRequest, checks } = fixture;

describe("whatsapp approval capability", () => {
  it("subscribes the native runtime to system-agent approval events", checks.systemAgentEvents);

  it(
    "does not enable exec or plugin native approvals from WhatsApp account readiness alone",
    checks.disabledByDefault,
  );

  it("allows session-mode exec delivery for matching WhatsApp origins", checks.sessionDelivery);

  it("keeps exec and plugin forwarding gates independent", checks.independentKinds);

  it("does not use session mode for non-WhatsApp-origin requests", checks.foreignOrigin);

  it("uses target-mode config for requestless availability without native runtime handling", () =>
    checks.targetMode());

  it("renders target-mode exec prompts with concrete thumbs-only reaction choices", () => {
    const cfg = buildConfig({
      approvals: {
        exec: {
          enabled: true,
          mode: "targets",
          targets: [{ channel: "whatsapp", to: "+15551230000" }],
        },
      },
    });
    const request = buildExecRequest("+15551230000", {
      ask: "always",
      cwd: "/tmp/work",
      host: "gateway",
    });

    const payload = whatsappApprovalCapability.render?.exec?.buildPendingPayload?.({
      cfg,
      request,
      target: { channel: "whatsapp", to: "+15551230000", source: "target" },
      nowMs: 0,
    });
    const text = payload?.text ?? "";

    expect(text).toContain("Reply with:\n/approve exec-1 deny\nOr replace deny with allow-once.");
    expect(text.match(/exec-1/g)).toHaveLength(1);
    expect(text).toContain("**Host:** gateway");
    expect(text).toContain("**CWD:** /tmp/work");
    expect(text).toContain("**Expires in:**");
    expect(text).toContain("React with:");
    expect(text).toContain("👍 Allow Once");
    expect(text).toContain("👎 Deny");
    expect(text).not.toContain("<id>");
    expect(text).not.toContain("1️⃣ Allow Once");
    expect(text).not.toContain("2️⃣ Allow Always");
    expect(text).not.toContain("3️⃣ Deny");
    expect(text.indexOf("React with:")).toBeLessThan(text.indexOf("/approve exec-1 deny"));
    expect(payload?.presentation).toMatchObject({
      blocks: [
        {
          type: "buttons",
          buttons: ["allow-once", "deny"].map((decision) => ({
            action: { type: "approval", approvalId: "exec-1", approvalKind: "exec", decision },
          })),
        },
      ],
    });
  });

  it("keeps one exact ID on a forwarded receipt without disclosing the approver", () => {
    const id = "exec-00123456789";
    const payload = whatsappApprovalCapability.render?.exec?.buildResolvedPayload?.({
      cfg: buildConfig(),
      resolved: { id, decision: "deny", ts: 1, resolvedBy: "WhatsApp approval (+15551230000)" },
      target: { channel: "whatsapp", to: "+15551230000", source: "target" },
    });
    expect(payload?.text).toBe(`Denied. ID: ${id}`);
    expect(payload?.channelData?.execApproval).toMatchObject({ approvalId: id, state: "resolved" });
  });

  it("renders target-mode plugin prompts with concrete thumbs-only reaction choices", () => {
    const cfg = buildConfig({
      approvals: {
        plugin: {
          enabled: true,
          mode: "targets",
          targets: [{ channel: "whatsapp", to: "+15551230000" }],
        },
      },
    });
    const request = buildPluginRequest("+15551230000", {
      allowedDecisions: ["allow-once", "allow-always", "deny"],
    });

    const payload = whatsappApprovalCapability.render?.plugin?.buildPendingPayload?.({
      cfg,
      request,
      target: { channel: "whatsapp", to: "+15551230000", source: "target" },
      nowMs: 0,
    });

    expect(payload?.text).toContain("/approve plugin:approval-1 allow-once");
    expect(payload?.text).toContain(
      "Reply with: /approve plugin:approval-1 allow-once|allow-always|deny",
    );
    expect(payload?.text).toContain("React with:");
    expect(payload?.text).toContain("👍 Allow Once");
    expect(payload?.text).toContain("👎 Deny");
    expect(payload?.text).not.toContain("1️⃣ Allow Once");
    expect(payload?.text).not.toContain("2️⃣ Allow Always");
    expect(payload?.text).not.toContain("3️⃣ Deny");
    expect(payload?.text).not.toContain("<id>");
    expect(payload?.presentation).toMatchObject({
      blocks: [
        {
          type: "buttons",
          buttons: ["allow-once", "allow-always", "deny"].map((decision) => ({
            action: {
              type: "approval",
              approvalId: "plugin:approval-1",
              approvalKind: "plugin",
              decision,
            },
          })),
        },
      ],
    });
  });

  it(
    "does not report target-mode availability when no WhatsApp target matches",
    checks.noMatchingTarget,
  );

  it("applies agent and session filters to native handling", checks.requestFilters);

  it(
    "matches account-scoped top-level WhatsApp targets only for that account",
    checks.accountScopedTargets,
  );

  it(
    "suppresses forwarding fallback only when the exact session-origin native target matches",
    checks.exactSessionTarget,
  );

  it(
    "does not suppress target-only forwarding when native delivery cannot bind that target",
    checks.targetOnlyFallback,
  );

  it(
    "suppresses both-mode explicit targets that omit the origin account id",
    checks.unscopedBothTarget,
  );

  it(
    "suppresses both-mode unscoped targets through the configured default WhatsApp account",
    checks.defaultAccountBothTarget,
  );

  it("allows group-origin emoji approvals only after exec forwarding and approvers are configured", async () => {
    const request = buildExecRequest("120363401234567890@g.us");
    const resolveOrigin = (allowFrom?: string[]) =>
      whatsappApprovalCapability.nativeAsync?.resolveOriginTarget?.({
        cfg: buildConfig({
          channel: allowFrom ? { allowFrom } : undefined,
          approvals: { exec: { enabled: true } },
        }),
        accountId: "default",
        approvalKind: "exec",
        request,
      });
    expect(await resolveOrigin()).toBeNull();
    expect(await resolveOrigin(["+15551230000"])).toEqual({
      to: "120363401234567890@g.us",
      accountId: "default",
    });
  });

  describe("named-account group isolation thread", () => {
    const group = "120363401234567890@g.us";
    const isolationThread = "whatsapp-account-work";
    const cfg: OpenClawConfig = {
      channels: {
        whatsapp: {
          enabled: true,
          accounts: {
            work: { enabled: true, allowFrom: ["+15551230000"] },
            other: { enabled: true, allowFrom: ["+15551230000"] },
          },
        },
      },
      approvals: { plugin: { enabled: true } },
    };
    const request = buildPluginRequest(group, {
      turnSourceAccountId: "work",
      turnSourceThreadId: isolationThread,
      sessionKey: `agent:main:whatsapp:group:${group}:thread:${isolationThread}`,
    });
    const suppress = (
      target: Partial<{ to: string; accountId: string; threadId: string; source: string }>,
    ) =>
      whatsappApprovalCapability.delivery?.shouldSuppressForwardingFallbackAsync?.({
        cfg,
        approvalKind: "plugin",
        target: {
          channel: "whatsapp",
          to: group,
          accountId: "work",
          threadId: isolationThread,
          source: "session",
          ...target,
        } as never,
        request,
      });

    it("suppresses forwarding to the same group thread that native delivery already covers", async () => {
      expect(await suppress({})).toBe(true);
    });

    it.each([
      [
        "another account's group session",
        { accountId: "other", threadId: "whatsapp-account-other" },
      ],
      ["a different group", { to: "120363409999999999@g.us" }],
    ])("keeps forwarding fallback for %s", async (_name, target) => {
      expect(await suppress(target)).toBe(false);
    });
  });
});
