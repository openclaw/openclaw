import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setSlackChannelPolicyBindings } from "./channel-policy-state.js";
import { slackPlugin } from "./channel.js";
import {
  resolveSlackGroupRequireMention,
  resolveSlackGroupSystemPrompt,
  resolveSlackGroupToolPolicy,
} from "./group-policy.js";
import { registerSlackInstallationState } from "./installation-identity-state.js";

type PolicyContext = Parameters<typeof resolveSlackGroupRequireMention>[0];
type ToolPolicy = ReturnType<typeof resolveSlackGroupToolPolicy>;
type SlackConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["slack"]>;
function expectPolicies(
  params: PolicyContext,
  mention: boolean,
  tools: ToolPolicy,
  senderTools = tools,
) {
  expect(resolveSlackGroupRequireMention(params)).toBe(mention);
  expect(resolveSlackGroupToolPolicy(params)).toEqual(tools);
  expect(resolveSlackGroupToolPolicy({ ...params, senderId: "user:alice" })).toEqual(senderTools);
}

function channelConfig(
  channels: SlackConfig["channels"],
  overrides: Partial<SlackConfig> = {},
): OpenClawConfig {
  return { channels: { slack: { ...overrides, channels: structuredClone(channels) } } };
}

const allowed = { allow: ["message.send"] };
const denied = { deny: ["exec"] };
const senderAllowed = { allow: ["sessions.list"] };
const channelPolicy = {
  requireMention: false,
  tools: allowed,
  toolsBySender: { "id:user:alice": senderAllowed },
};
const fallbackPolicy = { requireMention: true, tools: denied };
const cfg = channelConfig(
  { alerts: channelPolicy, "*": fallbackPolicy },
  {
    botToken: "xoxb-test",
    appToken: "xapp-test",
  },
);
const bound = { cfg, groupId: "c01234567", groupChannel: "#alerts" };

