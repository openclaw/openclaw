import type { DiscordGuildEntry } from "openclaw/plugin-sdk/config-contracts";
import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getDiscordChannelPolicyBinding,
  findDiscordGuildPolicyKey,
  setDiscordPolicyBindings,
} from "../channel-policy-state.js";
import { resolveDiscordGroupSystemPrompt, resolveDiscordGroupToolPolicy } from "../group-policy.js";
import * as channels from "../resolve-channels.js";
import * as users from "../resolve-users.js";
import {
  normalizeDiscordSlug,
  resolveDiscordChannelConfigWithFallback,
  resolveDiscordGuildEntry,
  resolveDiscordMemberAccessState,
} from "./allow-list.js";
import { resolveDiscordAllowlistConfig } from "./provider.allowlist.js";

const denyExec = { deny: ["exec"] };
const allowExec = { allow: ["exec"] };
const allowRead = { allow: ["read"] };
function resolvedChannel(input: string, channelName = "general", channelId = "246") {
  return { input, resolved: true, guildId: "145", guildName: "Ops", channelId, channelName };
}

afterEach(() => {
  setDiscordPolicyBindings("default", []);
  setDiscordPolicyBindings("work", []);
});
beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(channels, "resolveDiscordChannelAllowlist").mockResolvedValue([]);
  const identities: Record<string, { resolved: boolean; id?: string; name?: string }> = {
    Alice: { resolved: true, id: "111" },
    Bob: { resolved: true, id: "222" },
    Carol: { resolved: false },
    "387": { resolved: true, id: "387", name: "Peter" },
  };
  vi.spyOn(users, "resolveDiscordUserAllowlist").mockImplementation(async ({ entries }) =>
    entries.map((input) => ({ input, ...(identities[input] ?? { resolved: true, id: input }) })),
  );
});

function resolve(overrides: Partial<Parameters<typeof resolveDiscordAllowlistConfig>[0]>) {
  return resolveDiscordAllowlistConfig({
    accountId: "default",
    token: "synthetic-token",
    allowFrom: [],
    guildEntries: {},
    discordConfig: {},
    fetcher: vi.fn(),
    runtime: createNonExitingRuntimeEnv(),
    ...overrides,
  });
}

it("uses numeric policies without resolving user names unless explicitly enabled", async () => {
  const guildEntries = {
    "111": {
      users: ["Bob", "333"],
      channels: { "222": { users: ["Carol", "888"], allow: true } },
    },
    "444": { users: ["555"] },
  };
  const result = await resolve({ guildEntries, allowFrom: ["Alice", "111", "*"] });
  expect(result).toEqual({ guildEntries, allowFrom: ["Alice", "111", "*"] });
  expect(channels.resolveDiscordChannelAllowlist).not.toHaveBeenCalled();
  expect(users.resolveDiscordUserAllowlist).not.toHaveBeenCalled();
});

it("canonicalizes permitted names while preserving unresolved entries and numeric channel policy", async () => {
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockResolvedValueOnce([
    resolvedChannel("ops/246", "dev"),
    {
      input: "145/missing",
      resolved: false,
      guildId: "145",
      guildName: "Ops",
      channelName: "missing-room",
    },
  ]);
  const runtime = createNonExitingRuntimeEnv();
  const result = await resolve({
    runtime,
    discordConfig: { dangerouslyAllowNameMatching: true },
    allowFrom: ["Alice", "111", "*", "387"],
    guildEntries: {
      "*": { users: ["Bob", "999"], channels: { "*": { users: ["Carol", "888"] } } },
      "145": { channels: { "246": {}, "999": {}, missing: {} } },
      ops: { channels: { "246": {} } },
    },
  });
  expect(result).toMatchObject({
    allowFrom: ["111", "*", "387"],
    guildEntries: {
      "*": { users: ["222", "999"], channels: { "*": { users: ["Carol", "888"] } } },
    },
  });
  expect(result.guildEntries?.["145"]?.channels).toEqual({ "246": {}, "999": {}, missing: {} });
  const logs = vi.mocked(runtime.log).mock.calls.flat().join("\n");
  expect(logs).toContain("discord channels unresolved: 145/missing");
});

