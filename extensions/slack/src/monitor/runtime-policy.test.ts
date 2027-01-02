import type { App } from "@slack/bolt";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "openclaw/plugin-sdk/runtime-config-snapshot";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSlackGroupSystemPrompt, resolveSlackGroupToolPolicy } from "../group-policy.js";
import { resolveSlackChannelConfig } from "./channel-config.js";
import { registerSlackChannelEvents } from "./events/channels.js";
import { createMonitorTestContext } from "./monitor-context.test-support.js";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("../resolve-channels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../resolve-channels.js")>()),
  resolveSlackChannelAllowlist: lookup,
}));

const block = { deny: ["exec"] };

async function setup(
  names: Record<string, string>,
  channels: Record<string, object> = { "#ops": { tools: block }, C0123456789: {} },
  slack: { dangerouslyAllowNameMatching?: boolean } = {},
) {
  const cfg = {
    channels: { slack: { groupPolicy: "allowlist", channels, ...slack } },
  } as OpenClawConfig;
  const handlers = new Map<string, (args: object) => Promise<void>>();
  const log = vi.fn();
  const info = async ({ channel }: { channel: string }) => ({
    ok: true,
    channel: { id: channel, name: names[channel], is_channel: true },
  });
  const base = createMonitorTestContext({
    cfg,
    installationIdentity: { kind: "workspace", teamId: "T_EXPECTED" },
    runtime: { log, error: vi.fn(), exit: vi.fn() },
    app: {
      client: { conversations: { info } },
      event: (name: string, handler: (args: object) => Promise<void>) =>
        handlers.set(name, handler),
    } as unknown as App,
  });
  registerSlackChannelEvents({ ctx: base });
  return {
    log,
    toolsFor: (groupId: string) =>
      resolveSlackGroupToolPolicy({ cfg, accountId: "default", groupId }),
    rename: (id: string, name: string) =>
      handlers.get("channel_rename")?.({
        event: { channel: { id, name } },
        body: { event_id: "Ev1" },
      }),
    cacheName: (channelId: string) => base.resolveChannelName(channelId),
    seenName: async (channelId: string) =>
      (await (await base.readRuntimeContext()).resolveChannelName(channelId)).name,
    prompts: async (channelId: string) => {
      const ctx = await base.readRuntimeContext();
      const { name: channelName } = await ctx.resolveChannelName(channelId);
      const hook = (recorded: boolean) =>
        resolveSlackGroupSystemPrompt({
          cfg,
          accountId: "default",
          chatType: "channel",
          groupId: channelId,
          groupParentId: "C0PARENT000",
          groupChannel: channelName ? `#${channelName}` : undefined,
          recorded,
        });
      const monitor = resolveSlackChannelConfig({
        channelId,
        channelName,
        channels: ctx.channelsConfig,
        channelKeys: ctx.channelsConfigKeys,
        allowNameMatching: slack.dangerouslyAllowNameMatching,
      })?.systemPrompt;
      return { monitor, message: hook(false), wake: hook(true) };
    },
    see: async (channelId: string) => {
      const ctx = await base.readRuntimeContext();
      const { name: channelName } = await ctx.resolveChannelName(channelId);
      return {
        allowed: resolveSlackChannelConfig({
          channelId,
          channelName,
          channels: ctx.channelsConfig,
          channelKeys: ctx.channelsConfigKeys,
        })?.allowed,
        tools: resolveSlackGroupToolPolicy({ cfg, accountId: "default", groupId: channelId }),
      };
    },
  };
}

