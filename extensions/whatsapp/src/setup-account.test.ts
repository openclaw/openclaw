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
import { assert, expect, it, vi } from "vitest";
import { WhatsAppConfigSchema } from "../config-api.js";
import type { WhatsAppAccountConfig } from "./account-types.js";
import { whatsappSetupPlugin } from "./channel.setup.js";
import { loginWeb } from "./login.js";
import { addWhatsAppLinkedOwner } from "./setup-finalize.js";

vi.mock("./login.js", () => ({ loginWeb: vi.fn() }));

function configurePersonalPhone(
  cfg: OpenClawConfig,
  key: string,
  harness = createQueuedWizardPrompter({ selectValues: ["personal"] }),
) {
  return runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
    cfg,
    accountOverrides: { whatsapp: key },
    shouldPromptAccountIds: true,
    options: { deferDeviceLinkToClient: true },
    prompter: harness.prompter,
  });
}

function unsetSenders(cfg: OpenClawConfig, key: string) {
  return runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
    cfg,
    accountOverrides: { whatsapp: key },
    shouldPromptAccountIds: true,
    prompter: createQueuedWizardPrompter({
      confirmValues: [false],
      selectValues: ["separate", "pairing", "unset"],
    }).prompter,
  });
}

it.each([
  {
    source: "open access",
    whatsapp: {
      dmPolicy: "open" as const,
      allowFrom: ["*"],
      accounts: { Default: {}, Work: {} },
    },
    conflict: /Work/,
  },
  {
    source: "group senders",
    whatsapp: {
      accounts: {
        Default: { dmPolicy: "disabled" as const, allowFrom: ["+15550101002"] },
        Work: {
          dmPolicy: "allowlist" as const,
          groupPolicy: "allowlist" as const,
          allowFrom: ["+15550101003"],
        },
      },
    },
    conflict: /Work.*groupAllowFrom/,
  },
])(
  "stops before linking Default if changing $source would affect Work",
  async ({ whatsapp, conflict }) => {
    const cfg = { channels: { whatsapp: structuredClone(whatsapp) } };
    const setup = runSetupWizardConfigure({
      configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
      cfg,
      accountOverrides: { whatsapp: "Default" },
      shouldPromptAccountIds: true,
      prompter: createQueuedWizardPrompter({
        confirmValues: [true],
        selectValues: ["personal"],
        textValues: ["+15550101001"],
      }).prompter,
    });
    await expect(setup).rejects.toThrow(conflict);
    expect(loginWeb).not.toHaveBeenCalled();
    expect(cfg.channels.whatsapp).toEqual(whatsapp);
  },
);

it("asks for the owner before Personal setup can restore an inherited wildcard", async () => {
  const owner = "+15550101001";
  const whatsapp = { allowFrom: ["*"], accounts: { Default: { allowFrom: [] } } };
  const harness = createQueuedWizardPrompter({ selectValues: ["personal"], textValues: [owner] });
  const result = await configurePersonalPhone({ channels: { whatsapp } }, "Default", harness);

  const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
  const reloaded = await validateTestChannelConfig("whatsapp", saved);
  expect(saved.allowFrom).toEqual(["*"]);
  expect(whatsappSetupPlugin.config.resolveAccount(reloaded, "default")).toMatchObject({
    selfChatMode: true,
    dmPolicy: "allowlist",
    allowFrom: ["15550101001"],
  });
  expect(addWhatsAppLinkedOwner(reloaded, "default", owner)).toBeUndefined();
});

const groupSender = "+15550101002";

it.each([
  { key: "Work", allowFrom: [groupSender] },
  { key: "work", allowFrom: [groupSender] },
  { key: "Work", allowFrom: ["+15550101003"], groupAllowFrom: [groupSender] },
])(
  "keeps group senders out of Personal DMs when linking $key with allowFrom $allowFrom",
  async ({ key, ...senders }) => {
    const owner = "+15550101001";
    const account: WhatsAppAccountConfig = {
      dmPolicy: "disabled",
      groupPolicy: "allowlist",
      ...senders,
    };
    const cfg = { channels: { whatsapp: { accounts: { [key]: account } } } };
    const harness = createQueuedWizardPrompter({ selectValues: ["personal"], textValues: [owner] });
    const result = await configurePersonalPhone(cfg, key, harness);

    const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
    const reloaded = await validateTestChannelConfig("whatsapp", saved);
    expect(whatsappSetupPlugin.config.resolveAccount(reloaded, "work")).toMatchObject({
      dmPolicy: "allowlist",
      allowFrom: ["15550101001"],
      groupPolicy: "allowlist",
      groupAllowFrom: [groupSender],
    });
    expect(Object.keys(saved.accounts ?? {})).toEqual([key]);
    expect(harness.text).not.toHaveBeenCalledWith(
      expect.objectContaining({ initialValue: senders.allowFrom[0] }),
    );
    expect(addWhatsAppLinkedOwner(reloaded, "work", owner)).toBeUndefined();
  },
);

