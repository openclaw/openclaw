import type { TelegramGroupConfig } from "openclaw/plugin-sdk/config-contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../runtime-api.js";
import type { ResolvedTelegramAccount } from "./accounts.js";
import { isTelegramHistorySenderAllowed } from "./history-policy.js";
import { collectTelegramSecurityAuditFindings } from "./security-audit.js";

const { readChannelAllowFromStoreMock } = vi.hoisted(() => ({
  readChannelAllowFromStoreMock: vi.fn(async () => [] as string[]),
}));

vi.mock("openclaw/plugin-sdk/conversation-runtime", () => ({
  readChannelAllowFromStore: readChannelAllowFromStoreMock,
}));

const accessGroups: OpenClawConfig["accessGroups"] = {
  everyone: { type: "message.senders", members: { telegram: ["*"] } },
  mixed: { type: "message.senders", members: { telegram: ["al\nice\u001b[2J"], "*": ["*"] } },
  blank: { type: "message.senders", members: { telegram: [" "] } },
  owners: { type: "message.senders", members: { telegram: ["123456789", "alice"] } },
  discordOnly: { type: "message.senders", members: { discord: ["5"] } },
  audience: { type: "discord.channelAudience", guildId: "1", channelId: "2" },
  ...JSON.parse(
    '{"noMembers":{"type":"message.senders"},"bad":{"type":"message.senders","members":{"telegram":[1,{"toString":null}],"*":5}}}',
  ),
};