it.each(["unresolved", "failed", "removed"])(
  "replaces previous channel bindings when a policy resolution is %s",
  async (outcome) => {
    setDiscordPolicyBindings(
      "work",
      [{ guildKey: "145", channelKey: "ops", channelId: "246" }],
      new Map([["145", "ops"]]),
    );
    if (outcome === "failed") {
      vi.mocked(channels.resolveDiscordChannelAllowlist).mockRejectedValueOnce(
        new Error("synthetic lookup failure"),
      );
    } else {
      vi.mocked(channels.resolveDiscordChannelAllowlist).mockResolvedValueOnce([
        { input: "145/ops", resolved: false, guildId: "145" },
      ]);
    }

    await resolve({
      accountId: "work",
      guildEntries: outcome === "removed" ? {} : { "145": { channels: { ops: {} } } },
    });

    expect(getDiscordChannelPolicyBinding("work", "145", "ops")).toBeUndefined();
    expect(findDiscordGuildPolicyKey("work", "145")).toBeUndefined();
  },
);

it.each(["general", "246", undefined])(
  "resolves channel %s and tool policy without enabling user name matching",
  async (channelKey) => {
    const guilds = {
      ops: {
        users: ["Bob"],
        tools: channelKey ? allowExec : denyExec,
        channels: channelKey ? { [channelKey]: { users: ["Carol"], tools: denyExec } } : undefined,
      },
    };
    vi.mocked(channels.resolveDiscordChannelAllowlist).mockResolvedValueOnce([
      {
        ...resolvedChannel(channelKey ? `ops/${channelKey}` : "ops"),
        channelId: channelKey ? "246" : undefined,
        channelName: channelKey ? "general" : undefined,
      },
    ]);
    const resolved = await resolve({ guildEntries: guilds, allowFrom: ["Alice"] });
    expect(resolved).toMatchObject({
      allowFrom: ["Alice"],
      guildEntries: { ops: { users: ["Bob"] } },
    });
    expect(users.resolveDiscordUserAllowlist).not.toHaveBeenCalled();
    if (channelKey) {
      expect(resolved.guildEntries?.["145"]?.channels?.["246"]?.users).toEqual(["Carol"]);
      expect(getDiscordChannelPolicyBinding("default", "ops", channelKey)).toBe(
        channelKey === "246" ? undefined : "246",
      );
      expect(getDiscordChannelPolicyBinding("work", "ops", channelKey)).toBeUndefined();
    }
    const admit = (id: string) =>
      resolveDiscordGuildEntry({ guild: { id, name: "Ops" }, guildEntries: resolved.guildEntries });
    expect(admit("999")).toBeNull();
    expect(admit("145")).toMatchObject({
      id: "145",
      ...(channelKey ? { channels: { "246": { tools: denyExec } } } : { tools: denyExec }),
    });
    expect(findDiscordGuildPolicyKey("work", "145")).toBeUndefined();
    const context = {
      accountId: "default",
      groupSpace: "145",
      groupId: "246",
      groupChannel: "general",
    };
    const toolPolicy = (entries: Record<string, DiscordGuildEntry>) =>
      resolveDiscordGroupToolPolicy({
        ...context,
        cfg: { channels: { discord: { guilds: entries } } },
      });
    expect(toolPolicy({ "*": { tools: allowExec }, ...guilds })).toEqual(denyExec);
    expect(toolPolicy({ ...guilds, "145": { tools: allowRead } })).toEqual(allowRead);
  },
);

