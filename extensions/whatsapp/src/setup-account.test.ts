import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { withRegisteredChannelIngress } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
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
import { whatsappPlugin } from "./channel.js";
import { whatsappSetupPlugin } from "./channel.setup.js";
import { resolveWhatsAppInboundPolicy, resolveWhatsAppIngressAccess } from "./inbound-policy.js";
import { setWhatsAppRuntime } from "./runtime.js";
import { addWhatsAppLinkedOwner } from "./setup-finalize.js";

const ownerNumber = "+15550101001";
const groupSender = "+15550101002";

function personalPhone(number?: string) {
  return createQueuedWizardPrompter({
    selectValues: ["personal"],
    textValues: number ? [number] : [],
  });
}

function configurePhone(
  cfg: OpenClawConfig,
  key: string,
  harness = personalPhone(),
  options = { deferDeviceLinkToClient: true },
) {
  return runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
    cfg,
    accountOverrides: { whatsapp: key },
    shouldPromptAccountIds: true,
    options,
    prompter: harness.prompter,
  });
}

it("asks for the owner before Personal setup can restore an inherited wildcard", async () => {
  const whatsapp = { allowFrom: ["*"], accounts: { Default: { allowFrom: [] } } };
  const harness = personalPhone(ownerNumber);
  const result = await configurePhone({ channels: { whatsapp } }, "Default", harness);

  const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
  const reloaded = await validateTestChannelConfig("whatsapp", saved);
  expect(saved.allowFrom).toEqual(["*"]);
  expect(whatsappSetupPlugin.config.resolveAccount(reloaded, "default")).toMatchObject({
    selfChatMode: true,
    dmPolicy: "allowlist",
    allowFrom: ["15550101001"],
  });
  expect(addWhatsAppLinkedOwner(reloaded, "default", ownerNumber)).toBeUndefined();
});

it.each([
  { key: "Work", allowFrom: [groupSender] },
  { key: "work", allowFrom: [groupSender] },
  { key: "Work", allowFrom: ["+15550101003"], groupAllowFrom: [groupSender] },
])(
  "keeps group senders out of Personal DMs when linking $key with allowFrom $allowFrom",
  async ({ key, ...senders }) => {
    const account: WhatsAppAccountConfig = {
      dmPolicy: "disabled",
      groupPolicy: "allowlist",
      ...senders,
    };
    const cfg = { channels: { whatsapp: { accounts: { [key]: account } } } };
    const harness = personalPhone(ownerNumber);
    const result = await configurePhone(cfg, key, harness);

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
    expect(addWhatsAppLinkedOwner(reloaded, "work", ownerNumber)).toBeUndefined();
  },
);

const otherSender = "+15550101003";
const unlisted = "+15550101004";

async function expectOpenGroupCommands(cfg: OpenClawConfig, allowed: string[]) {
  const policy = resolveWhatsAppInboundPolicy({ cfg, accountId: "work", selfE164: ownerNumber });
  await withRegisteredChannelIngress(
    { plugin: whatsappPlugin, config: cfg, setRuntime: setWhatsAppRuntime },
    async () => {
      for (const senderId of [groupSender, otherSender, unlisted]) {
        const access = await resolveWhatsAppIngressAccess({
          cfg,
          policy,
          senderId,
          isGroup: true,
          conversationId: "120363424282127706@g.us",
          includeCommand: true,
        });
        expect(access.senderAccess.decision).toBe("allow");
        expect(access.commandAccess.authorized).toBe(allowed.includes(senderId));
      }
    },
  );
  return policy;
}

it.each([
  { key: "work", deferDeviceLinkToClient: false },
  { key: "Work", deferDeviceLinkToClient: true },
])(
  "keeps open group commands when enabling Personal DMs on $key",
  async ({ key, deferDeviceLinkToClient }) => {
    const account: WhatsAppAccountConfig = {
      dmPolicy: "disabled",
      allowFrom: [groupSender],
      groupPolicy: "open",
      groupAllowFrom: [otherSender],
    };
    const input = { channels: { whatsapp: { accounts: { [key]: account } } } };
    const result = await configurePhone(input, key, personalPhone(ownerNumber), {
      deferDeviceLinkToClient,
    });
    const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
    const cfg = await validateTestChannelConfig("whatsapp", saved);
    const policy = await expectOpenGroupCommands(cfg, [groupSender, otherSender]);
    expect(policy.dmPolicy).toBe("allowlist");
    expect(policy.configuredAllowFrom).toEqual(["15550101001"]);
  },
);

const explicitGroup = { groupAllowFrom: [otherSender] };
const overlappingSenders = { allowFrom: ["15550101002", unlisted] };

