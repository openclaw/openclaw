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
    ["pairing", "can request a pairing code"],
    ["allowlist", "are blocked"],
  ] as const)("describes locked DMs under dmPolicy %s", async (dmPolicy, outcome) => {
    const findings = await withOpenClawTestState({}, () =>
      collectChannelSecurityFindingsCore({
        cfg: { channels: { telegram: { enabled: true, botToken: "123456:TEST-TOKEN", dmPolicy } } },
        plugins: [telegramSetupPlugin],
      }),
    );
    expect(
      findings.find(({ checkId }) => checkId === "channels.telegram.dm.locked")?.detail,
    ).toContain(`unknown senders ${outcome}.`);
  });
});
