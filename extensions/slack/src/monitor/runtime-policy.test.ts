import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { describe, expect, it, vi } from "vitest";
import { resolveSlackGroupToolPolicy } from "../group-policy.js";
import { resolveSlackChannelConfig } from "./channel-config.js";
import { createSlackRuntimeContextReader } from "./runtime-policy.js";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("../resolve-channels.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../resolve-channels.js")>()),
  resolveSlackChannelAllowlist: lookup,
}));

const block = { deny: ["exec"] };

async function setup(names: Record<string, string>) {
  const cfg = {
    channels: {
      slack: { groupPolicy: "allowlist", channels: { "#ops": { tools: block }, C0123456789: {} } },
    },
  } satisfies OpenClawConfig;
  const log = vi.fn();
  const base = {
    cfg,
    accountId: "default",
    teamId: "T1",
    runtime: { log, error: vi.fn(), exit: vi.fn() },
    installationIdentity: { kind: "workspace", teamId: "T1" },
    recallSlackChannelType: () => undefined,
    resolveChannelName: async (id: string) => ({ name: names[id] }),
  };
  const read = createSlackRuntimeContextReader(base as never, "token") as () => Promise<
    Record<string, never> & {
      channelsConfig: Record<string, object>;
      channelsConfigKeys: string[];
      resolveChannelName: (id: string) => Promise<{ name?: string }>;
    }
  >;
  const ctx = await read();
  return {
    log,
    see: async (channelId: string) => {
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
  it.each([
    ["failed", () => Promise.reject(new Error("internal_error"))],
    ["did not list the channel", async () => [{ input: "#ops", resolved: false }]],
  ])("apply from the first message when the lookup at startup %s", async (_label, answer) => {
    lookup.mockImplementation(answer);
    const { log, see } = await setup({ C0AAAAAAAAA: "ops", C0BBBBBBBBB: "other" });
    expect(log.mock.calls.flat().filter((line) => /tool limits included/.test(line))).toEqual([
      expect.stringContaining("slack settings for #ops do not apply"),
    ]);
    expect(await see("C0BBBBBBBBB")).toEqual({ allowed: false, tools: undefined });
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: true, tools: block });
  });

  it("stay with the channel they belong to when another one takes its name", async () => {
    lookup.mockImplementation(() => Promise.reject(new Error("internal_error")));
    const names: Record<string, string> = { C0AAAAAAAAA: "ops", C0BBBBBBBBB: "ops" };
    const { see } = await setup(names);
    expect(await see("C0AAAAAAAAA")).toEqual({ allowed: true, tools: block });
    expect(await see("C0BBBBBBBBB")).toEqual({ allowed: false, tools: undefined });
  });
});
