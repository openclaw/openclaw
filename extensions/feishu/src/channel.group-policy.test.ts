import { expect, it } from "vitest";
import { feishuPlugin } from "../channel-plugin-api.js";
import type { OpenClawConfig } from "../runtime-api.js";

it("reports open groups as a non-blocking advisory", async () => {
  const cfg = {
    channels: {
      feishu: {
        enabled: true,
        appId: "cli_main",
        appSecret: "secret_main",
        actions: { reactions: true },
        dmPolicy: "open",
        allowFrom: ["*"],
        groupPolicy: "open",
      },
    },
  } satisfies OpenClawConfig;
  const account = feishuPlugin.config.resolveAccount(cfg, "default");
  expect(
    await feishuPlugin.security?.collectWarnings?.({ cfg, accountId: "default", account }),
  ).toMatchObject([
    {
      checkId: "channels.feishu.groups.open",
      severity: "warn",
      detail:
        'Feishu[default] groups: groupPolicy="open" permits groups outside groupAllowFrom; mention and sender policies still apply. Set groupPolicy="allowlist" and groupAllowFrom for this Feishu account to restrict groups.',
    },
  ]);
});
