import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { validateTestChannelConfig } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { loadJsonFile, saveJsonFile } from "openclaw/plugin-sdk/json-store";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import { assert, expect, it } from "vitest";
import { WhatsAppConfigSchema } from "../config-api.js";
import type { WhatsAppAccountConfig } from "./account-types.js";
import { whatsappSetupPlugin } from "./channel.setup.js";
import { addWhatsAppLinkedOwner } from "./setup-finalize.js";

it.each(["Default", "Work"])(
  "unsets inherited senders on %s without clearing their source",
  async (key) => {
    const senders = ["+15550101002"];
    const channel: NonNullable<OpenClawConfig["channels"]>["whatsapp"] =
      key === "Default"
        ? { allowFrom: senders, accounts: { Default: {} } }
        : { accounts: { Default: { allowFrom: senders }, Work: {} } };
    const cfg = { channels: { whatsapp: structuredClone(channel) } };
    const accountId = key.toLowerCase();
    const { resolveAccount } = whatsappSetupPlugin.config;
    expect(resolveAccount(cfg, accountId).allowFrom).toEqual(senders);

    const result = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
      cfg,
      accountOverrides: { whatsapp: key },
      shouldPromptAccountIds: true,
      prompter: createQueuedWizardPrompter({
        confirmValues: [false],
        selectValues: ["separate", "pairing", "unset"],
      }).prompter,
    });

    const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
    const reloaded = await validateTestChannelConfig("whatsapp", saved);
    expect(saved.allowFrom).toEqual(channel.allowFrom);
    expect(saved.accounts).toEqual({
      ...channel.accounts,
      [key]: expect.objectContaining({ allowFrom: [] }),
    });
    expect(resolveAccount(reloaded, accountId)).toMatchObject({
      dmPolicy: "pairing",
      allowFrom: [],
    });
  },
);

it.each([
  { key: "Default" },
  { key: "Work", other: "spare" },
  { key: "default", other: "Default" },
])("keeps the selected $key account through setup and linking", async ({ key, other }) => {
  await withTempDir("whatsapp-setup-", async (dir) => {
    const configPath = join(dir, "whatsapp.json");
    const authDir = join(dir, "custom");
    await mkdir(authDir);
    const accountId = key.toLowerCase();
    const previous = "15550101002";
    const owner = "15550101001";
    const identity = { name: "Selected", authDir };
    const selected: WhatsAppAccountConfig = {
      ...identity,
      selfChatMode: false,
      dmPolicy: "pairing",
      allowFrom: [previous],
    };
    const accounts: Record<string, WhatsAppAccountConfig> = {};
    if (other) {
      accounts[other] = { name: "Spare", dmPolicy: "disabled", allowFrom: ["15550101003"] };
    }
    accounts[key] = selected;
    const cfg = { channels: { whatsapp: { accounts: structuredClone(accounts) } } };
    const { resolveAccount } = whatsappSetupPlugin.config;
    expect(resolveAccount(cfg, accountId)).toMatchObject(selected);

    const result = await runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
      cfg,
      accountOverrides: { whatsapp: key },
      shouldPromptAccountIds: true,
      options: { deferDeviceLinkToClient: true },
      prompter: createQueuedWizardPrompter({ selectValues: ["personal"] }).prompter,
    });
    expect(result.accountId).toBe(accountId);
    expect(result.cfg.channels?.whatsapp?.dmPolicy).toBeUndefined();

    async function reload(config: OpenClawConfig, allowFrom: string[]) {
      saveJsonFile(configPath, config.channels?.whatsapp);
      const saved = loadJsonFile(configPath);
      const expected = { ...identity, selfChatMode: true, dmPolicy: "allowlist", allowFrom };
      expect(saved).toHaveProperty("accounts", {
        ...accounts,
        [key]: expect.objectContaining(expected),
      });
      const reloaded = await validateTestChannelConfig(
        "whatsapp",
        WhatsAppConfigSchema.parse(saved),
      );
      expect(resolveAccount(reloaded, accountId)).toMatchObject(expected);
      return reloaded;
    }

    const saved = await reload(result.cfg, [previous]);
    const linked = addWhatsAppLinkedOwner(saved, accountId, `+${owner}`);
    assert.isDefined(linked);
    await reload(linked, [previous, owner]);
  });
});