it("keeps the resolved guild restrictions over wildcard policy when a channel is missing", async () => {
  const ops = { users: ["222"], tools: denyExec, channels: { missing: { tools: denyExec } } };
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockResolvedValueOnce([
    { input: "ops/missing", resolved: false, guildId: "145", guildName: "Ops" },
  ]);
  const { guildEntries } = await resolve({ guildEntries: { ops, "*": { tools: allowExec } } });
  expect(
    resolveDiscordGuildEntry({ guild: { id: "145", name: "Ops" }, guildEntries }),
  ).toMatchObject({
    ...ops,
    id: "145",
  });
  expect(findDiscordGuildPolicyKey("default", "145")).toBe("ops");
  expect(getDiscordChannelPolicyBinding("default", "ops", "missing")).toBeUndefined();
});

it("blocks ambiguous guilds ahead of wildcard access without changing authored policy", async () => {
  const guilds = { ops: { users: ["222"] }, "145": { users: ["333"] }, "*": {} };
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockResolvedValueOnce([
    { input: "ops", resolved: false, ambiguousGuildIds: ["145", "246", "357"] },
  ]);
  const { guildEntries } = await resolve({ guildEntries: guilds });
  const lookup = (id: string) =>
    resolveDiscordGuildEntry({ guild: { id, name: "Ops" }, guildEntries });
  for (const id of ["246", "357"]) {
    expect(
      resolveDiscordChannelConfigWithFallback({
        guildInfo: lookup(id),
        channelId: "456",
        channelSlug: "general",
      }),
    ).toMatchObject({ enabled: false, allowed: false });
  }
  expect(lookup("145")?.users).toEqual(["333"]);
  expect(lookup("999")?.channels).toBeUndefined();
  expect(lookup("999")?.id).toBe("999");
  expect(Object.keys(guilds).toSorted()).toEqual(["*", "145", "ops"]);
});

const alice = { users: ["111"] };
const bob = { users: ["222"] };
const everyone = ["alice", "bob", "carol"];

function settingsOf(entry?: NonNullable<DiscordGuildEntry["channels"]>[string] | null) {
  return JSON.stringify([
    entry?.requireMention,
    entry?.requireMentionInBotThreads,
    entry?.ignoreOtherMentions,
    entry?.skills,
    entry?.systemPrompt,
    entry?.includeThreadStarter,
    entry?.autoThread,
    entry?.autoThreadName,
    entry?.autoArchiveDuration,
  ]);
}

function admittedPeople(guildInfo: DiscordGuildEntry & { id: string }, name: string) {
  const slug = normalizeDiscordSlug(name);
  const thread = { channelId: "357", channelSlug: "", parentId: "246" };
  return (
    [
      ["channel", { channelId: "246", channelName: name, channelSlug: slug }],
      ["thread", { ...thread, parentName: name, parentSlug: slug, scope: "thread" }],
    ] as const
  ).map(([scope, location]) => {
    const channelConfig = resolveDiscordChannelConfigWithFallback({ guildInfo, ...location });
    const admitted = everyone.filter(
      (person, index) =>
        channelConfig?.allowed !== false &&
        resolveDiscordMemberAccessState({
          channelConfig,
          guildInfo,
          memberRoleIds: person === "carol" ? ["555"] : [],
          sender: { id: ["111", "222", "333"][index]! },
        }).memberAllowed,
    );
    return [scope, admitted, channelConfig] as const;
  });
}

