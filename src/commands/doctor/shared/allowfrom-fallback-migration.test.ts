import { describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { maybeRepairGroupAllowFromFallback } from "./allowfrom-fallback-migration.js";

vi.mock("../channel-capabilities.js", () => ({
  getDoctorChannelCapabilities: (channelName?: string) => ({
    dmAllowFromMode: channelName === "matrix" ? "nestedOnly" : "topOnly",
    groupModel: "sender",
    groupAllowFromFallbackToAllowFrom: channelName !== "discord",
    warnOnEmptyGroupSenderAllowlist: true,
  }),
}));
const migrate = (channels: OpenClawConfig["channels"]) =>
  maybeRepairGroupAllowFromFallback({ channels });
function expectUnchanged(channels: OpenClawConfig["channels"]) {
  expect(migrate(channels)).toEqual({ config: { channels }, changes: [] });
}

const channelDm = ["channel-dm"];
const accountDm = ["account-dm"];
const channelGroup = ["channel-group"];
const accountGroup = ["account-group"];
const presenceCases = [
  ["absent/absent", undefined, undefined, channelDm, accountDm, 2],
  ["absent/empty", undefined, [], channelDm, [], 1],
  ["absent/authored", undefined, accountGroup, channelDm, accountGroup, 1],
  ["empty/absent", [], undefined, [], undefined, 0],
  ["empty/empty", [], [], [], [], 0],
  ["empty/authored", [], accountGroup, [], accountGroup, 0],
  ["authored/absent", channelGroup, undefined, channelGroup, undefined, 0],
  ["authored/empty", channelGroup, [], channelGroup, [], 0],
  ["authored/authored", channelGroup, accountGroup, channelGroup, accountGroup, 0],
] as const;

function presenceConfig(
  channel: "telegram" | "signal",
  channelList: readonly string[] | undefined,
  accountList: readonly string[] | undefined,
): OpenClawConfig["channels"] {
  return {
    [channel]: {
      groupPolicy: "allowlist",
      allowFrom: [...channelDm],
      ...(channelList === undefined ? {} : { groupAllowFrom: [...channelList] }),
      accounts: {
        work: {
          allowFrom: [...accountDm],
          ...(accountList === undefined ? {} : { groupAllowFrom: [...accountList] }),
        },
      },
    },
  };
}

describe.each(["telegram", "signal"] as const)("authored group-list presence for %s", (channel) => {
  it.each(presenceCases)(
    "preserves %s",
    (_name, beforeChannel, beforeAccount, afterChannel, afterAccount, changes) => {
      const channels = presenceConfig(channel, beforeChannel, beforeAccount);
      const original = structuredClone(channels);
      const expected = { channels: presenceConfig(channel, afterChannel, afterAccount) };

      const result = migrate(channels);

      expect(result.config).toStrictEqual(expected);
      expect(result.changes).toHaveLength(changes);
      expect(maybeRepairGroupAllowFromFallback(result.config)).toStrictEqual({
        config: expected,
        changes: [],
      });
      expect(channels).toStrictEqual(original);
    },
  );
});

it.each([
  [
    "disabled scopes and unsupported fallback",
    {
      disabled: { enabled: false, allowFrom: ["user"] },
      telegram: { accounts: { disabled: { enabled: false, allowFrom: ["user"] } } },
      discord: { allowFrom: ["user"] },
      tools: { allowFrom: ["user"] },
    },
  ],
  [
    "schema without groupAllowFrom",
    { slack: { allowFrom: ["U123"], accounts: { workspace: { allowFrom: ["U456"] } } } },
  ],
  ["missing generated schema", { agentmail: { allowFrom: ["someone@example.com"] } }],
] satisfies Array<[string, OpenClawConfig["channels"]]>)("preserves %s", (_name, channels) =>
  expectUnchanged(channels),
);

it("skips only the account that limits open DMs with a list and its parent", () => {
  const work = { dmPolicy: "open" as const, allowFrom: accountDm };
  const root = { dmPolicy: "allowlist" as const, allowFrom: channelDm };
  expectUnchanged({ telegram: { ...root, accounts: { work } } });
  expectUnchanged({ telegram: { ...root, accounts: { work: { ...work, enabled: false } } } });

  const { config } = migrate({
    telegram: { ...root, accounts: { work, personal: { allowFrom: ["personal-dm"] } } },
  });
  expect(config.channels?.telegram).toEqual({
    ...root,
    accounts: { work, personal: { allowFrom: ["personal-dm"], groupAllowFrom: ["personal-dm"] } },
  });
});

it.each([["work-dm", "*"], ["*"]])(
  "does not copy an account wildcard Telegram ignores: %s",
  (...list) => {
    const root = { dmPolicy: "allowlist" as const, allowFrom: channelDm };
    expectUnchanged({
      telegram: { ...root, accounts: { work: { dmPolicy: "open", allowFrom: list } } },
    });

    const work = { dmPolicy: "allowlist" as const, allowFrom: list };
    const { config } = migrate({ telegram: { ...root, accounts: { work } } });
    expect(config.channels?.telegram?.accounts?.work).toEqual({
      ...work,
      groupAllowFrom: list.length > 1 ? ["work-dm"] : channelDm,
    });
  },
);

it("replaces an unusable boolean in groupAllowFrom", () => {
  const result = maybeRepairGroupAllowFromFallback({
    channels: { signal: { allowFrom: channelDm, groupAllowFrom: false } },
  } as never);
  expect(result.config.channels?.signal?.groupAllowFrom).toEqual(channelDm);
});

it.each(["111,222", 222])("keeps %j in groupAllowFrom, also for an account", (groupAllowFrom) => {
  expectUnchanged({
    telegram: {
      allowFrom: channelDm,
      groupAllowFrom,
      accounts: { work: { allowFrom: accountDm } },
    },
  } as never);
});

it.each(["telegram", "signal"])("fills blank text in groupAllowFrom for %s", (channel) => {
  const channels = { [channel]: { allowFrom: channelDm, groupAllowFrom: " " } } as never;
  expect(maybeRepairGroupAllowFromFallback({ channels }).config.channels?.[channel]).toEqual({
    allowFrom: channelDm,
    groupAllowFrom: channelDm,
  });
});

it.each(["account", "channel", "defaults"] as const)("preserves disabled %s policy", (scope) => {
  expectUnchanged({
    ...(scope === "defaults" ? { defaults: { groupPolicy: "disabled" } } : {}),
    signal: {
      ...(scope === "channel" ? { groupPolicy: "disabled" } : {}),
      accounts: {
        work: {
          ...(scope === "account" ? { groupPolicy: "disabled" } : {}),
          allowFrom: ["work-user"],
        },
      },
    },
  });
});

it("applies policy overrides and normalizes fallback senders without mutating input", () => {
  const channels: OpenClawConfig["channels"] = {
    defaults: { groupPolicy: "disabled" },
    telegram: { groupPolicy: "allowlist", allowFrom: [123, "accessGroup:ops", "123"] },
    signal: {
      groupPolicy: "disabled",
      allowFrom: ["parent-user"],
      accounts: { work: { groupPolicy: "allowlist", allowFrom: ["work-user"] } },
    },
  };
  const result = migrate(channels);
  expect(result.config.channels?.telegram?.groupAllowFrom).toEqual(["123", "accessGroup:ops"]);
  expect(result.config.channels?.signal?.groupAllowFrom).toBeUndefined();
  expect(result.config.channels?.signal?.accounts?.work?.groupAllowFrom).toEqual(["work-user"]);
  expect(maybeRepairGroupAllowFromFallback(result.config).changes).toEqual([]);
  expect(channels.telegram?.groupAllowFrom).toBeUndefined();
});

it("preserves account-scoped fallback without broadening to the channel", () => {
  const result = migrate({
    signal: {
      allowFrom: ["parent"],
      accounts: {
        work: { allowFrom: ["work-user"] },
        personal: { groupAllowFrom: ["personal-user"], allowFrom: ["ignored"] },
      },
    },
  });
  expect(result.config.channels?.signal).toMatchObject({
    groupAllowFrom: ["parent"],
    accounts: {
      work: { groupAllowFrom: ["work-user"] },
      personal: { groupAllowFrom: ["personal-user"] },
    },
  });
  expect(result.changes).toHaveLength(2);
});
