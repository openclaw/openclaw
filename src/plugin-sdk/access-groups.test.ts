/**
 * Tests access group helper behavior exposed through the SDK.
 */
import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  expandAllowFromWithAccessGroups,
  isAccessGroupAllowFromPrefix,
  isDynamicAccessGroupSupportedForChannel,
  isStaticAccessGroupMemberEligibleForChannel,
  isTelegramStaticAccessGroupMemberValid,
  projectStaticAccessGroupAllowFrom,
  readRawStaticAccessGroupMembers,
  resolveAccessGroupAllowFromState,
} from "./access-groups.js";

describe("access group allowlists", () => {
  it("reports static, missing, unsupported, failed, and compatibility expansion states", async () => {
    const cfg = {
      accessGroups: {
        admins: { type: "message.senders", members: { "*": ["global"], test: ["local"] } },
        audience: { type: "discord.channelAudience", guildId: "guild-1", channelId: "channel-1" },
      },
    } as OpenClawConfig;

    const staticState = await resolveAccessGroupAllowFromState({
      accessGroups: cfg.accessGroups,
      allowFrom: ["accessGroup:admins", "accessGroup:missing", "accessGroup:audience"],
      channel: "test",
      accountId: "default",
      senderId: "local",
      isSenderAllowed: (senderId, allowFrom) => allowFrom.includes(senderId),
    });
    expect(staticState.referenced).toEqual(["admins", "missing", "audience"]);
    expect(staticState.matched).toEqual(["admins"]);
    expect(staticState.missing).toEqual(["missing"]);
    expect(staticState.unsupported).toEqual(["audience"]);
    expect(staticState.failed).toEqual([]);
    expect(staticState.matchedAllowFromEntries).toEqual(["accessGroup:admins"]);
    expect(staticState.hasReferences).toBe(true);
    expect(staticState.hasMatch).toBe(true);

    const failedState = await resolveAccessGroupAllowFromState({
      accessGroups: cfg.accessGroups,
      allowFrom: ["accessGroup:audience"],
      channel: "discord",
      accountId: "default",
      senderId: "discord:123",
      resolveMembership: async () => {
        throw new Error("discord lookup failed");
      },
    });
    expect(failedState.referenced).toEqual(["audience"]);
    expect(failedState.failed).toEqual(["audience"]);
    expect(failedState.hasMatch).toBe(false);

    await expect(
      expandAllowFromWithAccessGroups({
        cfg,
        allowFrom: ["accessGroup:admins"],
        channel: "test",
        accountId: "default",
        senderId: "local",
        isSenderAllowed: (senderId, allowFrom) => allowFrom.includes(senderId),
      }),
    ).resolves.toEqual(["accessGroup:admins", "local"]);
  });

  it("passes raw static member strings to the SDK matcher in bucket order", async () => {
    const accessGroups: NonNullable<OpenClawConfig["accessGroups"]> = {
      owners: {
        type: "message.senders",
        members: { "*": [" shared ", "shared", " shared "], telegram: [" 111 ", "tg: 222", ""] },
      },
    };
    const seen: string[][] = [];
    const state = await resolveAccessGroupAllowFromState({
      accessGroups,
      allowFrom: ["accessGroup:owners"],
      channel: "telegram",
      accountId: "default",
      senderId: " 111 ",
      isSenderAllowed: (senderId, entries) => {
        seen.push(entries);
        return entries.includes(senderId);
      },
    });
    expect(state.matched).toStrictEqual(["owners"]);
    expect(seen).toStrictEqual([[" shared ", "shared", " shared ", " 111 ", "tg: 222", ""]]);
  });

  it("reports inherited and malformed group definitions as missing at runtime", async () => {
    const malformed = { type: "message.senders" as const, members: {} };
    const accessGroups = { malformed };
    Object.defineProperties(accessGroups, {
      array: { value: [] },
      scalar: { value: "group" },
    });
    Object.defineProperty(malformed, "members", { value: null });
    const state = await resolveAccessGroupAllowFromState({
      accessGroups,
      allowFrom: ["toString", "constructor", "__proto__", "array", "scalar", "malformed"].map(
        (name) => `accessGroup:${name}`,
      ),
      channel: "telegram",
      accountId: "default",
      senderId: "111",
    });
    expect(state.missing).toStrictEqual([
      "toString",
      "constructor",
      "__proto__",
      "array",
      "scalar",
    ]);
    expect(state.unsupported).toStrictEqual([]);
    expect(state.matched).toStrictEqual([]);
  });
});

