import { describe, expect, it } from "vitest";
import { collectSecurityAuditFindings } from "./audit.test-support.js";

const accounts = {
  clickclack: { token: "synthetic-fixture", baseUrl: "https://example.test", workspace: "audit" },
  twitch: {
    username: "auditbot",
    accessToken: "oauth:synthetic-fixture",
    clientId: "synthetic-fixture",
    channel: "auditroom",
  },
};

describe("security audit resolved group access", () => {
  it.each([
    { channel: "clickclack", settings: {}, open: true },
    { channel: "clickclack", settings: { allowFrom: ["usr_1"] }, open: false },
    { channel: "clickclack", settings: { enabled: false }, open: false },
    { channel: "twitch", settings: {}, open: true },
    { channel: "twitch", settings: { allowFrom: [], allowedRoles: ["all"] }, open: false },
    { channel: "twitch", settings: { allowedRoles: ["moderator"] }, open: false },
    { channel: "twitch", settings: { allowedRoles: ["all"] }, open: true },
    { channel: "twitch", settings: { allowFrom: ["*"] }, open: true },
  ] as const)("reports $channel $settings as open=$open", async ({ channel, settings, open }) => {
    const findings = await collectSecurityAuditFindings(
      { channels: { [channel]: { ...accounts[channel], ...settings } } },
      { plugins: undefined },
    );
    const byId = new Map(findings.map((finding) => [finding.checkId, finding]));
    expect(byId.get("summary.attack_surface")?.detail).toContain(`groups: open=${open ? 1 : 0},`);
    expect(byId.has(`channels.${channel}.group.open`)).toBe(open);
    const elevated = byId.get("security.exposure.open_groups_with_elevated");
    if (open) {
      expect(elevated?.detail).toContain(`channels.${channel}`);
    } else {
      expect(elevated).toBeUndefined();
    }
  });
});