function audit(config: ResolvedTelegramAccount["config"], commands?: OpenClawConfig["commands"]) {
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

async function unlistedSenderIsAdmitted(config: ResolvedTelegramAccount["config"]) {
  const cfg = {
    channels: { telegram: { groupPolicy: "allowlist" as const, ...config } },
    accessGroups,
  };
  for (const chatId of ["-1", "-2", "-3"]) {
    for (const threadId of [undefined, 7, 42]) {
      const scope = { cfg, accountId: "default", chatId, threadId, senderId: "777" };
      if (await isTelegramHistorySenderAllowed(scope)) {
        return true;
      }
    }
  }
  return false;
}

const everyone = { groupAllowFrom: ["accessGroup:everyone"] };
const own = { allowFrom: ["111"] };
const numeric = { groupAllowFrom: ["111"] };
const inGroup = (group: TelegramGroupConfig) => ({ groups: { "-1": group } });

describe("Telegram security audit findings", () => {
  beforeEach(() => {
    readChannelAllowFromStoreMock.mockReset().mockResolvedValue([]);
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

  it.each([
    ["accessGroup:everyone", []],
    ["accessGroup:mixed", ["accessGroups.mixed.members.telegram: al\\nice"]],
    ["accessGroup:owners", ["accessGroups.owners.members.telegram: alice"]],
    ["accessGroup:discordOnly", []],
    ["accessGroup:bad", []],
    ["accessGroup:noMembers", []],
    ["accessGroup:audience", ["accessGroup:audience"]],
  ])("lists the invalid entries behind %s", async (entry, invalid) => {
    const findings = await audit({ dmPolicy: "allowlist", allowFrom: [entry] });
    expect(findings.map(({ detail }) => detail.split("entries: ")[1])).toEqual(
      invalid.map((value) => `${value}.`),
    );
  });

  it("lists invalid group and pairing store entries", async () => {
    readChannelAllowFromStoreMock.mockResolvedValue(["9", "@old"]);
    const [finding] = await audit({ groupAllowFrom: ["@TrustedOperator"], ...inGroup(own) });
    expect(finding?.detail).toMatch(/entries: @old, @TrustedOperator\.$/);
    expect(finding?.remediation).toContain("or fix the access group reference");
  });

  it.each<[string, ResolvedTelegramAccount["config"], string[]]>([
    ["a group without a list", inGroup({}), ["missing"]],
    [
      "a wildcard group and a sibling without a list",
      { groups: { "-1": { allowFrom: ["*"] }, "-2": {} } },
      ["wildcard", "missing"],
    ],
    ["a null group entry", { groups: JSON.parse('{ "-1": null }') }, []],
    ["a group with enabled: false", inGroup({ enabled: false }), []],
    [
      "a topic with enabled: false",
      inGroup({ ...own, topics: { "7": { enabled: false, allowFrom: ["*"] } } }),
      [],
    ],
    ["only a default group", { groups: { "*": {} } }, []],
    ["an open default group", { groups: { "*": { groupPolicy: "open" } } }, ["missing"]],
    ["an open account without groups", { groupPolicy: "open" }, ["missing"]],
    ["a numeric account list", { allowFrom: [111], ...inGroup({}) }, []],
    ["a wildcard account list", { allowFrom: ["*"], ...inGroup({}) }, ["missing"]],
    ["a blank account list", { allowFrom: [" "], ...inGroup({}) }, ["missing"]],
    ["a wildcard replaced by an empty list", { ...everyone, ...inGroup({ allowFrom: [] }) }, []],
    ["an inherited wildcard", { groupAllowFrom: ["*"], ...inGroup({}) }, ["wildcard"]],
    [
      "a blank access group",
      { groupAllowFrom: ["accessGroup:blank"], ...inGroup({}) },
      ["wildcard"],
    ],
    [
      "an access group without Telegram members",
      { groupAllowFrom: ["accessGroup:discordOnly"], ...inGroup({}) },
      [],
    ],
    [
      "a topic wildcard",
      { ...numeric, ...inGroup({ topics: { "7": { allowFrom: ["*"] } } }) },
      ["wildcard"],
    ],
    [
      "topic keys no message selects",
      {
        ...numeric,
        ...inGroup({
          topics: { "007": { allowFrom: ["*"] }, "99999999999999999999": { groupPolicy: "open" } },
        }),
      },
      [],
    ],
    [
      "group keys no message selects",
      { groups: { "-01": {}, "-1.5": {}, "123": {}, "@team": { groupPolicy: "open" } } },
      [],
    ],
    [
      "an open group in a disabled account",
      { groupPolicy: "disabled", ...inGroup({ groupPolicy: "open" }) },
      [],
    ],
    ["a disabled group", { ...everyone, ...inGroup({ groupPolicy: "disabled" }) }, []],
    [
      "a topic that reopens a disabled group",
      {
        ...everyone,
        ...inGroup({ groupPolicy: "disabled", topics: { "42": { groupPolicy: "allowlist" } } }),
      },
      ["wildcard"],
    ],
    [
      "an open topic with the default topic's list",
      { ...numeric, ...inGroup({ topics: { "*": own, "42": { groupPolicy: "open" } } }) },
      [],
    ],
    [
      "an open topic",
      { ...numeric, ...inGroup({ topics: { "42": { groupPolicy: "open" } } }) },
      ["missing"],
    ],
    [
      "an open group with its own list",
      { ...numeric, ...inGroup({ groupPolicy: "open", ...own }) },
      [],
    ],
  ])("matches runtime admission for %s", async (_, config, expected) => {
    readChannelAllowFromStoreMock.mockResolvedValue(["9", "*"]);
    const findings = await audit(config, { text: false });
    expect(
      findings
        .filter(({ severity }) => severity === "critical")
        .map(({ checkId }) => checkId.replace("channels.telegram.groups.allowFrom.", "")),
    ).toEqual(expected);
    expect(await unlistedSenderIsAdmitted(config)).toBe(expected.length > 0);
  });

  it("leaves an open account with a numeric list to the groups.open warning", async () => {
    const config = { ...numeric, groupPolicy: "open" as const, ...inGroup({}) };
    expect(await audit(config)).toEqual([]);
    expect(await unlistedSenderIsAdmitted(config)).toBe(true);
  });
});
