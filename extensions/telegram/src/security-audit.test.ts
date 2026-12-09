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
  accountId = "default",
) {
  const account: ResolvedTelegramAccount = {
    accountId,
    enabled: true,
    token: "t",
    tokenSource: "config",
    tokenStatus: "available",
    config: { enabled: true, botToken: "t", groupPolicy: "allowlist", ...config },
  };
  return collectTelegramSecurityAuditFindings({
    cfg: { channels: { telegram: account.config }, commands, accessGroups },
    account,
    accountId,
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

  it.each<Record<string, string[]>>([
    { telegram: ["111111111"] },
    { telegram: ["111111111", "222222222"] },
    { telegram: ["*"] },
    { discord: ["discord:111", "discord:222"] },
  ])("accepts a static DM access group with members %j", async (members) => {
    const findings = await audit({ allowFrom: ["accessGroup:owners"] }, undefined, {
      owners: { type: "message.senders", members },
    });
    expect(findings).toStrictEqual([]);
  });

  it("reports invalid static members by bucket without echoing values or treating tg:* as a wildcard", async () => {
    const findings = await audit(
      {
        allowFrom: ["accessGroup:owners"],
        groups: { "-100": { allowFrom: ["accessGroup:owners"] } },
        groupAllowFrom: ["accessGroup:owners"],
      },
      undefined,
      {
        owners: {
          type: "message.senders",
          members: {
            "*": ["discord:secret_123"],
            telegram: ["111", "@secret_handle", "tg:*", "tg: 111", "accessGroup:nested"],
          },
        },
        nested: { type: "message.senders", members: { telegram: ["222", "333"] } },
      },
    );
    expect(findings).toStrictEqual([
      expect.objectContaining({
        checkId: "channels.telegram.allowFrom.access_group_invalid_members",
        severity: "warn",
        detail: expect.stringContaining(
          'accessGroups.owners.members["*"] (1 invalid entry), accessGroups.owners.members.telegram (4 invalid entries)',
        ),
        remediation: expect.stringContaining("positive numeric Telegram user IDs"),
      }),
    ]);
    const output = JSON.stringify(findings);
    for (const entry of [
      "discord:secret_123",
      "@secret_handle",
      "tg:*",
      "tg: 111",
      "accessGroup:nested",
    ]) {
      expect(output).not.toContain(entry);
    }
  });

  it.each([
    { bucket: "telegram", path: "accessGroups.everyone.members.telegram" },
    { bucket: "*", path: 'accessGroups.everyone.members["*"]' },
  ])(
    "reports a bare static wildcard from $bucket in both finding fields",
    async ({ bucket, path }) => {
      const findings = await audit(
        { groupPolicy: "open", groupAllowFrom: ["accessGroup:everyone"] },
        undefined,
        { everyone: { type: "message.senders", members: { [bucket]: ["*"] } } },
      );
      expect(findings).toStrictEqual([
        expect.objectContaining({
          checkId: "channels.telegram.groups.allowFrom.wildcard",
          severity: "critical",
          detail: expect.stringContaining(path),
          remediation: expect.stringContaining(path),
        }),
      ]);
    },
  );

  it("emits group reference warnings before the wildcard finding and lists its actual sources", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["*"]);
    const findings = await audit(
      {
        groupAllowFrom: [
          "*",
          "accessGroup:everyone",
          "accessGroup:missing",
          "accessGroup:audience",
        ],
        groups: { "-100": { allowFrom: ["accessGroup:missing", "accessGroup:audience"] } },
      },
      undefined,
      {
        everyone: { type: "message.senders", members: { "*": ["*"], telegram: ["*"] } },
        audience: { type: "discord.channelAudience", guildId: "guild", channelId: "channel" },
      },
    );
    const sources =
      'accessGroups.everyone.members["*"], accessGroups.everyone.members.telegram, channels.telegram.groupAllowFrom, pairing store';
    expect(findings).toStrictEqual([
      expect.objectContaining({
        checkId: "channels.telegram.groups.access_group_missing",
        severity: "warn",
        detail: expect.stringContaining(
          "channels.telegram.groupAllowFrom references accessGroup:missing",
        ),
      }),
      expect.objectContaining({
        checkId: "channels.telegram.groups.access_group_dynamic",
        severity: "warn",
        detail: expect.stringContaining(
          'channels.telegram.groupAllowFrom references accessGroup:audience (type "discord.channelAudience")',
        ),
      }),
      expect.objectContaining({
        checkId: "channels.telegram.groups.allowFrom.wildcard",
        severity: "critical",
        detail: `Telegram group sender allowlist contains "*" in ${sources}, which allows any group member to run /… commands and control directives.`,
        remediation: `Remove "*" from ${sources}; prefer explicit numeric Telegram user IDs.`,
      }),
    ]);
    expect(findings[0]?.detail).not.toContain("groups.-100");
    expect(findings[1]?.detail).not.toContain("groups.-100");
  });

  it("preserves the wildcard finding for direct and pairing-store wildcards", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["*"]);
    const findings = await audit({ groupPolicy: "open", groupAllowFrom: ["*"] });
    expect(findings).toStrictEqual([
      {
        checkId: "channels.telegram.groups.allowFrom.wildcard",
        severity: "critical",
        title: "Telegram group allowlist contains wildcard",
        detail:
          'Telegram group sender allowlist contains "*", which allows any group member to run /… commands and control directives.',
        remediation:
          'Remove "*" from channels.telegram.groupAllowFrom and pairing store; prefer explicit numeric Telegram user IDs.',
      },
    ]);
  });

  it.each(["accessGroup:owners", "tg:accessGroup:owners"])(
    "does not expand the pairing-store entry %j",
    async (entry) => {
      readChannelAllowFromStoreMock.mockResolvedValue(["222", entry]);
      const findings = await audit(
        { dmPolicy: "pairing", groupPolicy: "open", allowFrom: ["accessGroup:direct"] },
        undefined,
        {
          direct: { type: "message.senders", members: { telegram: ["111"] } },
          owners: { type: "message.senders", members: { telegram: ["*", "@store_secret"] } },
        },
      );
      expect(findings).toStrictEqual([
        expect.objectContaining({
          checkId: "channels.telegram.allowFrom.invalid_entries",
          severity: "warn",
          detail: expect.stringContaining(
            "Found non-numeric allowFrom entries: accessGroup:owners.",
          ),
        }),
      ]);
    },
  );

  it("preserves a malformed configured group prefix and cleans direct, store, and group samples", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["@store\x1b\tentry"]);
    const findings = await audit(
      {
        allowFrom: ["tg:accessGroup:owners", "accessGroup:"],
        groupPolicy: "open",
        groupAllowFrom: ["accessGroup:every\x07one"],
      },
      undefined,
      { "every\x07one": { type: "message.senders", members: { telegram: ["*"] } } },
    );
    expect(findings).toStrictEqual([
      expect.objectContaining({
        checkId: "channels.telegram.allowFrom.invalid_entries",
        detail: expect.stringContaining("tg:accessGroup:owners, accessGroup:, @store entry."),
      }),
      expect.objectContaining({
        checkId: "channels.telegram.groups.allowFrom.wildcard",
        detail: expect.stringContaining("accessGroups.every one.members.telegram"),
        remediation: expect.stringContaining("accessGroups.every one.members.telegram"),
      }),
    ]);
  });

  it("reports group references at their scopes without a missing sender-list finding", async () => {
    const findings = await audit(
      {
        allowFrom: ["accessGroup:dmMissing", "accessGroup:audience"],
        groupAllowFrom: ["accessGroup:missing"],
        groups: {
          "-1\x0700": {
            topics: { "99": { allowFrom: ["accessGroup:audience"] } },
          },
        },
      },
      undefined,
      { audience: { type: "discord.channelAudience", guildId: "guild", channelId: "channel" } },
    );
    expect(findings).toStrictEqual([
      expect.objectContaining({
        checkId: "channels.telegram.groups.access_group_missing",
        severity: "warn",
        detail: expect.stringContaining(
          "channels.telegram.groupAllowFrom references accessGroup:missing",
        ),
      }),
      expect.objectContaining({
        checkId: "channels.telegram.groups.access_group_dynamic",
        severity: "warn",
        detail: expect.stringContaining(
          "channels.telegram.groups.-1 00.topics.99.allowFrom references accessGroup:audience",
        ),
      }),
    ]);
  });

  it("projects configured account, group and topic lists for the selected account", async () => {
    const findings = await audit(
      {
        allowFrom: ["accessGroup:accountSenders"],
        groupAllowFrom: ["accessGroup:groupSenders"],
        groups: {
          "-100": {
            allowFrom: ["accessGroup:chatSenders"],
            topics: { "99": { allowFrom: ["accessGroup:topicSenders"] } },
          },
        },
      },
      undefined,
      {
        accountSenders: { type: "message.senders", members: { telegram: ["111"] } },
        groupSenders: { type: "message.senders", members: { telegram: ["222"] } },
        chatSenders: { type: "message.senders", members: { "*": ["discord:chat_secret"] } },
        topicSenders: { type: "message.senders", members: { telegram: ["@topic_secret"] } },
      },
      "work",
    );
    expect(readChannelAllowFromStoreMock).toHaveBeenCalledWith("telegram", process.env, "work");
    expect(findings).toStrictEqual([
      expect.objectContaining({
        checkId: "channels.telegram.allowFrom.access_group_invalid_members",
        detail: expect.stringContaining(
          'accessGroups.chatSenders.members["*"] (1 invalid entry), accessGroups.topicSenders.members.telegram (1 invalid entry)',
        ),
      }),
    ]);
    expect(JSON.stringify(findings)).not.toContain("_secret");
  });

  it("validates DM static members without reading the store or inspecting groups when text commands are disabled", async () => {
    const findings = await audit(
      { allowFrom: ["accessGroup:owners"], groupAllowFrom: ["*", "accessGroup:missing"] },
      { text: false },
      { owners: { type: "message.senders", members: { telegram: ["tg:*"] } } },
    );
    expect(findings).toStrictEqual([
      expect.objectContaining({
        checkId: "channels.telegram.allowFrom.access_group_invalid_members",
        severity: "warn",
        detail: expect.stringContaining("accessGroups.owners.members.telegram (1 invalid entry)"),
      }),
    ]);
    expect(readChannelAllowFromStoreMock).not.toHaveBeenCalled();
  });
});
