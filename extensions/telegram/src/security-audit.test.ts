import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { collectTelegramSecurityAuditFindings } from "./security-audit.js";

const { readChannelAllowFromStoreMock } = vi.hoisted(() => ({
  readChannelAllowFromStoreMock: vi.fn(async () => [] as string[]),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", () => ({
  readChannelAllowFromStore: readChannelAllowFromStoreMock,
}));

function audit(
  config: ResolvedTelegramAccount["config"],
  commands?: OpenClawConfig["commands"],
  accessGroups?: OpenClawConfig["accessGroups"],
) {
  const account: ResolvedTelegramAccount = {
    accountId: "default",
    enabled: true,
    token: "t",
    tokenSource: "config",
    tokenStatus: "available",
    config: { enabled: true, botToken: "t", groupPolicy: "allowlist", ...config },
  };
  return collectTelegramSecurityAuditFindings({
    cfg: { channels: { telegram: account.config }, commands, accessGroups },
    account,
    accountId: "default",
  });
}

describe("Telegram security audit findings", () => {
  beforeEach(() => {
    readChannelAllowFromStoreMock.mockReset().mockResolvedValue([]);
  });

  it.each<[ResolvedTelegramAccount["config"], string, string]>([
    [{ groups: { "-100123": {} } }, "groups.allowFrom.missing", "critical"],
    [
      { groups: { "-100123": {} }, groupAllowFrom: ["@TrustedOperator"] },
      "allowFrom.invalid_entries",
      "warn",
    ],
  ])("audits group policy %j", async (config, suffix, severity) => {
    const findings = await audit(config);
    expect(
      findings.find(({ checkId }) => checkId === `channels.telegram.${suffix}`)?.severity,
    ).toBe(severity);
  });

  it.each([undefined, { text: false }])(
    "warns about invalid DM entries (commands=%j)",
    async (commands) => {
      const findings = await audit(
        { dmPolicy: "allowlist", allowFrom: ["@TrustedOperator"] },
        commands,
      );
      expect(findings).toHaveLength(1);
      expect(findings).toMatchObject([
        { checkId: "channels.telegram.allowFrom.invalid_entries", severity: "warn" },
      ]);
      expect(readChannelAllowFromStoreMock).not.toHaveBeenCalled();
    },
  );

  it("reports a missing group sender allowlist after DM pairing", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["123456789"]);
    const findings = await audit({ groups: { "-100123": {} } });
    expect(findings).toMatchObject([
      {
        checkId: "channels.telegram.groups.allowFrom.missing",
        severity: "critical",
        remediation:
          "Set channels.telegram.groupAllowFrom or per-group groups.<id>.allowFrom to explicit numeric Telegram user IDs. Pairing authorizes DM senders only.",
      },
    ]);
  });

  it("uses numeric account allowFrom when groupAllowFrom is unset", async () => {
    const findings = await audit({ groups: { "-100123": {} }, allowFrom: [123456789] });
    expect(findings).not.toContainEqual(
      expect.objectContaining({ checkId: "channels.telegram.groups.allowFrom.missing" }),
    );
  });

  it.each<[string, ResolvedTelegramAccount["config"]]>([
    ["all senders", { dmPolicy: "open", allowFrom: ["*"] }],
    ["only whitespace", { allowFrom: [" "] }],
  ])("reports a missing group allowlist when account allowFrom has %s", async (_, config) => {
    const findings = await audit({ groups: { "-100123": {} }, ...config });
    expect(findings).toContainEqual(
      expect.objectContaining({
        checkId: "channels.telegram.groups.allowFrom.missing",
        severity: "critical",
      }),
    );
  });

  it("accepts a static access group with numeric Telegram senders in DM allowFrom", async () => {
    const findings = await audit(
      { dmPolicy: "allowlist", allowFrom: ["accessGroup:owners"] },
      undefined,
      { owners: { type: "message.senders", members: { telegram: ["123456789"] } } },
    );
    expect(findings).toEqual([]);
  });

  it("reports only the invalid member of a static Telegram sender group", async () => {
    const findings = await audit(
      { dmPolicy: "allowlist", allowFrom: ["accessGroup:owners"] },
      undefined,
      { owners: { type: "message.senders", members: { telegram: ["123456789", "alice"] } } },
    );
    expect(findings).toMatchObject([
      {
        checkId: "channels.telegram.allowFrom.invalid_entries",
        detail: expect.stringMatching(
          /Found non-numeric allowFrom entries: accessGroups\.owners\.members\.telegram: alice\.$/,
        ),
      },
    ]);
  });

  it.each([["*"], [" "]])(
    "reports a group sender wildcard for an access group with members %j",
    async (member) => {
      const findings = await audit(
        { groups: { "-100123": {} }, groupAllowFrom: ["accessGroup:ops"] },
        undefined,
        { ops: { type: "message.senders", members: { telegram: [member] } } },
      );
      expect(findings).toMatchObject([
        { checkId: "channels.telegram.groups.allowFrom.wildcard", severity: "critical" },
      ]);
    },
  );

  it.each<[string, ResolvedTelegramAccount["config"]["groups"]]>([
    ["every group has its own allowFrom", { "-100123": { allowFrom: ["123456789"] } }],
    [
      "the other group is disabled",
      { "-100123": { allowFrom: ["123456789"] }, "-100456": { enabled: false } },
    ],
    ["the only group has a disabled policy", { "-100123": { groupPolicy: "disabled" } }],
    [
      "every topic that reopens a disabled group has its own allowFrom",
      {
        "-100123": {
          groupPolicy: "disabled",
          topics: { "*": { allowFrom: ["123456789"] }, "42": { groupPolicy: "allowlist" } },
        },
      },
    ],
  ])("ignores a wildcard access group when %s", async (_, groups) => {
    const findings = await audit({ groups, groupAllowFrom: ["accessGroup:ops"] }, undefined, {
      ops: { type: "message.senders", members: { telegram: ["*"] } },
    });
    expect(findings).toEqual([]);
  });

  it.each<[string, ResolvedTelegramAccount["config"]["groups"]]>([
    [
      "another group inherits groupAllowFrom",
      { "-100123": { allowFrom: ["123456789"] }, "-100456": {} },
    ],
    [
      "a topic reopens a disabled group",
      { "-100123": { groupPolicy: "disabled", topics: { "42": { groupPolicy: "allowlist" } } } },
    ],
  ])("reports a wildcard access group when %s", async (_, groups) => {
    const findings = await audit({ groups, groupAllowFrom: ["accessGroup:ops"] }, undefined, {
      ops: { type: "message.senders", members: { telegram: ["*"] } },
    });
    expect(findings).toMatchObject([
      { checkId: "channels.telegram.groups.allowFrom.wildcard", severity: "critical" },
    ]);
  });

  it.each<[string, OpenClawConfig["accessGroups"]]>([
    ["missing", undefined],
    ["aud", { aud: { type: "discord.channelAudience", guildId: "1", channelId: "2" } }],
  ])("warns about an unresolved access group reference %s", async (name, accessGroups) => {
    const reference = `accessGroup:${name}`;
    const findings = await audit(
      { dmPolicy: "allowlist", allowFrom: [reference] },
      undefined,
      accessGroups,
    );
    expect(findings).toContainEqual(
      expect.objectContaining({
        checkId: "channels.telegram.allowFrom.invalid_entries",
        detail: expect.stringContaining(reference),
      }),
    );
  });
});
