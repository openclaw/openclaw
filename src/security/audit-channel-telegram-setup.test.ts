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
    ["wildcard", ["*"], {}],
    ["missing", ["111"], { groupAllowFrom: [] }],
  ])("reports %s group senders of a named account", async (id, groupAllowFrom, account) => {
    const findings = await audit({
      groupPolicy: "allowlist",
      groups: { "-1001234567890": {} },
      groupAllowFrom,
      accounts: { Ops: { botToken: "654321:TEST-TOKEN", ...account } },
    });
    expect(findings).toContainEqual(
      expect.objectContaining({
        checkId: `channels.telegram.groups.allowFrom.${id}`,
        severity: "critical",
        detail: expect.stringMatching(/account "ops".*send messages to the agent/),
        remediation: expect.stringContaining(
          "(channels.telegram.accounts.<id>.groupAllowFrom if that account sets one, otherwise channels.telegram.groupAllowFrom)",
        ),
      }),
    );
  });

  it.each([
    [
      "pairing",
      "can request a pairing code",
      "Approve via: openclaw pairing list telegram / openclaw pairing approve telegram <code>",
    ],
    ["allowlist", "are blocked", "(channels.telegram.accounts.<id>.allowFrom if that account sets"],
  ] as const)("describes locked DMs under dmPolicy %s", async (dmPolicy, outcome, remediation) => {
    expect(await audit({ dmPolicy })).toContainEqual(
      expect.objectContaining({
        checkId: "channels.telegram.dm.locked",
        detail: expect.stringContaining(`unknown senders ${outcome}.`),
        remediation: expect.stringContaining(remediation),
      }),
    );
  });

  it.each<["allowlist" | "open", string, Record<string, string[]>, string[]]>([
    ["allowlist", "two members", { telegram: ["11", "tg:22"] }, ["dm.session_collision"]],
    ["allowlist", "every sender", { telegram: ["*"] }, ["dm.session_collision"]],
    ["allowlist", "a number as member", JSON.parse('{ "telegram": [11] }'), []],
    ["allowlist", "one valid member", { telegram: ["11", "TG:*", "al"] }, ["invalid_entries"]],
    ["allowlist", "no valid member", { telegram: ["al"] }, ["dm.locked", "invalid_entries"]],
    ["allowlist", "only Discord members", { discord: ["11"] }, ["dm.locked"]],
    ["open", "every sender", { telegram: ["*"] }, ["dm.open", "dm.open_invalid"]],
  ])("audits %s DMs through a group with %s", async (dmPolicy, _, members, expected) => {
    const findings = await audit({ dmPolicy, allowFrom: ["accessGroup:ops"] }, members);
    expect(
      findings
        .map(({ checkId }) => /dm\.\w+|invalid_entries/.exec(checkId)?.[0] ?? checkId)
        .toSorted(),
    ).toEqual(expected);
  });

  it.each([
    [{ "-1001234567890": {} }, "to trigger. Set channels.telegram[.accounts.<id>].groupPolicy="],
    [{}, "add + ping. Set channels.telegram[.accounts.<id>].groupPolicy="],
  ])("does not promise mention gating for open groups %j", async (groups, scope) => {
    expect(await audit({ groupPolicy: "open", groups })).toContainEqual(
      expect.objectContaining({
        checkId: "channels.telegram.groups.open",
        detail: expect.stringContaining(scope),
      }),
    );
  });
});
