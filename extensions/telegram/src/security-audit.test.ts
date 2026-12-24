import { resolveChannelGroupPolicy } from "openclaw/plugin-sdk/channel-policy";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { resolveTelegramGroupAllowFromContext } from "./bot/helpers.js";
import {
  evaluateTelegramGroupBaseAccess,
  evaluateTelegramGroupPolicyAccess,
} from "./group-access.js";
import { resolveTelegramScopedGroupConfig } from "./group-config-helpers.js";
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
        title: "Telegram group has no effective sender allowlist",
        detail:
          "At least one Telegram group or topic has no sender allowlist in effect; any member there can send messages to the agent.",
        remediation:
          'Set channels.telegram.groupAllowFrom or per-group groups.<id>.allowFrom to explicit numeric Telegram user IDs. When the effective groupPolicy is "open", account-level lists do not limit messages: give the group or topic its own allowFrom, or use groupPolicy "allowlist" together with a numeric sender list. Pairing authorizes DM senders only.',
      },
    ]);
  });

  it.each([
    ["missing", {}, "At least one Telegram group or topic has no sender allowlist in effect"],
    [
      "wildcard",
      { groupAllowFrom: ["*"] },
      'At least one Telegram group or topic uses a sender allowlist with "*" or an access group that matches every sender',
    ],
  ])("reports %s message access with text commands off", async (id, config, reason) => {
    const findings = await audit({ groups: { "-1": {} }, ...config }, { text: false });
    expect(findings).toMatchObject([
      {
        checkId: `channels.telegram.groups.allowFrom.${id}`,
        severity: "critical",
        detail: `${reason}; any member there can send messages to the agent.`,
      },
    ]);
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

const accessGroups: OpenClawConfig["accessGroups"] = {
  everyone: { type: "message.senders", members: { telegram: ["*"] } },
  blank: { type: "message.senders", members: { telegram: [" "] } },
};

async function strangerIsAdmitted(config: ResolvedTelegramAccount["config"], pairedIds: string[]) {
  const telegramCfg = { groupPolicy: "allowlist" as const, ...config };
  const cfg: OpenClawConfig = { channels: { telegram: telegramCfg }, accessGroups };
  const groups = Object.entries(config.groups ?? {});
  for (const chatId of ["-100999", ...groups.map(([id]) => id).filter((id) => id !== "*")]) {
    const topicIds = groups.flatMap(([, group]) => Object.keys(group?.topics ?? {}));
    for (const messageThreadId of [undefined, 99, ...topicIds.map(Number).filter(Boolean)]) {
      const access = {
        ...(await resolveTelegramGroupAllowFromContext({
          cfg,
          chatId,
          isGroup: true,
          isForum: messageThreadId !== undefined,
          messageThreadId,
          senderId: "777",
          allowFrom: config.allowFrom,
          groupAllowFrom: config.groupAllowFrom ?? config.allowFrom,
          readChannelAllowFromStore: async () => pairedIds,
          resolveTelegramGroupConfig: (id, topicId) =>
            resolveTelegramScopedGroupConfig(telegramCfg, id, topicId),
        })),
        cfg,
        telegramCfg,
        chatId,
        isGroup: true,
        senderId: "777",
        enforceAllowOverride: true,
        requireSenderForAllowOverride: true,
        enforceAllowlistAuthorization: true,
        allowEmptyAllowlistEntries: false,
        resolveGroupPolicy: () =>
          resolveChannelGroupPolicy({ cfg, channel: "telegram", groupId: chatId }),
      };
      if (
        evaluateTelegramGroupBaseAccess(access).allowed &&
        evaluateTelegramGroupPolicyAccess(access).allowed
      ) {
        return true;
      }
    }
  }
  return false;
}

describe("Telegram group findings match runtime admission", () => {
  const everyone = ["accessGroup:everyone"];
  const own = { allowFrom: ["111"] };
  type Case = [string, ResolvedTelegramAccount["config"], string[], string[]?];

  it.each<Case>([
    [
      "a disabled group after DM pairing",
      { groups: { "-1": { groupPolicy: "disabled" } } },
      [],
      ["9"],
    ],
    ["a group with enabled: false", { groups: { "-1": { enabled: false } } }, []],
    [
      "a disabled account with a group override",
      { groupPolicy: "disabled", groupAllowFrom: ["*"], groups: { "-1": { groupPolicy: "open" } } },
      [],
    ],
    [
      "a disabled group that inherits a wildcard access group",
      { groupAllowFrom: everyone, groups: { "-1": { groupPolicy: "disabled" } } },
      [],
    ],
    [
      "a topic that reopens a disabled group",
      {
        groupAllowFrom: everyone,
        groups: {
          "-1": { groupPolicy: "disabled", topics: { "42": { groupPolicy: "allowlist" } } },
        },
      },
      ["wildcard"],
    ],
    [
      "a reopened topic with a list from the default topic",
      {
        groupAllowFrom: everyone,
        groups: {
          "-1": {
            groupPolicy: "disabled",
            topics: { "*": own, "42": { groupPolicy: "allowlist" } },
          },
        },
      },
      [],
    ],
    ["a root wildcard no group uses", { groupAllowFrom: ["*"], groups: { "-1": own } }, []],
    ["a root access group no group uses", { groupAllowFrom: everyone, groups: { "-1": own } }, []],
    [
      "an inherited root wildcard",
      { groupAllowFrom: ["*"], groups: { "-1": own, "-2": {} } },
      ["wildcard"],
    ],
    ["an inherited access group", { groupAllowFrom: everyone, groups: { "-1": {} } }, ["wildcard"]],
    [
      "an access group with blank members",
      { groupAllowFrom: ["accessGroup:blank"], groups: { "-1": {} } },
      ["wildcard"],
    ],
    [
      "a topic wildcard under a numeric root list",
      { groupAllowFrom: ["111"], groups: { "-1": { topics: { "7": { allowFrom: ["*"] } } } } },
      ["wildcard"],
    ],
    [
      "a default-topic wildcard access group",
      { groupAllowFrom: ["111"], groups: { "-1": { topics: { "*": { allowFrom: everyone } } } } },
      ["wildcard"],
    ],
    [
      "a group wildcard under a numeric root list",
      { groupAllowFrom: ["111"], groups: { "-1": { allowFrom: ["*"] } } },
      ["wildcard"],
    ],
    ["a group without a list", { groups: { "-1": {} } }, ["missing"]],
    ["a sibling without a list", { groups: { "-1": own, "-2": {} } }, ["missing"]],
    [
      "a wildcard group and a sibling without a list",
      { groups: { "-1": { allowFrom: ["*"] }, "-2": {} } },
      ["wildcard", "missing"],
    ],
    ["a group with an empty list", { groups: { "-1": { allowFrom: [] } } }, []],
    ["only a default group without a list", { groups: { "*": {} } }, []],
    [
      "an open default group without a list",
      { groups: { "*": { groupPolicy: "open" } } },
      ["missing"],
    ],
    [
      "a wildcard in the pairing store",
      { groupAllowFrom: ["111"], groups: { "-1": {} } },
      [],
      ["*"],
    ],
    ["open groups without a list", { groupPolicy: "open" }, ["missing"]],
    ["a wildcard list without groups", { groupAllowFrom: ["*"] }, []],
    ["a numeric account fallback", { allowFrom: [111], groups: { "-1": {} } }, []],
    ["a wildcard account fallback", { allowFrom: ["*"], groups: { "-1": {} } }, ["missing"]],
    ["a blank account fallback", { allowFrom: [" "], groups: { "-1": {} } }, ["missing"]],
    [
      "an open group that ignores the numeric root list",
      { groupAllowFrom: ["111"], groups: { "-1": { groupPolicy: "open" } } },
      ["missing"],
    ],
    [
      "an open topic that ignores the numeric root list",
      { groupAllowFrom: ["111"], groups: { "-1": { topics: { "42": { groupPolicy: "open" } } } } },
      ["missing"],
    ],
    [
      "an open default group that ignores the numeric account list",
      { allowFrom: ["111"], groups: { "*": { groupPolicy: "open" } } },
      ["missing"],
    ],
    [
      "an open group with its own list",
      { groupAllowFrom: ["111"], groups: { "-1": { groupPolicy: "open", ...own } } },
      [],
    ],
    [
      "an allowlist group with a numeric root list",
      { groupAllowFrom: ["111"], groups: { "-1": { groupPolicy: "allowlist" } } },
      [],
    ],
  ])("for %s", async (_, config, expected, pairedIds = []) => {
    readChannelAllowFromStoreMock.mockReset().mockResolvedValue(pairedIds);
    const findings = await audit(config, undefined, accessGroups);
    expect(findings.map(({ checkId }) => checkId.split(".").at(-1))).toEqual(expected);
    expect(await strangerIsAdmitted(config, pairedIds)).toBe(expected.length > 0);
  });

  it("leaves an open account with a numeric list to the groups.open warning", async () => {
    const config = { groupPolicy: "open" as const, groupAllowFrom: ["111"], groups: { "-1": {} } };
    expect(await audit(config)).toEqual([]);
    expect(await strangerIsAdmitted(config, [])).toBe(true);
  });
});
