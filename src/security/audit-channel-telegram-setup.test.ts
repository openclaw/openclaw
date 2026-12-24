import { describe, expect, it } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import { collectChannelSecurityFindingsCore } from "./audit-channel.js";

const { telegramSetupPlugin } = await loadBundledPluginFacade<{
  telegramSetupPlugin: ChannelPlugin;
}>({ artifactBasename: "setup-plugin-api", pluginId: "telegram" });

describe("security audit for Telegram setup", () => {
  it.each([
    {
      checkId: "channels.telegram.groups.allowFrom.wildcard",
      senderConfig: { groupAllowFrom: ["*"] },
    },
    {
      checkId: "channels.telegram.groups.allowFrom.missing",
      senderConfig: {},
    },
  ])("reports $checkId", async ({ checkId, senderConfig }) => {
    const findings = await withOpenClawTestState({}, () =>
      collectChannelSecurityFindingsCore({
        cfg: {
          channels: {
            telegram: {
              enabled: true,
              botToken: "123456:TEST-TOKEN",
              groupPolicy: "allowlist",
              groups: { "-1001234567890": {} },
              ...senderConfig,
            },
          },
        },
        plugins: [telegramSetupPlugin],
      }),
    );
    expect(findings).toContainEqual(expect.objectContaining({ checkId, severity: "critical" }));
  });

  it.each([
    [
      "pairing",
      "can request a pairing code",
      "Approve via: openclaw pairing list telegram / openclaw pairing approve telegram <code>",
    ],
    ["allowlist", "are blocked", "Add numeric Telegram user IDs to channels.telegram.allowFrom."],
  ] as const)("describes locked DMs under dmPolicy %s", async (dmPolicy, outcome, remediation) => {
    const findings = await withOpenClawTestState({}, () =>
      collectChannelSecurityFindingsCore({
        cfg: { channels: { telegram: { enabled: true, botToken: "123456:TEST-TOKEN", dmPolicy } } },
        plugins: [telegramSetupPlugin],
      }),
    );
    expect(findings.find(({ checkId }) => checkId === "channels.telegram.dm.locked")).toMatchObject(
      {
        detail: expect.stringContaining(`unknown senders ${outcome}.`),
        remediation,
      },
    );
  });

  it.each([
    ["two members", ["111111111", "tg:222222222"], ["session_collision"]],
    ["every sender", ["*"], ["session_collision", "invalid_entries"]],
    ["one member", ["111111111"], []],
    ["one valid member", ["111111111", "TG:*", "tg: 222222222", "alice"], ["invalid_entries"]],
    ["no valid member", ["alice"], ["dm.locked", "invalid_entries"]],
  ])("audits DM access through a group with %s", async (_, members, expected) => {
    const findings = await withOpenClawTestState({}, () =>
      collectChannelSecurityFindingsCore({
        cfg: {
          accessGroups: { ops: { type: "message.senders", members: { telegram: members } } },
          channels: {
            telegram: {
              enabled: true,
              botToken: "123456:TEST-TOKEN",
              dmPolicy: "allowlist",
              allowFrom: ["accessGroup:ops"],
            },
          },
        },
        plugins: [telegramSetupPlugin],
      }),
    );
    expect(
      findings
        .map(
          ({ checkId }) =>
            /session_collision|invalid_entries|dm\.locked/.exec(checkId)?.[0] ?? checkId,
        )
        .toSorted(),
    ).toEqual(expected.toSorted());
  });

  it.each([
    [{ "-1001234567890": { requireMention: false } }, "any member in allowed groups to trigger."],
    [{}, "any group can add + ping."],
  ])("does not promise mention gating for open groups %j", async (groups, scope) => {
    const findings = await withOpenClawTestState({}, () =>
      collectChannelSecurityFindingsCore({
        cfg: {
          channels: {
            telegram: { enabled: true, botToken: "123456:TEST-TOKEN", groupPolicy: "open", groups },
          },
        },
        plugins: [telegramSetupPlugin],
      }),
    );
    expect(
      findings.find(({ checkId }) => checkId === "channels.telegram.groups.open")?.detail,
    ).toContain(scope);
  });
});