describe("slack group policy", () => {
  beforeEach(() => {
    setSlackChannelPolicyBindings("default", new Map([["alerts", "C01234567"]]));
  });

  afterEach(() => {
    setSlackChannelPolicyBindings("default", new Map());
  });

  it.each([
    [["edit"], ["edit", "write"]],
    [["edit", "write"], ["edit"]],
  ])("prefers the registered Slack rule over an ID denial of %j", (id, qualified) => {
    const groupId = "team:T1:channel:C1";
    const senderId = "U12345678";
    const channels = {
      [groupId]: {
        tools: denied,
        toolsBySender: {
          "id:u12345678": { deny: id },
          "channel:slack:U12345678": { deny: qualified },
        },
      },
    };
    const params = { cfg: channelConfig(channels), groupId, senderId };
    expect(resolveSlackGroupToolPolicy(params)).toEqual({ deny: id });
    expect(slackPlugin.groups?.resolveToolPolicy?.(params)).toEqual({ deny: qualified });
    expect(
      slackPlugin.groups?.resolveToolPolicy?.({ ...params, senderPolicyMode: "never" }),
    ).toEqual(denied);
  });

  it.each([
    { fallback: "*", deny: ["write"], qualified: [] },
    { fallback: "name:ada", deny: ["edit"], qualified: ["edit", "write"] },
    { fallback: "room defaults", deny: ["exec"], qualified: ["exec", "write"] },
  ])("prefers a standalone Slack rule over $fallback", ({ fallback, deny, qualified }) => {
    const params = {
      cfg: channelConfig({
        C01234567: {
          tools: denied,
          toolsBySender: {
            "id:U87654321": senderAllowed,
            "channel:slack:U12345678": { deny: qualified },
            ...(fallback === "room defaults" ? {} : { [fallback]: { deny } }),
          },
        },
      }),
      groupId: "C01234567",
      senderId: "U12345678",
      senderName: "Ada",
    };
    const resolve = slackPlugin.groups?.resolveToolPolicy;
    expect(resolveSlackGroupToolPolicy(params)).toEqual({ deny });
    expect(resolve?.({ ...params, senderPolicyMode: "never" })).toEqual(denied);
    expect(resolve?.({ ...params, senderId: "U87654321" })).toEqual(senderAllowed);
    expect(resolve?.(params)).toEqual({ deny: qualified });
  });

  it("keeps a resolved name policy bound to its channel ID after a rename", () => {
    setSlackChannelPolicyBindings("default", new Map([["alerts", "c01234567"]]));
    const params = { cfg, groupId: "c01234567", groupChannel: "#renamed" };

    expectPolicies(params, false, allowed, senderAllowed);

    setSlackChannelPolicyBindings("default", new Map());
    expect(resolveSlackGroupRequireMention(params)).toBe(true);
    expect(resolveSlackGroupToolPolicy(params)).toEqual(denied);
  });

  it.each(["#Alerts", "alerts"])(
    "allows direct name matching for %s only when the merged account enables it",
    (groupChannel) => {
      const nameMatchingCfg = channelConfig(cfg.channels?.slack?.channels, {
        ...cfg.channels?.slack,
        dangerouslyAllowNameMatching: true,
        accounts: { restricted: { dangerouslyAllowNameMatching: false } },
      });
      const params = {
        cfg: nameMatchingCfg,
        accountId: "default",
        groupId: "c98765432",
        groupChannel,
      };

      expectPolicies(params, false, allowed, senderAllowed);
      expect(resolveSlackGroupRequireMention({ ...params, accountId: "restricted" })).toBe(true);
      expect(resolveSlackGroupToolPolicy({ ...params, accountId: "restricted" })).toEqual(denied);
    },
  );

  it.each<[string, PolicyContext, boolean, ToolPolicy, ToolPolicy]>([
    ["unbound display name", { ...bound, groupId: "c98765432" }, true, denied, denied],
    ["bound sender override", { ...bound, senderId: "user:bob" }, false, allowed, senderAllowed],
    ["missing channel wildcard", { cfg, groupChannel: "#missing" }, true, denied, denied],
    [
      "ID before name",
      {
        ...bound,
        cfg: channelConfig(
          { alerts: channelPolicy, C01234567: fallbackPolicy },
          { dangerouslyAllowNameMatching: true },
        ),
      },
      true,
      denied,
      denied,
    ],
    [
      "whole entry hides wildcard",
      {
        cfg: channelConfig({ partial: {}, "*": { requireMention: false, tools: denied } }),
        groupId: "partial",
      },
      true,
      undefined,
      undefined,
    ],
    [
      "sender needs provider",
      {
        cfg: channelConfig({
          alerts: {
            tools: denied,
            toolsBySender: { "channel:slack:user:alice": { allow: ["exec"] } },
          },
        }),
        groupId: "alerts",
        senderId: "user:alice",
      },
      true,
      denied,
      denied,
    ],
  ])("resolves %s", (_name, params, mention, tools, senderTools) => {
    expectPolicies(params, mention, tools, senderTools);
  });

  it.each([
    ["C01234567", "c01234567"],
    ["c01234567", "C01234567"],
    ["channel:C01234567", "c01234567"],
    ["channel:c01234567", "C01234567"],
  ])("normalizes %s for persisted session %s", (key, groupId) => {
    expectPolicies(
      { cfg: channelConfig({ [key]: channelPolicy }), groupId },
      false,
      allowed,
      senderAllowed,
    );
  });

  it.each(["c01234567", "C01234567"])("prefers exact case for %s", (groupId) => {
    const policyCfg = channelConfig({
      c01234567: { tools: allowed },
      C01234567: { tools: denied },
    });
    expect(resolveSlackGroupToolPolicy({ cfg: policyCfg, groupId })).toEqual(
      groupId.startsWith("c") ? allowed : denied,
    );
  });

  it.each(["workspace", "enterprise"] as const)("scopes policies for %s installs", (kind) => {
    const installation = registerSlackInstallationState("default", kind);
    const policyCfg = channelConfig(
      kind === "workspace"
        ? { C01234567: channelPolicy }
        : {
            "team:T11111111:channel:C01234567": { requireMention: false, tools: allowed },
            "team:T22222222:channel:C01234567": fallbackPolicy,
          },
    );
    try {
      const params = { cfg: policyCfg, groupId: "C01234567", groupSpace: "T11111111" };
      expectPolicies(params, false, allowed, kind === "workspace" ? senderAllowed : allowed);
      if (kind === "enterprise") {
        expectPolicies({ ...params, groupSpace: "T22222222" }, true, denied);
      }
    } finally {
      installation.release();
    }
  });

  it.each(["workspace", "enterprise"] as const)(
    "resolves qualified session policies for %s installs",
    (kind) => {
      const installation = registerSlackInstallationState("default", kind);
      const policyCfg = channelConfig({
        "team:T11111111:channel:C01234567": channelPolicy,
        "team:T22222222:channel:C01234567": { tools: { deny: ["process"] } },
        "*": fallbackPolicy,
      });
      try {
        const groupId = "team:t11111111:channel:c01234567";
        for (const groupSpace of [undefined, "T11111111", "T22222222"]) {
          expectPolicies({ cfg: policyCfg, groupId, groupSpace }, false, allowed, senderAllowed);
        }
        expectPolicies({ cfg: policyCfg, groupId: "team:t22222222:channel:c01234567" }, true, {
          deny: ["process"],
        });
        expectPolicies(
          { cfg: policyCfg, groupId: "team:t33333333:channel:c01234567" },
          true,
          denied,
        );
      } finally {
        installation.release();
      }
    },
  );

  it("keeps qualified policies within their configured account", () => {
    const primary = registerSlackInstallationState("default", "enterprise");
    const secondary = registerSlackInstallationState("secondary", "enterprise");
    const key = "team:T11111111:channel:C01234567";
    const policyCfg = channelConfig(
      { [key]: channelPolicy },
      { accounts: { secondary: { channels: { [key]: fallbackPolicy } } } },
    );
    try {
      const params = { cfg: policyCfg, accountId: "default", groupId: key.toLowerCase() };
      expectPolicies(params, false, allowed, senderAllowed);
      expectPolicies({ ...params, accountId: "secondary" }, true, denied);
    } finally {
      secondary.release();
      primary.release();
    }
  });
});

