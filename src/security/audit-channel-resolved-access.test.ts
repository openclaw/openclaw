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

const exposureIds = [
  "security.exposure.open_channels_with_exec",
  "security.exposure.open_groups_with_elevated",
  "security.exposure.open_groups_with_runtime_or_fs",
  "security.exposure.open_groups_with_control_plane_tools",
];

describe("security audit resolved group access", () => {
  it.each([
    { channel: "clickclack", settings: {}, open: true },
    { channel: "clickclack", settings: { allowFrom: [" * "] }, open: true },
    { channel: "clickclack", settings: { allowFrom: ["usr_1"] }, open: false },
    { channel: "clickclack", settings: { enabled: false }, open: false },
    { channel: "twitch", settings: {}, open: true },
    { channel: "twitch", settings: { allowFrom: [], allowedRoles: ["all"] }, open: false },
    { channel: "twitch", settings: { allowedRoles: ["moderator"] }, open: false },
    { channel: "twitch", settings: { allowedRoles: ["all"] }, open: true },
    { channel: "twitch", settings: { allowFrom: ["*"] }, open: true },
    { channel: "twitch", settings: { allowFrom: [" * "] }, open: true },
    { channel: "twitch", settings: { allowFrom: [" 12345 "] }, open: false },
  ] as const)("reports $channel $settings as open=$open", async ({ channel, settings, open }) => {
    const findings = await collectSecurityAuditFindings(
      { channels: { [channel]: { ...accounts[channel], ...settings } } },
      { plugins: undefined },
    );
    const byId = new Map(findings.map((finding) => [finding.checkId, finding]));
    expect(byId.get("summary.attack_surface")?.detail).toContain(`groups: open=${open ? 1 : 0},`);
    expect(byId.has(`channels.${channel}.group.open`)).toBe(open);
    for (const checkId of exposureIds) {
      const exposure = byId.get(checkId);
      if (open) {
        expect(exposure).toMatchObject({
          severity: "critical",
          detail: expect.stringContaining(`channels.${channel}`),
        });
      } else {
        expect(exposure).toBeUndefined();
      }
    }
  });
});
