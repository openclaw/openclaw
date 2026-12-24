import { describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { collectChannelSecurityFindingsCore } from "./audit-channel.js";

const { telegramSetupPlugin } = await loadBundledPluginFacade<{
  telegramSetupPlugin: ChannelPlugin;
}>({ artifactBasename: "setup-plugin-api", pluginId: "telegram" });

function audit(
  telegram: NonNullable<OpenClawConfig["channels"]>["telegram"],
  members: Record<string, string[]> = {},
) {
  const cfg: OpenClawConfig = {
    accessGroups: { ops: { type: "message.senders", members } },
    channels: { telegram: { enabled: true, botToken: "123456:TEST-TOKEN", ...telegram } },
  };
  return withOpenClawTestState({}, () =>
    collectChannelSecurityFindingsCore({ cfg, plugins: [telegramSetupPlugin] }),
  );
}

describe("security audit for Telegram setup", () => {
  it.each([
    ["wildcard", "channels.telegram.groupAllowFrom", ["*"], {}],
    ["missing", "channels.telegram.groupAllowFrom", undefined, {}],
    ["missing", "channels.telegram.accounts.ops.groupAllowFrom", ["111"], { groupAllowFrom: [] }],
    ["wildcard", "channels.telegram.accounts.ops.groupAllowFrom", ["1"], { groupAllowFrom: ["*"] }],
  ])("reports %s group senders set at %s", async (id, path, groupAllowFrom, ops) => {
    const findings = await audit({
      groupPolicy: "allowlist",
      groups: { "-1001234567890": {} },
      groupAllowFrom,
      accounts: { ops: { botToken: "654321:TEST-TOKEN", ...ops } },
    });
    expect(findings).toContainEqual(
      expect.objectContaining({
        checkId: `channels.telegram.groups.allowFrom.${id}`,
        severity: "critical",
        detail: expect.stringMatching(/account "ops".*send messages to the agent/),
        remediation: expect.stringContaining(` ${path} `),
      }),
    );
  });

  it.each([
    [
      "pairing",
      "can request a pairing code",
      "Approve via: openclaw pairing list telegram / openclaw pairing approve telegram <code>",
    ],
    ["allowlist", "are blocked", "Add numeric Telegram user IDs to channels.telegram.allowFrom."],
  ] as const)("describes locked DMs under dmPolicy %s", async (dmPolicy, outcome, remediation) => {
    expect(await audit({ dmPolicy })).toContainEqual(
      expect.objectContaining({
        checkId: "channels.telegram.dm.locked",
        detail: expect.stringContaining(`unknown senders ${outcome}.`),
        remediation,
      }),
    );
  });

  it.each<[string, Record<string, string[]>, string[]]>([
    ["two members", { telegram: ["111111111", "tg:222222222"] }, ["session_collision"]],
    ["every sender", { telegram: ["*"] }, ["session_collision"]],
    ["a number as member", JSON.parse('{ "telegram": [111111111] }'), []],
    ["one valid member", { telegram: ["111111111", "TG:*", "alice"] }, ["invalid_entries"]],
    ["no valid member", { telegram: ["alice"] }, ["dm.locked", "invalid_entries"]],
    ["only Discord members", { discord: ["111111111"] }, ["dm.locked"]],
  ])("audits DM access through a group with %s", async (_, members, expected) => {
    const findings = await audit(
      { dmPolicy: "allowlist", allowFrom: ["accessGroup:ops"] },
      members,
    );
    expect(
      findings
        .map(
          ({ checkId }) =>
            /session_collision|invalid_entries|dm\.locked/.exec(checkId)?.[0] ?? checkId,
        )
        .toSorted(),
    ).toEqual(expected);
  });

  it.each([
    [{ "-1001234567890": { requireMention: false } }, "any member in allowed groups to trigger."],
    [{}, "any group can add + ping."],
  ])("does not promise mention gating for open groups %j", async (groups, scope) => {
    expect(await audit({ groupPolicy: "open", groups })).toContainEqual(
      expect.objectContaining({
        checkId: "channels.telegram.groups.open",
        detail: expect.stringContaining(scope),
      }),
    );
  });
});