it("removes a padded wildcard from Work before adding the linked owner", async () => {
  const whatsapp = { accounts: { Work: { allowFrom: [" * "] } } };
  const { cfg } = await configurePersonalPhone({ channels: { whatsapp } }, "Work");
  const linked = addWhatsAppLinkedOwner(cfg, "work", "+15550101001");
  assert.isDefined(linked);
  const saved = WhatsAppConfigSchema.parse(linked.channels?.whatsapp);
  expect(saved.accounts).toEqual({ Work: expect.objectContaining({ allowFrom: ["15550101001"] }) });
});

it("does not offer or accept a wildcard as the owner's number", async () => {
  const harness = createQueuedWizardPrompter({ selectValues: ["personal"], textValues: ["*"] });
  const whatsapp = { allowFrom: ["*"], accounts: { Work: {} } };
  await expect(configurePersonalPhone({ channels: { whatsapp } }, "Work", harness)).rejects.toThrow(
    "Invalid WhatsApp owner number",
  );
  expect(harness.text).not.toHaveBeenCalledWith(expect.objectContaining({ initialValue: "*" }));
});

it.each([{ allowFrom: ["*"] }, { allowFrom: [" * ", "+15550101002"] }])(
  "stops Personal setup before changing shared access for $allowFrom",
  async ({ allowFrom }) => {
    const whatsapp = {
      allowFrom,
      accounts: {
        Default: {},
        Work: { dmPolicy: "open" as const },
        Team: { allowFrom: [] },
      },
    };
    WhatsAppConfigSchema.parse(whatsapp);
    const harness = createQueuedWizardPrompter({ selectValues: ["personal"] });
    await expect(
      configurePersonalPhone({ channels: { whatsapp } }, "Default", harness),
    ).rejects.toThrow(/Work, Team/);
    expect(harness.text).not.toHaveBeenCalled();
  },
);

it.each(["allowlist", "open"] as const)(
  "stops Unset and names the accounts inheriting Default senders for %s",
  async (dmPolicy) => {
    const senders = dmPolicy === "open" ? ["*"] : ["+15550101002"];
    const whatsapp = {
      ...(dmPolicy === "open" ? { allowFrom: senders } : {}),
      accounts: {
        Default: dmPolicy === "open" ? {} : { allowFrom: senders },
        Work: { dmPolicy },
        Independent: { dmPolicy, allowFrom: senders },
        Team: { dmPolicy },
      },
    };
    const cfg = { channels: { whatsapp: structuredClone(whatsapp) } };
    WhatsAppConfigSchema.parse(whatsapp);
    await expect(unsetSenders(cfg, "Default")).rejects.toThrow(/Work, Team\./);
    expect(cfg.channels.whatsapp).toEqual(whatsapp);
  },
);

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

    const result = await unsetSenders(cfg, key);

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

    const result = await configurePersonalPhone(cfg, key);
    expect(result.accountId).toBe(accountId);
    expect(result.cfg.channels?.whatsapp?.dmPolicy).toBeUndefined();

    async function reload(config: OpenClawConfig, allowFrom: string[]) {
      saveJsonFile(configPath, config.channels?.whatsapp);
      const saved = WhatsAppConfigSchema.parse(loadJsonFile(configPath));
      const expected = { ...identity, selfChatMode: true, dmPolicy: "allowlist", allowFrom };
      expect(saved.accounts).toEqual({
        ...accounts,
        [key]: expect.objectContaining(expected),
      });
      const reloaded = await validateTestChannelConfig("whatsapp", saved);
      expect(resolveAccount(reloaded, accountId)).toMatchObject(expected);
      return reloaded;
    }

    const saved = await reload(result.cfg, [previous]);
    const linked = addWhatsAppLinkedOwner(saved, accountId, `+${owner}`);
    assert.isDefined(linked);
    await reload(linked, [previous, owner]);
  });
});