it.each<{
  name: string;
  server?: Pick<DiscordGuildEntry, "users" | "roles">;
  channels: NonNullable<DiscordGuildEntry["channels"]>;
  unlinked: string[];
  linked: string[];
  linkedReversed?: string[];
}>([
  { name: "café", channels: { caf: alice, café: {} }, unlinked: ["alice"], linked: ["alice"] },
  {
    name: "café",
    channels: { caf: alice, café: { users: ["*"] } },
    unlinked: ["alice"],
    linked: ["alice"],
    linkedReversed: everyone,
  },
  {
    name: "café",
    channels: { caf: bob, café: alice },
    unlinked: [],
    linked: ["bob"],
    linkedReversed: ["alice"],
  },
  { name: "café", channels: { caf: {}, café: alice }, unlinked: ["alice"], linked: ["alice"] },
  {
    name: "café",
    channels: { caf: { roles: ["555"] }, café: {} },
    unlinked: ["carol"],
    linked: ["carol"],
  },
  { name: "café", channels: { caf: { enabled: false }, café: {} }, unlinked: [], linked: [] },
  {
    name: "café",
    channels: { caf: { enabled: false }, café: { enabled: true } },
    unlinked: [],
    linked: [],
    linkedReversed: everyone,
  },
  { name: "café", channels: { caf: {}, café: { enabled: false } }, unlinked: [], linked: [] },
  { name: "café", channels: { caf: alice, "*": {} }, unlinked: ["alice"], linked: ["alice"] },
  { name: "café", channels: { "#caf": {}, "*": alice }, unlinked: ["alice"], linked: everyone },
  { name: "café", channels: { caf: {}, "*": alice }, unlinked: everyone, linked: everyone },
  { name: "🔥-café", channels: { café: {}, "*": alice }, unlinked: ["alice"], linked: everyone },
  { name: "🔥-café", channels: { café: alice, "*": {} }, unlinked: ["alice"], linked: ["alice"] },
  { name: "🔥-café", channels: { café: alice, "*": bob }, unlinked: [], linked: ["alice"] },
  { name: "lobby", channels: { "#lobby": alice, "*": {} }, unlinked: ["alice"], linked: ["alice"] },
  { name: "lobby", channels: { "#lobby": {}, "*": alice }, unlinked: ["alice"], linked: everyone },
  { name: "lobby", channels: { "#lobby": alice }, unlinked: [], linked: ["alice"] },
  {
    name: "lobby",
    channels: { lobby: {}, "#lobby": alice },
    unlinked: ["alice"],
    linked: ["alice"],
  },
  {
    name: "lobby",
    server: bob,
    channels: { lobby: { users: ["*"] }, "#lobby": { tools: denyExec } },
    unlinked: everyone,
    linked: everyone,
  },
  {
    name: "lobby",
    server: { roles: ["555"] },
    channels: { lobby: { users: ["*"] }, "#lobby": { users: [] } },
    unlinked: everyone,
    linked: everyone,
    linkedReversed: ["carol"],
  },
])(
  "admits the same people to $name after a restart with $channels",
  async ({ name, server, channels: entries, unlinked, linked, linkedReversed = linked }) => {
    const keys = Object.keys(entries);
    for (const [order, whenLinked] of [
      [keys, linked],
      [keys.toReversed(), linkedReversed],
    ] as const) {
      const ordered = Object.fromEntries(order.map((key) => [key, entries[key]!]));
      for (const [isLinked, expected] of [
        [false, unlinked],
        [true, whenLinked],
      ] as const) {
        vi.mocked(channels.resolveDiscordChannelAllowlist).mockImplementationOnce(async (params) =>
          params.entries.map((input) =>
            isLinked ? resolvedChannel(input, name) : { input, resolved: false },
          ),
        );
        const { guildEntries } = await resolve({
          guildEntries: { "145": { ...server, channels: ordered } },
        });
        const guildInfo = { ...guildEntries?.["145"], id: "145" };
        for (const [scope, admitted] of admittedPeople(guildInfo, name)) {
          expect(admitted, `${scope}, linked: ${isLinked}, ${order.join(" before ")}`).toEqual(
            expected,
          );
        }
      }
    }
  },
);