it.each([explicitGroup, { ...explicitGroup, ...overlappingSenders }, overlappingSenders])(
  "keeps inherited open group commands when unsetting DM senders on Work with %j",
  async (local) => {
    const whatsapp = {
      allowFrom: [groupSender],
      accounts: { Work: { ...local, groupPolicy: "open" as const } },
    };
    const harness = createQueuedWizardPrompter({
      selectValues: ["separate", "pairing", "unset"],
      confirmValues: [false],
    });
    const result = await configurePhone({ channels: { whatsapp } }, "Work", harness, {
      deferDeviceLinkToClient: false,
    });
    const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
    expect(saved.allowFrom).toEqual([groupSender]);
    expect(Object.keys(saved.accounts ?? {})).toEqual(["Work"]);
    const cfg = await validateTestChannelConfig("whatsapp", saved);
    const expected = "groupAllowFrom" in local ? [groupSender, otherSender] : [groupSender];
    const policy = await expectOpenGroupCommands(cfg, expected);
    expect(policy.dmPolicy).toBe("pairing");
    expect(policy.configuredAllowFrom).toEqual([]);
  },
);

it("keeps the inherited open group list when Personal retains every command sender", async () => {
  const whatsapp = {
    groupPolicy: "open" as const,
    groupAllowFrom: [groupSender],
    accounts: { Work: { dmPolicy: "disabled" as const, allowFrom: ["15550101002", ownerNumber] } },
  };
  const { cfg } = await configurePhone(
    { channels: { whatsapp } },
    "Work",
    personalPhone(ownerNumber),
  );
  const saved = WhatsAppConfigSchema.parse(cfg.channels?.whatsapp);
  expect(saved.accounts?.Work?.allowFrom).toEqual(["15550101001"]);
  expect(saved.accounts?.Work?.groupAllowFrom).toBeUndefined();
  expect(saved.groupAllowFrom).toEqual([groupSender]);
});

it("removes a padded wildcard from Work before adding the linked owner", async () => {
  const whatsapp = { accounts: { Work: { allowFrom: [" * "] } } };
  const { cfg } = await configurePhone({ channels: { whatsapp } }, "Work");
  const linked = addWhatsAppLinkedOwner(cfg, "work", "+15550101001");
  assert.isDefined(linked);
  const saved = WhatsAppConfigSchema.parse(linked.channels?.whatsapp);
  expect(saved.accounts).toEqual({ Work: expect.objectContaining({ allowFrom: ["15550101001"] }) });
});

it("does not offer or accept a wildcard as the owner's number", async () => {
  const harness = personalPhone("*");
  const whatsapp = { allowFrom: ["*"], accounts: { Work: {} } };
  await expect(configurePhone({ channels: { whatsapp } }, "Work", harness)).rejects.toThrow(
    "Invalid WhatsApp owner number",
  );
  expect(harness.text).not.toHaveBeenCalledWith(expect.objectContaining({ initialValue: "*" }));
});

it.each(["Default", "Work"])(
  "unsets inherited DM senders on %s without changing group access or the source",
  async (key) => {
    const senders = [groupSender];
    const channel: NonNullable<OpenClawConfig["channels"]>["whatsapp"] =
      key === "Default"
        ? { allowFrom: senders, accounts: { Default: {} } }
        : { accounts: { Default: { allowFrom: senders }, Work: {} } };
    const cfg = await validateTestChannelConfig("whatsapp", WhatsAppConfigSchema.parse(channel));
    const accountId = key.toLowerCase();
    expect(resolveWhatsAppInboundPolicy({ cfg, accountId })).toMatchObject({
      configuredAllowFrom: senders,
      groupAllowFrom: senders,
      groupPolicy: "allowlist",
    });
    const harness = createQueuedWizardPrompter({
      confirmValues: [false],
      selectValues: ["separate", "pairing", "unset"],
    });
    const result = await configurePhone(cfg, key, harness, { deferDeviceLinkToClient: false });

    const saved = WhatsAppConfigSchema.parse(result.cfg.channels?.whatsapp);
    const reloaded = await validateTestChannelConfig("whatsapp", saved);
    expect(saved.allowFrom).toEqual(channel.allowFrom);
    expect(saved.accounts).toEqual({
      ...channel.accounts,
      [key]: expect.objectContaining({ allowFrom: [] }),
    });
    expect(resolveWhatsAppInboundPolicy({ cfg: reloaded, accountId })).toMatchObject({
      dmPolicy: "pairing",
      configuredAllowFrom: [],
      groupAllowFrom: senders,
      groupPolicy: "allowlist",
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

    const result = await configurePhone(cfg, key);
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
