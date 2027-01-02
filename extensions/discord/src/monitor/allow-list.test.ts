import { typedCases } from "openclaw/plugin-sdk/test-fixtures";
import { describe, expect, it } from "vitest";
import {
  type DiscordGuildEntryResolved,
  normalizeDiscordDisplaySlug,
  normalizeDiscordSlug,
  resolveDiscordChannelConfig,
  resolveDiscordChannelConfigWithFallback,
  resolveDiscordShouldRequireMention,
  resolveDiscordMemberAccessState,
} from "./allow-list.js";

describe("discord slug normalization", () => {
  it("keeps config slugs ASCII-only", () => {
    expect(normalizeDiscordSlug("\uC2E4\uD5D8")).toBe("");
    expect(normalizeDiscordSlug("baseline-\uAC80\uC99D")).toBe("baseline");
  });

  it("preserves Unicode in display slugs", () => {
    expect(normalizeDiscordDisplaySlug("\uC2E4\uD5D8")).toBe("\uC2E4\uD5D8");
    expect(normalizeDiscordDisplaySlug("baseline-\uAC80\uC99D")).toBe("baseline-\uAC80\uC99D");
  });
});

function createMentionContext(autoThread = true) {
  const guildInfo: DiscordGuildEntryResolved = {
    requireMention: true,
    channels: { general: { enabled: true, autoThread } },
  };
  const channelConfig = resolveDiscordChannelConfig({
    guildInfo,
    channelId: "1",
    channelName: "General",
    channelSlug: "general",
  });
  return { guildInfo, channelConfig };
}

it("matches an ID entry by channel ID only", () => {
  const resolveConfig = (channelId: string, parentId?: string) =>
    resolveDiscordChannelConfigWithFallback({
      guildInfo: { channels: { "*": {}, "222222222222222222": {} } },
      channelId,
      channelName: "222222222222222222",
      channelSlug: "222222222222222222",
      ...(parentId ? { parentId, parentName: "222222222222222222", scope: "thread" } : {}),
    })?.matchSource;

  expect(resolveConfig("246")).toBe("wildcard");
  expect(resolveConfig("357", "246")).toBe("wildcard");
  expect(resolveConfig("222222222222222222")).toBe("direct");
  expect(resolveConfig("357", "222222222222222222")).toBe("parent");
});

it("matches a numeric name that is too long for an ID", () => {
  const name = "222222222222222222222";
  const config = resolveDiscordChannelConfigWithFallback({
    guildInfo: { channels: { "*": {}, [name]: { enabled: false } } },
    channelId: "246",
    channelName: name,
    channelSlug: name,
  });
  expect(config).toMatchObject({ enabled: false, matchSource: "direct" });
});

it.each<{
  name: string;
  channels: DiscordGuildEntryResolved["channels"];
  allowed?: string[];
  listsSenders?: boolean;
}>([
  {
    name: "lobby",
    channels: { "*": {}, "#lobby": { users: ["111"] } },
    allowed: ["111"],
    listsSenders: false,
  },
  {
    name: "lobby",
    channels: { "*": {}, "#lobby": { roles: ["555"] } },
    allowed: ["333"],
    listsSenders: false,
  },
  { name: "lobby", channels: { "*": { users: ["111"] }, "#lobby": {} }, allowed: ["111"] },
  { name: "General", channels: { "*": {}, General: { users: ["111"] } }, allowed: ["111"] },
  { name: "café", channels: { caf: { users: ["111"] }, café: {} }, allowed: ["111"] },
  { name: "café", channels: { "*": {}, caf: { users: ["111"] } }, allowed: ["111"] },
  { name: "lobby", channels: { "246": {}, lobby: { users: ["111"] } } },
])("admits the senders of the entry for $name: $channels", (testCase) => {
  const { name, channels, allowed, listsSenders = allowed !== undefined } = testCase;
  for (const scope of ["channel", "thread"] as const) {
    const guildInfo: DiscordGuildEntryResolved = { channels };
    const channelConfig = resolveDiscordChannelConfigWithFallback({
      guildInfo,
      scope,
      ...(scope === "thread"
        ? { channelId: "357", channelSlug: "", parentId: "246", parentName: name }
        : { channelId: "246", channelName: name, channelSlug: normalizeDiscordSlug(name) }),
    });
    for (const id of ["111", "222", "333"]) {
      const access = resolveDiscordMemberAccessState({
        channelConfig,
        guildInfo,
        memberRoleIds: id === "333" ? ["555"] : [],
        sender: { id },
      });
      const memberAllowed = allowed?.includes(id) ?? true;
      expect(access, `${scope} ${id}`).toMatchObject({
        hasAccessRestrictions: listsSenders || !memberAllowed,
        memberAllowed,
      });
    }
  }
});