it.each([
  { name: "café", keys: ["caf", "#caf", "café", "#café", "*"] },
  { name: "lobby", keys: ["lobby", "#lobby", "*"] },
])("keeps access and settings of the first entry for $name", async ({ name, keys }) => {
  const choices = [undefined, { tools: denyExec }, alice, { users: ["*"] }, { enabled: false }];
  const lists = (rule: Pick<DiscordGuildEntry, "users" | "roles">, person: string) =>
    Boolean(
      rule.users?.includes("*") ||
      rule.users?.includes({ alice: "111", bob: "222", carol: "333" }[person] ?? "") ||
      (person === "carol" && rule.roles?.includes("555")),
    );
  let combinations: Array<Array<[string, object]>> = [[]];
  for (const key of keys) {
    combinations = combinations.flatMap((entries) =>
      choices.map((entry) => (entry ? entries.concat([[key, entry]]) : entries)),
    );
  }
  const wrong: string[] = [];
  const otherSettings: string[] = [];
  const unexplained: string[] = [];
  const cases: Array<{
    server: Pick<DiscordGuildEntry, "users" | "roles">;
    configured: NonNullable<DiscordGuildEntry["channels"]>;
    named: NonNullable<DiscordGuildEntry["channels"]>[string][];
    byName?: NonNullable<DiscordGuildEntry["channels"]>[string];
    merged?: NonNullable<DiscordGuildEntry["channels"]>[string];
  }> = [];
  for (const combination of combinations.filter((entries) => entries.length > 0)) {
    for (const reversed of [false, true]) {
      const ordered = combination.map(([key, entry]): [string, object] => {
        const mention = [reversed, undefined, !reversed][keys.toReversed().indexOf(key) % 3];
        const flag = keys.indexOf(key) % 2 === 0;
        return [
          key,
          {
            ...entry,
            ...(mention === undefined ? {} : { requireMention: mention }),
            requireMentionInBotThreads: flag,
            ignoreOtherMentions: !flag,
            skills: [`skill ${key}`],
            systemPrompt: `prompt ${key}`,
            includeThreadStarter: flag,
            autoThread: !flag,
            autoThreadName: flag ? "message" : "generated",
            autoArchiveDuration: flag ? 60 : 1440,
          },
        ];
      });
      const entries = reversed ? ordered.toReversed() : ordered;
      const configured: NonNullable<DiscordGuildEntry["channels"]> = Object.fromEntries(entries);
      const named = Object.entries(configured).flatMap(([key, entry]) =>
        key === "*" ? [] : [entry],
      );
      const byName = configured[normalizeDiscordSlug(name)] ?? configured[name] ?? configured["*"];
      const merged = named.length > 0 ? Object.assign({}, ...named.toReversed()) : byName;
      for (const server of [{}, bob, { roles: ["555"] }]) {
        cases.push({ server, configured, named, byName, merged });
      }
    }
  }
  const guildId = (index: number) => String(1000 + index);
  for (const link of ["none", "another channel", "this channel"]) {
    vi.mocked(channels.resolveDiscordChannelAllowlist).mockImplementationOnce(async (params) =>
      params.entries.map((input) =>
        link === "none"
          ? { input, resolved: false }
          : {
              ...resolvedChannel(input, name, link === "this channel" ? "246" : "468"),
              guildId: input.split("/")[0],
            },
      ),
    );
    const { guildEntries } = await resolve({
      guildEntries: Object.fromEntries(
        cases.map(({ server, configured }, index) => [
          guildId(index),
          { ...server, channels: configured },
        ]),
      ),
    });
    for (const [index, { server, configured, named, byName, merged }] of cases.entries()) {
      const entry = link === "this channel" ? merged : byName;
      const earlier = everyone.filter((person) => {
        const rule = { ...server, ...entry };
        return (
          entry && entry.enabled !== false && ((!rule.users && !rule.roles) || lists(rule, person))
        );
      });
      const others = link === "this channel" ? [] : named.filter((rule) => rule !== entry);
      const expected = earlier.filter((person) =>
        others.every(
          (rule) =>
            rule.enabled !== false && (!rule.users || lists({ ...server, ...rule }, person)),
        ),
      );
      const guildInfo = { ...guildEntries?.[guildId(index)], id: guildId(index) };
      for (const [scope, admitted, channelConfig] of admittedPeople(guildInfo, name)) {
        const refused = earlier.filter((person) => !admitted.includes(person));
        if (
          admitted.some((person) => !earlier.includes(person)) ||
          refused.some((person) =>
            others.every((rule) => rule.enabled !== false && (!rule.users || lists(rule, person))),
          )
        ) {
          unexplained.push(
            `${scope}, linked to ${link}, ${JSON.stringify({ server, configured })}`,
          );
        }
        const shown = settingsOf(channelConfig);
        if (admitted.length > 0 && shown !== settingsOf(entry)) {
          otherSettings.push(
            `${scope}, linked to ${link}, ${JSON.stringify(configured)}: ${shown}`,
          );
        }
        if (admitted.join(", ") !== expected.join(", ")) {
          wrong.push(
            `${scope}, linked to ${link}, ${JSON.stringify({ server, configured })}: ${admitted.join(", ")}`,
          );
        }
      }
    }
  }
  expect(wrong.slice(0, 5)).toEqual([]);
  expect(unexplained.slice(0, 5)).toEqual([]);
  expect(otherSettings.slice(0, 5)).toEqual([]);
});

