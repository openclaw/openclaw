import { expect, it, vi } from "vitest";
import type { ChannelPlugin } from "../channels/plugins/types.plugin.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { loadBundledPluginFacade } from "../test-utils/bundled-plugin-public-surface.js";
import { collectChannelSecurityFindingsCore } from "./audit-channel.js";

const auditLoaded = vi.hoisted(() => vi.fn());
const runtimeLoaded = vi.hoisted(() => vi.fn());
vi.mock("../../extensions/telegram/src/channel.js", async (importOriginal) => {
  runtimeLoaded();
  return importOriginal();
});
vi.mock("../../extensions/telegram/src/security-audit.js", async (importOriginal) => {
  auditLoaded();
  return importOriginal();
});

it("reports Telegram setup warnings once and loads audit-only findings only for audit", async () => {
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
  const collect = async (mode: "doctor" | "audit") =>
    (await collectChannelSecurityFindingsCore({ cfg, plugins: [telegramSetupPlugin], mode })).map(
      (finding) => finding.checkId,
    );
  expect(await collect("doctor")).toEqual(["channels.telegram.groups.open"]);
  expect(runtimeLoaded).not.toHaveBeenCalled();
  expect(auditLoaded).not.toHaveBeenCalled();
  expect(await collect("audit")).toEqual([
    "channels.telegram.groups.open",
    "channels.telegram.allowFrom.invalid_entries",
  ]);
  expect(runtimeLoaded).not.toHaveBeenCalled();
  expect(auditLoaded).toHaveBeenCalledOnce();
});