describe("slack configured channel prompt", () => {
  const promptCfg: OpenClawConfig = {
    channels: {
      slack: {
        channels: {
          "#ops": { systemPrompt: "Ops rule" },
          C0000000A: { systemPrompt: "ID rule" },
          C0000000B: { requireMention: false },
          c0000000e: { requireMention: false },
          "channel:C0000000F": { systemPrompt: "Prefixed ID rule" },
          c0000000g: { systemPrompt: "Lowercase ID rule" },
          "*": { systemPrompt: "Default rule" },
        },
        accounts: {
          work: {},
          personal: { channels: { C0000000A: { systemPrompt: "Personal rule" } } },
        },
      },
    },
  };
  afterEach(() => setSlackChannelPolicyBindings("work", new Map()));

  it.each([
    ["ID entry", "c0000000a", "#alerts", "work", {}, "ID rule"],
    ["entry without its own prompt", "C0000000B", "#misc", "work", {}, "Default rule"],
    [
      "linked name after a rename",
      "C0000000C",
      "#renamed",
      "work",
      { "#ops": "C0000000C" },
      "Ops rule",
    ],
    [
      "linked name joined with the channel's ID entry",
      "C0000000B",
      "#x",
      "work",
      { "#ops": "C0000000B" },
      "Ops rule",
    ],
    [
      "linked name joined with a lowercase ID entry",
      "c0000000e",
      "#x",
      "work",
      { "#ops": "C0000000E", c0000000e: "C0000000E" },
      "Ops rule",
    ],
    ["prefixed ID entry over a saved name", "C0000000F", "#ops", "work", {}, "Prefixed ID rule"],
    ["lowercase ID entry over a saved name", "C0000000G", "#ops", "work", {}, "Lowercase ID rule"],
    ["saved name before Slack links it again", "C0000000C", "#ops", "work", {}, "Ops rule"],
    [
      "saved name that now belongs to another channel",
      "C0000000C",
      "#ops",
      "work",
      { "#ops": "C0000000D" },
      "Default rule",
    ],
    ["another channel", "C0000000D", "#general", "work", {}, "Default rule"],
    ["another account", "C0000000A", "#alerts", "personal", {}, "Personal rule"],
    ["another account without that rule", "C0000000C", "#ops", "personal", {}, undefined],
  ] as const)(
    "uses the same rule as a message: %s",
    (_name, groupId, groupChannel, accountId, links, expected) => {
      setSlackChannelPolicyBindings("work", new Map(Object.entries(links)));
      expect(
        resolveSlackGroupSystemPrompt({
          cfg: promptCfg,
          groupId,
          groupChannel,
          accountId,
          chatType: "channel",
          recorded: true,
        }),
      ).toBe(expected);
    },
  );

  it.each(["direct", "group"])("gives a %s chat no channel rule", (chatType) => {
    expect(
      resolveSlackGroupSystemPrompt({
        cfg: promptCfg,
        groupId: "C0000000A",
        accountId: "work",
        chatType,
        recorded: true,
      }),
    ).toBeUndefined();
  });
});