const rule = (systemPrompt?: string) => ({ systemPrompt });
const room = { groupId: "246", groupChannel: "general" };
const thread = { groupId: "357", groupParentId: "246", groupChannel: "general" };
const otherThread = { groupId: "358", groupParentId: "999", groupChannel: "other" };

it.each<{
  name: string;
  channels?: NonNullable<DiscordGuildEntry["channels"]>;
  guilds?: Record<string, DiscordGuildEntry>;
  guildId?: string;
  chat: { groupId: string; groupParentId?: string; groupChannel: string };
  guildKey?: string;
  lookup?: "fails";
  expected?: string;
}>([
  { name: "a channel by ID", channels: { "246": rule("ID") }, chat: room, expected: "ID" },
  { name: "a channel by name", channels: { general: rule("Name") }, chat: room, expected: "Name" },
  {
    name: "a renamed channel by its configured name",
    channels: { general: rule("Name"), "*": rule("Any") },
    chat: { ...room, groupChannel: "renamed" },
    expected: "Name",
  },
  {
    name: "a channel by name while the lookup fails",
    channels: { general: rule("Name") },
    chat: room,
    lookup: "fails",
    expected: "Name",
  },
  {
    name: "a channel with both an ID and a name rule",
    channels: { "246": rule("ID"), general: rule("Name") },
    chat: room,
    expected: "ID",
  },
  {
    name: "an ID rule without a prompt next to a name rule",
    channels: { "246": {}, general: rule("Name") },
    chat: room,
    expected: "Name",
  },
  { name: "the wildcard", channels: { "*": rule("Any") }, chat: room, expected: "Any" },
  {
    name: "a rule without a prompt next to the wildcard",
    channels: { "246": {}, "*": rule("Any") },
    chat: room,
  },
  { name: "another channel", channels: { "999": rule("Other") }, chat: room },
  {
    name: "a thread with its own rule",
    channels: { "357": rule("Thread"), "246": rule("Parent") },
    chat: thread,
    expected: "Thread",
  },
  {
    name: "a thread by its parent's ID",
    channels: { "246": rule("Parent"), "*": rule("Any") },
    chat: thread,
    expected: "Parent",
  },
  {
    name: "a thread by its parent's name",
    channels: { general: rule("Parent"), "*": rule("Any") },
    chat: thread,
    expected: "Parent",
  },
  { name: "a thread by wildcard", channels: { "*": rule("Any") }, chat: thread, expected: "Any" },
  {
    name: "a thread under another parent",
    channels: { "246": rule("Parent"), general: rule("Parent") },
    chat: otherThread,
  },
  {
    name: "a shortened channel name on any server",
    guilds: { "*": { channels: { caf: rule("Short"), "*": rule("Any") } } },
    chat: { ...room, groupChannel: "café" },
    expected: "Short",
  },
  {
    name: "a server configured by ID, then by name",
    guildId: "200000000000000001",
    guilds: {
      "200000000000000001": { channels: { lobby: rule("Other") } },
      ops: { channels: { general: rule("Name") } },
    },
    chat: room,
    expected: "Name",
  },
  {
    name: "a server configured by name, then by ID",
    guildId: "200000000000000001",
    guilds: {
      ops: { channels: { general: rule("Name") } },
      "200000000000000001": { channels: { lobby: rule("Other") } },
    },
    chat: room,
    expected: "Name",
  },
  {
    name: "a server configured by name",
    guildKey: "ops",
    channels: { general: rule("Name") },
    chat: thread,
    expected: "Name",
  },
])("gives the hook and a live turn the same prompt: $name", async (row) => {
  const guildId = row.guildId ?? "145";
  const guildKey = row.guildKey ?? guildId;
  const lookup = vi.mocked(channels.resolveDiscordChannelAllowlist);
  lookup.mockImplementation(async ({ entries }) => {
    if (row.lookup === "fails") {
      throw new Error("unavailable");
    }
    return entries.map((input) =>
      input.endsWith("/general")
        ? { ...resolvedChannel(input), guildId }
        : { input, resolved: false, guildId },
    );
  });
  const guilds = row.guilds ?? { [guildKey]: { channels: row.channels } };
  const { guildEntries } = await resolve({ accountId: "work", guildEntries: guilds });
  const { groupId, groupParentId, groupChannel } = row.chat;
  const slug = normalizeDiscordSlug(groupChannel);
  const live = resolveDiscordChannelConfigWithFallback({
    guildInfo: resolveDiscordGuildEntry({ guild: { id: guildId, name: "Ops" }, guildEntries }),
    channelId: groupId,
    ...(groupParentId
      ? {
          channelName: "focus",
          channelSlug: "focus",
          parentId: groupParentId,
          parentName: groupChannel,
          scope: "thread",
        }
      : { channelName: groupChannel, channelSlug: slug }),
  })?.systemPrompt;
  const cfg = {
    channels: { discord: { accounts: { work: { guilds }, personal: { guilds: {} } } } },
  };
  const hook = (overrides: object = {}) =>
    resolveDiscordGroupSystemPrompt({
      cfg,
      accountId: "work",
      chatType: "channel",
      groupSpace: guildId,
      recorded: false,
      ...row.chat,
      ...overrides,
    });
  expect({ live, hook: hook(), recorded: hook({ recorded: true }) }).toEqual({
    live: row.expected,
    hook: row.expected,
    recorded: row.expected,
  });
  expect(hook({ accountId: "personal" })).toBeUndefined();
  if (!row.guilds?.["*"]) {
    expect(hook({ groupSpace: "146" })).toBeUndefined();
  }
  expect(hook({ chatType: "direct" })).toBeUndefined();
  expect(hook({ chatType: "group" })).toBeUndefined();
});

it.each([
  ["a renamed channel", { groupId: "300" }],
  ["a thread under a renamed channel", { groupId: "357", groupParentId: "300" }],
])("does not give %s the rule of the channel that took its name", async (_name, chat) => {
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockImplementation(async ({ entries }) =>
    entries.map((input) => resolvedChannel(input)),
  );
  const guilds = { "145": { channels: { general: rule("New owner"), "*": rule("Any") } } };
  await resolve({ accountId: "work", guildEntries: guilds });
  const prompt = (target: { groupId: string; groupParentId?: string }) =>
    resolveDiscordGroupSystemPrompt({
      cfg: { channels: { discord: { accounts: { work: { guilds } } } } },
      accountId: "work",
      chatType: "channel",
      recorded: true,
      groupSpace: "145",
      groupChannel: "#general",
      ...target,
    });
  expect(prompt(chat)).toBe("Any");
  expect(prompt({ groupId: "246" })).toBe("New owner");
});