it("leaves command rights to the other lists when only the full name lists the sender", () => {
  const guildInfo: DiscordGuildEntryResolved = {
    channels: { caf: {}, café: { users: ["111"] } },
  };
  const channelConfig = resolveDiscordChannelConfigWithFallback({
    guildInfo,
    channelId: "246",
    channelName: "café",
    channelSlug: "caf",
  });
  const access = (id: string) =>
    resolveDiscordMemberAccessState({
      channelConfig,
      guildInfo,
      memberRoleIds: [],
      sender: { id },
    });
  expect(access("111")).toMatchObject({ hasAccessRestrictions: false, memberAllowed: true });
  expect(access("222")).toMatchObject({ hasAccessRestrictions: true, memberAllowed: false });
});

it("blocks a channel whose # entry is disabled", () => {
  const channelConfig = resolveDiscordChannelConfigWithFallback({
    guildInfo: { channels: { "*": {}, "#lobby": { enabled: false } } },
    channelId: "246",
    channelName: "lobby",
    channelSlug: "lobby",
  });
  expect(channelConfig).toMatchObject({ allowed: false, enabled: false });
});

describe("discord mention gating", () => {
  it("requires mention by default", () => {
    const { guildInfo, channelConfig } = createMentionContext(false);
    expect(
      resolveDiscordShouldRequireMention({
        isGuildMessage: true,
        isThread: false,
        channelConfig,
        guildInfo,
      }),
    ).toBe(true);
  });

  it("applies autoThread mention rules based on thread ownership", () => {
    const cases = typedCases<
      [
        name: string,
        owner: string | undefined,
        autoOwned: boolean | undefined,
        requireMention: boolean | undefined,
        expected: boolean,
      ]
    >([
      ["bot-owned thread", "bot123", undefined, undefined, false],
      ["user-owned thread", "user456", undefined, undefined, true],
      ["unknown thread owner", undefined, undefined, undefined, true],
      ["precomputed ownership without metadata", undefined, true, undefined, false],
      ["precomputed exclusion overrides inferred ownership", "bot123", false, undefined, true],
      ["explicit mention requirement in bot threads", undefined, true, true, true],
      ["explicit bypass outside auto-threads", "bot123", false, false, false],
    ]);

    for (const [name, owner, autoOwned, requireMention, expected] of cases) {
      const { guildInfo, channelConfig } = createMentionContext();
      expect(
        resolveDiscordShouldRequireMention({
          isGuildMessage: true,
          isThread: true,
          botId: "bot123",
          threadOwnerId: owner,
          isAutoThreadOwnedByBot: autoOwned,
          channelConfig,
          guildInfo: { ...guildInfo, requireMentionInBotThreads: requireMention },
        }),
        name,
      ).toBe(expected);
    }
  });

  it("inherits parent channel mention rules for threads", () => {
    const guildInfo: DiscordGuildEntryResolved = {
      requireMention: true,
      channels: { "parent-1": { enabled: true, requireMention: false } },
    };
    const channelConfig = resolveDiscordChannelConfigWithFallback({
      guildInfo,
      channelId: "thread-1",
      channelName: "topic",
      channelSlug: "topic",
      parentId: "parent-1",
      parentName: "Parent",
      parentSlug: "parent",
      scope: "thread",
    });
    expect(channelConfig).toMatchObject({ matchSource: "parent", matchKey: "parent-1" });
    expect(
      resolveDiscordShouldRequireMention({
        isGuildMessage: true,
        isThread: true,
        channelConfig,
        guildInfo,
      }),
    ).toBe(false);
  });
});