describe("static access group projection", () => {
  it("reads only own array buckets and preserves every string in order", () => {
    const members = { "*": [" shared ", 123, " shared ", null, ""] };
    Object.setPrototypeOf(members, { telegram: ["inherited"] });
    expect(
      readRawStaticAccessGroupMembers({ type: "message.senders", members }, "telegram"),
    ).toStrictEqual({ sharedMembers: [" shared ", " shared ", ""], channelMembers: [] });
    expect(
      readRawStaticAccessGroupMembers(
        { type: "message.senders", members: { "*": "not an array", telegram: [123, " 111 ", {}] } },
        "telegram",
      ),
    ).toStrictEqual({ sharedMembers: [], channelMembers: [" 111 "] });
  });

  it.each([[null], [[]], ["invalid"], [123]])(
    "rejects a malformed members record %j",
    (members) => {
      expect(
        readRawStaticAccessGroupMembers({ type: "message.senders", members }, "telegram"),
      ).toBeNull();
    },
  );

  it("normalizes selected buckets in order and expands only one level", () => {
    expect(
      projectStaticAccessGroupAllowFrom({
        allowFrom: [
          " tg:accessGroup:owners ",
          333,
          " ",
          "accessGroup:",
          " accessGroup: owners ",
          "accessGroup:owners",
          "accessGroup:second",
          "accessGroup:Owners",
          "accessGroup:audience",
        ],
        channel: "telegram",
        accessGroups: {
          owners: {
            type: "message.senders",
            members: {
              "*": [" 111 ", "111", " "],
              telegram: ["111", " accessGroup:nested "],
              discord: ["ignored"],
            },
          },
          second: { type: "message.senders", members: { telegram: ["111", "222"] } },
          nested: { type: "message.senders", members: { telegram: ["444"] } },
          audience: {
            type: "discord.channelAudience",
            guildId: "guild",
            channelId: "channel",
          },
        },
      }),
    ).toStrictEqual({
      directEntries: ["tg:accessGroup:owners", "333", "accessGroup:"],
      staticGroups: [
        {
          name: "owners",
          sharedMembers: ["111"],
          channelMembers: ["111", "accessGroup:nested"],
          members: ["111", "accessGroup:nested"],
        },
        {
          name: "second",
          sharedMembers: [],
          channelMembers: ["111", "222"],
          members: ["111", "222"],
        },
      ],
      missingGroups: ["Owners"],
      dynamicGroups: [{ name: "audience", type: "discord.channelAudience" }],
      expandedMembers: ["111", "accessGroup:nested", "222"],
    });
  });

  it("ignores malformed direct values, group definitions and member buckets", () => {
    const allowFrom = [
      "tg:",
      "accessGroup:toString",
      "accessGroup:constructor",
      "accessGroup:__proto__",
      "accessGroup:array",
      "accessGroup:untyped",
      "accessGroup:owners",
    ];
    Object.assign(allowFrom, { 7: null, 8: {}, 9: true, 10: ["111"], 11: undefined });
    const owners = { type: "message.senders" as const, members: { telegram: [" 111 "] } };
    Object.assign(owners.members.telegram, { 1: 123 });
    const accessGroups = { owners };
    Object.defineProperties(accessGroups, { array: { value: [] }, untyped: { value: {} } });
    const params = { allowFrom, channel: "telegram", accessGroups };
    const projection = projectStaticAccessGroupAllowFrom(params);
    expect(projection.directEntries).toStrictEqual(["tg:"]);
    expect(projection.missingGroups).toStrictEqual([
      "toString",
      "constructor",
      "__proto__",
      "array",
    ]);
    expect(projection.dynamicGroups).toStrictEqual([{ name: "untyped", type: "unknown" }]);
    expect(projection.expandedMembers).toStrictEqual(["111"]);

    Object.defineProperty(owners, "members", { value: null });
    expect(projectStaticAccessGroupAllowFrom(params).staticGroups).toStrictEqual([
      { name: "owners", sharedMembers: [], channelMembers: [], members: [] },
    ]);
    Object.defineProperty(params, "accessGroups", {
      value: Object.assign([], { owners }),
    });
    expect(projectStaticAccessGroupAllowFrom(params).missingGroups).toContain("owners");
    Object.defineProperty(params, "allowFrom", { value: "accessGroup:owners" });
    expect(projectStaticAccessGroupAllowFrom(params)).toStrictEqual({
      directEntries: [],
      staticGroups: [],
      missingGroups: [],
      dynamicGroups: [],
      expandedMembers: [],
    });
  });

  it.each([
    [" accessGroup:  ", true],
    ["tg:accessGroup:owners", false],
    ["accessgroup:owners", false],
  ])("classifies exact group prefix syntax in %j", (entry, expected) => {
    expect(isAccessGroupAllowFromPrefix(entry)).toBe(expected);
  });

  it.each([
    ["discord.channelAudience", "discord", true],
    ["discord.channelAudience", "telegram", false],
    ["unknown", "discord", false],
  ])("checks dynamic group type %j on %s", (type, channel, supported) => {
    expect(isDynamicAccessGroupSupportedForChannel(type, channel)).toBe(supported);
  });

  it.each([
    ["*", true],
    ["111", true],
    ["TG:111", true],
    ["telegram:111", true],
    ["tg:*", false],
    ["tg: 111", false],
    ["@alice", false],
    ["-100123", false],
    ["discord:123", false],
    ["accessGroup:owners", false],
  ])("validates the Telegram static member %j", (entry, valid) => {
    expect(isTelegramStaticAccessGroupMemberValid(entry)).toBe(valid);
  });

  it.each([
    ["111", " Telegram ", true],
    [" 111", "telegram", false],
    ["*", "telegram", false],
    ["discord:123", "discord", true],
    [" ", "discord", false],
  ])("checks stripped static member %j on %s", (entry, channel, eligible) => {
    expect(isStaticAccessGroupMemberEligibleForChannel(entry, channel)).toBe(eligible);
  });
});