describe("Slack channel settings by name", () => {
  afterEach(() => clearRuntimeConfigSnapshot());

  it.each([
    ["failed", () => Promise.reject(new Error("internal_error"))],
    ["did not list the channel", async () => [{ input: "#ops", resolved: false }]],
  ])("apply from the first message when the lookup at startup %s", async (_label, answer) => {
    lookup.mockImplementation(answer);
    const { log, see } = await setup({ C0AAAAAAAAA: "ops", C0BBBBBBBBB: "other" });
    expect(await see("C0BBBBBBBBB")).toEqual({ allowed: false, tools: undefined });
    expect(log.mock.calls.flat().filter((line) => /tool limits included/.test(line))).toEqual([
      expect.stringContaining("slack settings for #ops do not apply"),
    ]);
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: true, tools: block });
  });

  it("stay with the channel they belong to when another one takes its name", async () => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    const names: Record<string, string> = { C0AAAAAAAAA: "ops", C0BBBBBBBBB: "ops" };
    const { see } = await setup(names);
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: true, tools: block });
    expect(await see("C0BBBBBBBBB")).toEqual({ allowed: false, tools: undefined });
  });

  it.each(["C0AAAAAAAAA", "c0aaaaaaaaa", "channel:C0AAAAAAAAA"])(
    "don't replace the channel's own settings under %s",
    async (key) => {
      lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
      const { see } = await setup(
        { C0AAAAAAAAA: "ops" },
        { "#ops": { enabled: true }, [key]: { enabled: false } },
      );
      expect((await see("C0AAAAAAAAA")).allowed).toBe(false);
    },
  );

  it("apply as soon as Slack reports that a channel now has the name", async () => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    const names: Record<string, string> = { C0AAAAAAAAA: "archive" };
    const { rename, see, toolsFor } = await setup(names);
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: false, tools: undefined });
    names.C0AAAAAAAAA = "ops";
    await rename("C0AAAAAAAAA", "ops");
    expect(toolsFor("C0AAAAAAAAA")).toEqual(block);
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: true, tools: block });
  });

  it.each([
    ["couldn't be asked", true],
    ["gave no name", false],
  ])("apply after a rename although Slack %s at that moment", async (_label, fails) => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    let name = "archive";
    let down = false;
    const { rename, see } = await setup({
      get C0AAAAAAAAA() {
        if (down && !fails) {
          return "";
        }
        if (down) {
          throw new Error("internal_error");
        }
        return name;
      },
    });
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: false, tools: undefined });
    name = "ops";
    down = true;
    await rename("C0AAAAAAAAA", "ops");
    down = false;
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: true, tools: block });
  });

  it("go to the channel that has the name now, not to one that had it before", async () => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    const names: Record<string, string> = { C0AAAAAAAAA: "ops" };
    const { cacheName, see } = await setup(names);
    await cacheName("C0AAAAAAAAA");
    Object.assign(names, { C0AAAAAAAAA: "archive", C0BBBBBBBBB: "ops" });
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: false, tools: undefined });
    expect(await see("C0BBBBBBBBB")).toEqual({ allowed: true, tools: block });
  });

  it("keep the name Slack returned when asking again fails, without linking it", async () => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    const read = vi
      .fn<() => string>()
      .mockReturnValueOnce("ops")
      .mockImplementation(() => {
        throw new Error("ratelimited");
      });
    const { see, seenName } = await setup({
      get C0AAAAAAAAA() {
        return read();
      },
    });
    expect(await seenName("C0AAAAAAAAA")).toBe("ops");
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: false, tools: undefined });
  });

  const named = { "#ops": { systemPrompt: "Name rule" }, "*": { systemPrompt: "Default rule" } };
  const byId = (key: string) => ({
    ...named,
    C0PARENT000: { systemPrompt: "Unrelated parent rule" },
    [key]: { systemPrompt: "ID rule" },
  });
  it.each([
    ["unconfirmed name", false, named, {}, "Default rule", "Name rule"],
    ["confirmed name", true, named, {}, "Name rule", "Name rule"],
    [
      "unconfirmed name with name matching on",
      false,
      named,
      { dangerouslyAllowNameMatching: true },
      "Name rule",
      "Name rule",
    ],
    ...["C0AAAAAAAAA", "c0aaaaaaaaa", "channel:C0AAAAAAAAA", "channel:c0aaaaaaaaa"].flatMap((key) =>
      [false, true].map(
        (confirmed) =>
          [
            `${key} next to ${confirmed ? "a confirmed" : "an unconfirmed"} name`,
            confirmed,
            byId(key),
            {},
            "ID rule",
            "ID rule",
          ] as const,
      ),
    ),
  ] as const)(
    "give a message the monitor's prompt: %s",
    async (_label, confirmed, channels, slack, message, wake) => {
      lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
      const read = vi.fn<() => string>().mockReturnValueOnce("ops");
      read.mockImplementation(() => {
        if (confirmed) {
          return "ops";
        }
        throw new Error("ratelimited");
      });
      const { prompts } = await setup(
        {
          get C0AAAAAAAAA() {
            return read();
          },
        },
        channels,
        slack,
      );
      expect(await prompts("C0AAAAAAAAA")).toEqual({ monitor: message, message, wake });
    },
  );

  it("don't apply to a request that was waiting for Slack when the entry was removed", async () => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    const channels = { "#ops": {}, C0123456789: {} };
    const use = (entries: Record<string, object>) => {
      const cfg = {
        channels: { slack: { groupPolicy: "allowlist", channels: entries } },
      } as OpenClawConfig;
      setRuntimeConfigSnapshot(cfg, cfg);
    };
    use(channels);
    const { see } = await setup(
      {
        get C0AAAAAAAAA() {
          use({ C0123456789: {} });
          return "ops";
        },
      },
      channels,
    );
    expect((await see("C0AAAAAAAAA")).allowed).toBe(false);
  });
});
