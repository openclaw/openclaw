import { toolPolicy as coreToolPolicy } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { ChannelGroupContext } from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/core";
import { afterEach, describe, expect, it } from "vitest";
import { setDiscordPolicyBindings } from "./channel-policy-state.js";
import {
  resolveDiscordGroupRequireMention as requiresMention,
  resolveDiscordGroupToolPolicy as toolPolicy,
} from "./group-policy.js";
import {
  normalizeDiscordSlug,
  resolveDiscordChannelConfigWithFallback,
} from "./monitor/allow-list.js";

function createCfg(discord: Record<string, unknown>): OpenClawConfig {
  return { channels: { discord } } as OpenClawConfig;
}

function guildConfig(guild: Record<string, unknown>) {
  return createCfg({ guilds: { guild } });
}

const denied = { requireMention: true, tools: { deny: ["exec"] } };
const allowed = { requireMention: false, tools: { allow: ["exec"] } };
const allow = (name: string) => ({ allow: [name] });

function group(cfg: OpenClawConfig, groupId: string, senderId?: string, accountId?: string) {
  return { cfg, groupSpace: "guild", groupId, senderId, accountId };
}

function expectPolicy(context: ChannelGroupContext, tools: unknown, mention?: boolean) {
  expect(toolPolicy(context)).toEqual(tools);
  if (mention !== undefined) {
    expect(requiresMention(context)).toBe(mention);
  }
}

function permitted(context: ChannelGroupContext) {
  return ["read", "write", "exec"].filter(
    coreToolPolicy.createToolPolicyMatcher(toolPolicy(context)),
  );
}

function boundContext(channelKey = "ops", groupId = "246") {
  setDiscordPolicyBindings("default", [{ guildKey: "guild", channelKey, channelId: "246" }]);
  return {
    groupSpace: "guild",
    groupId,
    groupChannel: `#${channelKey.replace(/^#/, "")}`,
  };
}

