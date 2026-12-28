import { installChannelDmPolicyContractSuite } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
  runSetupWizardFinalize,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it } from "vitest";
import { zaloPlugin } from "./channel.js";
import { zaloDmPolicy } from "./setup-core.js";
import { zaloSetupAdapter, zaloSetupWizard } from "./setup-surface.js";
import { resolveZaloToken } from "./token.js";
import type { ZaloConfig } from "./types.js";

const config = (zalo: ZaloConfig): OpenClawConfig => ({ channels: { zalo } });
const zaloConfigure = createPluginSetupWizardConfigure({
  ...zaloPlugin,
  setup: zaloSetupAdapter,
  setupWizard: zaloSetupWizard,
});

describe("zalo setup wizard", () => {
  it.each([
    { accountId: "default", replaceToken: false, fresh: false },
    { accountId: "work", replaceToken: false, fresh: false },
    { accountId: "default", replaceToken: true, fresh: false },
    { accountId: "work", replaceToken: true, fresh: false },
    { accountId: "default", replaceToken: true, fresh: true },
  ])(
    "configures $accountId polling (replace=$replaceToken, fresh=$fresh)",
    async ({ accountId, replaceToken, fresh }) => {
      const account = {
        enabled: false,
        botToken: "old-token",
        webhookUrl: "https://example.com/zalo",
        webhookSecret: "webhook-secret",
        webhookPath: "/zalo",
        allowFrom: ["123456789"],
      };
      const sibling = { enabled: false, botToken: "sibling-token" };
      const cfg = config({
        enabled: false,
        ...(accountId === "default" ? account : {}),
        accounts: { ...(accountId === "work" ? { work: account } : {}), alerts: sibling },
      });
      const { prompter } = createQueuedWizardPrompter({
        confirmValues: fresh ? [] : [!replaceToken],
        textValues: ["new-token"],
      });
      const options = { secretInputMode: "plaintext" as const };
      const result = fresh
        ? await runSetupWizardConfigure({ configure: zaloConfigure, cfg: {}, prompter, options })
        : await runSetupWizardFinalize({
            finalize: zaloSetupWizard.finalize,
            cfg,
            accountId,
            prompter,
            options,
          });
      const channel = result?.cfg?.channels?.zalo;
      const selected = accountId === "default" ? channel : channel?.accounts?.work;
      expect(selected).toMatchObject({
        enabled: replaceToken,
        botToken: replaceToken ? "new-token" : "old-token",
        ...(fresh ? {} : { allowFrom: ["123456789"] }),
      });
      expect(selected).not.toHaveProperty("webhookUrl");
      expect(selected).not.toHaveProperty("webhookSecret");
      expect(selected).not.toHaveProperty("webhookPath");
      expect(channel?.enabled).toBe(replaceToken);
      if (fresh) {
        expect(result).toMatchObject({ accountId: "default" });
      } else {
        expect(channel?.accounts?.alerts).toEqual(sibling);
      }
      expect(cfg.channels?.zalo?.enabled).toBe(false);
      expect(account.webhookUrl).toBe("https://example.com/zalo");
    },
  );

  installChannelDmPolicyContractSuite({
    dmPolicy: zaloDmPolicy,
    cases: [
      {
        name: "Zalo named accounts",
        channel: "zalo",
        accountId: "work",
        accountConfig: { botToken: "12345689:abc-xyz" },
        inheritedAllowFrom: ["123456789"],
        defaultAccount: { rootAllowFrom: ["123456789"] },
      },
    ],
  });

  it("uses a new token instead of the file saved under accounts.default", async () => {
    const { prompter } = createQueuedWizardPrompter({
      confirmValues: [false],
      textValues: ["new-token"],
    });
    const result = await runSetupWizardFinalize({
      finalize: zaloSetupWizard.finalize,
      cfg: config({ accounts: { default: { tokenFile: "/tmp/old-zalo-token" } } }),
      accountId: "default",
      prompter,
      options: { secretInputMode: "plaintext" as const },
    });
    expect(resolveZaloToken(result?.cfg?.channels?.zalo, "default").token).toBe("new-token");
  });

  it("uses configured defaultAccount for omitted setup configured state", async () => {
    const configured = await zaloSetupWizard.status.resolveConfigured({
      cfg: config({
        defaultAccount: "work",
        botToken: "root-token",
        accounts: { alerts: { botToken: "alerts-token" }, work: { botToken: "" } },
      }),
    });

    expect(configured).toBe(false);
  });
});
