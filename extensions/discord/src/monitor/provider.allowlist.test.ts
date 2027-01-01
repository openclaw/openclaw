import type { DiscordGuildEntry } from "openclaw/plugin-sdk/config-contracts";
import { createNonExitingRuntimeEnv } from "openclaw/plugin-sdk/plugin-test-runtime";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getDiscordChannelPolicyBinding,
  findDiscordGuildPolicyKey,
  setDiscordPolicyBindings,
} from "../channel-policy-state.js";
import { resolveDiscordGroupToolPolicy } from "../group-policy.js";
import * as channels from "../resolve-channels.js";
import * as users from "../resolve-users.js";
import { resolveDiscordGuildEntry, resolveDiscordChannelConfigWithFallback } from "./allow-list.js";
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

it.each([
  ["caf", "café"],
  ["café", "caf"],
  ["caf", "#café"],
  ["#café", "caf"],
])("links a channel to its full name with %s listed before %s", async (...keys) => {
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockImplementationOnce(async ({ entries }) =>
    entries.map((input) => resolvedChannel(input, "café")),
  );
  const entry = (key: string) =>
    key === "caf" ? { users: ["111"], tools: allowExec } : { tools: denyExec };
  const guilds = { "145": { channels: Object.fromEntries(keys.map((key) => [key, entry(key)])) } };
  const { guildEntries } = await resolve({ guildEntries: guilds });
  expect(guildEntries?.["145"]?.channels?.["246"]).toEqual({ tools: denyExec });
  expect(
    resolveDiscordGroupToolPolicy({
      accountId: "default",
      groupSpace: "145",
      groupId: "246",
      groupChannel: "#café",
      cfg: { channels: { discord: { guilds } } },
    }),
  ).toEqual(denyExec);
});

it.each([
  ["#135000000000000444", "café"],
  ["café", "#135000000000000444"],
])("puts an entry by ID before a full name with %s listed before %s", async (...keys) => {
  const channelId = "135000000000000444";
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockImplementationOnce(async ({ entries }) =>
    entries.map((input) => resolvedChannel(input, "café", channelId)),
  );
  const entry = (key: string) =>
    key === "café" ? { users: ["111"], tools: allowExec } : { enabled: false, tools: denyExec };
  const guilds = { "145": { channels: Object.fromEntries(keys.map((key) => [key, entry(key)])) } };
  const { guildEntries } = await resolve({ guildEntries: guilds });
  expect(guildEntries?.["145"]?.channels?.[channelId]).toEqual({
    enabled: false,
    users: ["111"],
    tools: denyExec,
  });
  expect(
    resolveDiscordGroupToolPolicy({
      accountId: "default",
      groupSpace: "145",
      groupId: channelId,
      groupChannel: "#café",
      cfg: { channels: { discord: { guilds } } },
    }),
  ).toEqual(denyExec);
});

it.each([
  ["lobby", "#lobby", allowExec],
  ["#lobby", "lobby", denyExec],
])("combines two entries for one name with %s listed before %s", async (first, second, tools) => {
  vi.mocked(channels.resolveDiscordChannelAllowlist).mockImplementationOnce(async ({ entries }) =>
    entries.map((input) => resolvedChannel(input, "lobby")),
  );
  const entries: NonNullable<DiscordGuildEntry["channels"]> = {
    lobby: { tools: allowExec },
    "#lobby": { users: ["111"], tools: denyExec },
  };
  const guilds = { "145": { channels: { [first]: entries[first]!, [second]: entries[second]! } } };
  const { guildEntries } = await resolve({ guildEntries: guilds });
  expect(guildEntries?.["145"]?.channels?.["246"]).toEqual({ users: ["111"], tools });
  expect(
    resolveDiscordGroupToolPolicy({
      accountId: "default",
      groupSpace: "145",
      groupId: "246",
      groupChannel: "#lobby",
      cfg: { channels: { discord: { guilds } } },
    }),
  ).toEqual(tools);
});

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