describe("discord group policy", () => {
  afterEach(() => {
    setDiscordPolicyBindings("default", []);
    setDiscordPolicyBindings("work", []);
  });

  it("prefers channel policy, then guild policy, with sender-specific overrides", () => {
    const channel = {
      requireMention: true,
      tools: allow("message.channel"),
      toolsBySender: { "id:user:channel-admin": { deny: ["exec"] } },
    };
    const cfg = guildConfig({
      requireMention: false,
      tools: allow("message.guild"),
      toolsBySender: { "id:user:guild-admin": allow("sessions.list") },
      channels: { "123": channel },
    });
    expectPolicy(group(cfg, "123", "user:channel-admin"), { deny: ["exec"] }, true);
    expectPolicy(group(cfg, "123", "user:someone"), allow("message.channel"));
    expect(toolPolicy(group(cfg, "missing", "user:guild-admin"))).toEqual(allow("sessions.list"));
    expectPolicy(group(cfg, "missing", "user:someone"), allow("message.guild"), false);
  });

  it.each(["work", "Work"])("honors account %s guild and channel overrides", (accountKey) => {
    const accountGuild = {
      requireMention: false,
      tools: allow("message.account"),
      channels: { "123": { requireMention: true, tools: allow("message.account-channel") } },
    };
    const cfg = createCfg({
      guilds: { guild: { requireMention: true, tools: allow("message.root") } },
      accounts: { [accountKey]: { guilds: { guild: accountGuild } } },
    });
    expectPolicy(group(cfg, "missing", undefined, "work"), allow("message.account"), false);
    expectPolicy(group(cfg, "123", undefined, "work"), allow("message.account-channel"), true);
  });

  it("keeps mixed-case account guild policies isolated per account", () => {
    const cfg = createCfg({
      guilds: { guild: { requireMention: true, tools: allow("message.root") } },
      accounts: {
        Work: { guilds: { guild: { requireMention: false, tools: { deny: ["exec"] } } } },
        Ops: { guilds: { guild: { requireMention: true, tools: allow("exec") } } },
        Bare: {},
      },
    });
    expectPolicy(group(cfg, "missing", undefined, "work"), { deny: ["exec"] }, false);
    expectPolicy(group(cfg, "missing", undefined, "ops"), allow("exec"), true);
    expectPolicy(group(cfg, "missing", undefined, "bare"), allow("message.root"), true);
  });

  it.each(["ops", "#ops", "2026"])("binds resolved name key %s to its channel id", (channelKey) => {
    const channel = { ...allowed, toolsBySender: { "id:alice": allow("privileged") } };
    const cfg = guildConfig({ ...denied, channels: { [channelKey]: channel } });
    const context = { cfg, ...boundContext(channelKey) };
    expectPolicy({ ...context, groupId: "999" }, { allow: ["exec"], deny: ["exec"] }, true);
    expectPolicy(
      { ...context, groupId: "999", senderId: "alice" },
      { allow: ["privileged"], deny: ["exec"] },
    );
    expectPolicy(context, allowed.tools, false);
    expectPolicy({ ...context, senderId: "alice" }, allow("privileged"));
    expectPolicy({ ...context, groupChannel: "#general" }, allowed.tools);
  });

  it("keeps unresolved name keys matching by name within their own account", () => {
    const guilds = { guild: { ...denied, channels: { ops: allowed } } };
    setDiscordPolicyBindings("work", [{ guildKey: "guild", channelKey: "ops", channelId: "246" }]);
    const context = {
      cfg: createCfg({ guilds, accounts: { work: { guilds } } }),
      groupSpace: "guild",
      groupId: "999",
      groupChannel: "#ops",
    };

    expectPolicy(context, allowed.tools, false);
    expectPolicy({ ...context, accountId: "work" }, { allow: ["exec"], deny: ["exec"] });
  });

  it.each([
    { server: { allow: ["*"] }, entry: { deny: ["exec"] }, tools: ["read", "write"] },
    { server: { deny: ["exec"] }, entry: { deny: ["write"] }, tools: ["read"] },
    { server: { deny: ["exec"] }, entry: allow("exec"), tools: [] },
    { server: allow("group:fs"), entry: allow("read"), tools: ["read"] },
    { server: { allow: ["r*", "w*"] }, entry: allow("*d"), tools: ["read"] },
    { server: allow("read"), entry: allow("write"), tools: [] },
    { server: undefined, entry: { deny: ["exec"] }, tools: ["read", "write"] },
    {
      server: { alsoAllow: ["extra"] },
      entry: allow("group:fs"),
      tools: ["read", "write"],
    },
    { server: { alsoAllow: ["extra"] }, entry: allow("read"), tools: ["read"] },
    { server: allow("read"), entry: { alsoAllow: ["exec"] }, tools: ["read"] },
  ])(
    "allows only what the server $server and a shared name $entry both allow",
    ({ server, entry, tools }) => {
      const cfg = guildConfig({ tools: server, channels: { ops: { tools: entry } } });
      expect(permitted({ cfg, ...boundContext("ops", "999") })).toEqual(tools);
    },
  );

  it("keeps the server's additional tools beside a shared name", () => {
    const channels = { ops: { tools: { deny: ["exec"] } } };
    const cfg = guildConfig({ tools: { alsoAllow: ["lobster"] }, channels });
    expect(toolPolicy({ cfg, ...boundContext("ops", "999") })).toEqual({
      allow: ["*", "lobster"],
      deny: ["exec"],
    });
  });

  it.each(["channel", "thread"])("lets a short name only tighten tools in a %s", (kind) => {
    const context = {
      groupSpace: "guild",
      groupId: "357",
      groupChannel: "café",
      ...(kind === "thread" ? { groupParentId: "246" } : {}),
    };
    const tools = (server: unknown, channels: Record<string, unknown>) =>
      permitted({ ...context, cfg: guildConfig({ tools: server, channels }) });
    const [open, closed] = [{ tools: { allow: ["*"] } }, { tools: { deny: ["exec"] } }];
    expect(tools(closed.tools, { caf: open })).toEqual(["read", "write"]);
    expect(tools(open.tools, { caf: closed })).toEqual(["read", "write"]);
    expect(tools(closed.tools, { caf: closed, café: open })).toEqual(["read", "write"]);
    expect(tools(closed.tools, { caf: {}, café: open })).toEqual(["read", "write", "exec"]);
  });

  it.each(["channel", "thread"] as const)(
    "sets tools by the full name and narrows them by every other matching rule in a %s",
    (scope) => {
      type Entry = { tools?: Tools; toolsBySender?: Record<string, Tools> };
      type Tools = { allow?: string[]; deny?: string[] };
      const closed: Tools = { deny: ["exec"] };
      const choices: Array<Entry | undefined> = [
        undefined,
        {},
        { tools: allow("exec") },
        { tools: closed },
        { toolsBySender: { "id:222": allow("exec") } },
        { toolsBySender: { "id:222": closed } },
      ];
      const toolsFor = (entry: Entry | undefined, senderId: string) =>
        entry?.toolsBySender?.[`id:${senderId}`] ?? entry?.tools;
      const allows = (tools: Tools | undefined, tool: string) =>
        !tools?.deny?.includes(tool) &&
        (!tools?.allow || tools.allow.includes("*") || tools.allow.includes(tool));
      const keys = ["café", "#café", "caf", "*"];
      const combinations = keys.reduce<Array<Record<string, Entry>>>(
        (previous, key) =>
          previous.flatMap((entries) =>
            choices.map((entry) =>
              entry ? Object.assign({}, entries, { [key]: entry }) : entries,
            ),
          ),
        [{}],
      );
      const wrong: string[] = [];
      const added = new Set<string>();
      for (const channels of combinations) {
        const names = keys.filter((key) => key !== "*" && channels[key]);
        for (const link of ["none", "this channel", "another channel"]) {
          const channelId = link === "this channel" ? "246" : "468";
          setDiscordPolicyBindings(
            "default",
            link === "none"
              ? []
              : names.map((channelKey) => ({ guildKey: "guild", channelKey, channelId })),
          );
          const setter =
            link === "this channel" || (link === "none" && names[0] !== "caf")
              ? names[0]
              : undefined;
          const limits = link === "this channel" ? [] : names.filter((key) => key !== setter);
          const earlier =
            link === "this channel"
              ? names[0]
              : link === "another channel"
                ? undefined
                : scope === "thread"
                  ? ["caf", "café"].find((key) => channels[key])
                  : ["café", "#café"].find((key) => channels[key]);
          for (const server of [{ allow: ["*"] }, closed]) {
            for (const senderId of ["111", "222"]) {
              const pick = (key?: string) =>
                (key ? toolsFor(channels[key], senderId) : undefined) ?? server;
              const actual = permitted({
                cfg: guildConfig({ tools: server, channels }),
                groupSpace: "guild",
                groupChannel: "café",
                senderId,
                ...(scope === "thread"
                  ? { groupId: "357", groupParentId: "246" }
                  : { groupId: "246" }),
              });
              const expected = ["read", "write", "exec"].filter((tool) =>
                [pick(setter), ...limits.map((key) => toolsFor(channels[key], senderId))].every(
                  (tools) => allows(tools, tool),
                ),
              );
              if (actual.join(", ") !== expected.join(", ")) {
                wrong.push(
                  `${link}, ${senderId}, ${JSON.stringify({ server, channels })}: ${actual.join(", ")}`,
                );
              }
              if (actual.some((tool) => !allows(pick(earlier), tool))) {
                added.add(`${setter} beside ${earlier ?? "no other rule"}, linked: ${link}`);
              }
            }
          }
        }
      }
      expect(wrong.slice(0, 5)).toEqual([]);
      expect([...added].toSorted()).toEqual(
        scope === "channel"
          ? []
          : [
              "#café beside caf, linked: none",
              "#café beside no other rule, linked: none",
              "café beside caf, linked: none",
            ],
      );
    },
  );

  it.each([
    { name: "⚠️-通知", full: ["⚠️-通知", "通知"], short: [] },
    { name: "1️⃣-start", full: ["1️⃣-start", "1-start"], short: [] },
    { name: "🔥", full: ["🔥"], short: [] },
    { name: "🔥-café", full: ["🔥-café", "café"], short: ["caf"] },
    { name: "caf\u00e9", full: ["caf\u00e9"], short: ["caf"] },
    { name: "cafe\u0301", full: ["cafe\u0301", "caf\u00e9"], short: ["cafe"] },
    { name: "ops_room", full: ["ops_room", "ops-room"], short: [] },
    { name: "общий", full: ["общий"], short: [] },
    { name: "a--b", full: ["a--b", "a-b"], short: [] },
    { name: "#lobby", full: ["#lobby", "lobby"], short: [] },
  ])("finds the rules for $name by its full and short names", ({ name, full, short }) => {
    const channel = { tools: allow("channel") };
    const server = allow("server");
    for (const key of [...full, ...short]) {
      for (const rule of key.startsWith("#") ? [key] : [key, `#${key}`]) {
        const channels = { [rule]: channel, "*": {} };
        const access = (enabled: boolean) =>
          resolveDiscordChannelConfigWithFallback({
            guildInfo: { channels: { [rule]: { enabled }, "*": {} } },
            channelId: "357",
            channelName: name,
            channelSlug: normalizeDiscordSlug(name),
          })?.allowed;
        expect([access(true), access(false)], rule).toEqual([true, false]);
        const cfg = guildConfig({ tools: server, channels });
        const context = { cfg, groupSpace: "guild", groupId: "357", groupChannel: name };
        if (full.includes(key)) {
          expectPolicy(context, allow("channel"));
        } else {
          expect(permitted(context)).toEqual([]);
        }
      }
    }
  });

  it("uses a full name before a short name", () => {
    const channels = { caf: {}, "#café": { tools: allow("full") } };
    const context = { groupSpace: "guild", groupId: "357", groupParentId: "246" };
    const cfg = guildConfig({ tools: allow("server"), channels });
    expectPolicy({ ...context, cfg, groupChannel: "café" }, allow("full"));
    const shortOnly = guildConfig({
      tools: allow("server"),
      channels: { caf: { tools: allow("short") } },
    });
    expect(permitted({ ...context, cfg: shortOnly, groupChannel: "café" })).toEqual([]);
    expectPolicy({ ...context, cfg: shortOnly, groupChannel: "caf" }, allow("short"));
  });

  it("prefers an id entry over a matching name entry", () => {
    const context = {
      cfg: guildConfig({ channels: { "246": denied, ops: allowed } }),
      ...boundContext(),
    };
    expectPolicy(context, denied.tools, true);
  });

  it("prefers a channel sender policy over the guild plain policy", () => {
    const cfg = guildConfig({
      tools: { deny: ["guild"] },
      channels: { channel: { toolsBySender: { "id:alice": { allow: ["channel-sender"] } } } },
    });

    const context = { cfg, groupSpace: "guild", groupId: "channel" };
    expect(toolPolicy({ ...context, senderId: "alice" })).toEqual({ allow: ["channel-sender"] });
    expect(toolPolicy({ ...context, senderId: "bob" })).toEqual({ deny: ["guild"] });
  });

  it("does not use a channel wildcard as fallback", () => {
    const cfg = guildConfig({
      tools: allow("guild"),
      channels: { "*": { tools: { deny: ["channel-wildcard"] } } },
    });
    expectPolicy(group(cfg, "missing"), allow("guild"));
  });

  it("uses the wildcard guild only when no guild matches", () => {
    const cfg = createCfg({
      guilds: {
        "*": { requireMention: false, tools: { allow: ["wildcard"] } },
        exact: {},
      },
    });

    expectPolicy({ cfg, groupSpace: "exact" }, undefined, true);
    expectPolicy({ cfg, groupSpace: "missing" }, allow("wildcard"), false);
  });

  it("matches normalized and hash-prefixed channel slugs", () => {
    const cfg = guildConfig({
      channels: {
        general: { tools: { allow: ["normalized"] } },
        "#ops-room": { tools: { allow: ["hash"] } },
      },
    });

    expectPolicy({ cfg, groupSpace: "guild", groupChannel: "#General" }, allow("normalized"));
    expectPolicy({ cfg, groupSpace: "guild", groupChannel: "Ops Room" }, allow("hash"));
  });

  it("keeps an account empty guild map from inheriting root guilds", () => {
    const cfg = createCfg({
      guilds: { guild: { requireMention: false } },
      accounts: { work: { guilds: {} } },
    });
    expect(requiresMention({ cfg, accountId: "work", groupSpace: "guild" })).toBe(true);
  });

  it("keeps slash-bearing flat scope keys collision-free", () => {
    const cfg = createCfg({
      guilds: {
        "a/channel:b": { tools: { allow: ["slash-guild"] } },
        a: { channels: { b: { tools: { allow: ["nested-channel"] } } } },
      },
    });

    expectPolicy({ cfg, groupSpace: "a/channel:b" }, allow("slash-guild"));
    expectPolicy({ cfg, groupSpace: "a", groupId: "b" }, allow("nested-channel"));
  });
});
