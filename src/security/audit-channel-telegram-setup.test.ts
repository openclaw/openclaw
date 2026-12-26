import { expect, it, onTestFinished, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { collectChannelSecurityFindingsCore } from "./audit-channel.js";

it("reports Telegram setup warnings once and collects audit-only findings only for audit", async () => {
  const { telegramSetupPlugin } = await loadBundledPluginFacade<{
    telegramSetupPlugin: ChannelPlugin;
  }>({ artifactBasename: "setup-plugin-api", pluginId: "telegram" });
  const cfg: OpenClawConfig = {
    commands: { text: false },
    channels: {
      telegram: {
        accounts: {
          ops: { botToken: "fixture", groupPolicy: "open", allowFrom: ["@fixture"] },
        },
      },
    },
  };
  const security = telegramSetupPlugin.security;
  if (!security?.collectAuditFindings) {
    throw new Error("Missing Telegram setup audit adapter");
  }
  const collectAudit = vi.spyOn(security, "collectAuditFindings");
  onTestFinished(() => collectAudit.mockRestore());
  const collect = async (mode: "doctor" | "audit") =>
    (await collectChannelSecurityFindingsCore({ cfg, plugins: [telegramSetupPlugin], mode })).map(
      (finding) => finding.checkId,
    );
  expect(await collect("doctor")).toEqual(["channels.telegram.groups.open"]);
  expect(collectAudit).not.toHaveBeenCalled();
  expect(await collect("audit")).toEqual([
    "channels.telegram.groups.open",
    "channels.telegram.allowFrom.invalid_entries",
  ]);
  expect(collectAudit).toHaveBeenCalledOnce();
});
