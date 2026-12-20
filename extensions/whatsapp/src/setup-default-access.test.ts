import { validateTestChannelConfig } from "openclaw/plugin-sdk/channel-test-helpers";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createPluginSetupWizardConfigure,
  createQueuedWizardPrompter,
  runSetupWizardConfigure,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it, vi } from "vitest";
import { WhatsAppConfigSchema } from "../config-api.js";
import { whatsappSetupPlugin } from "./channel.setup.js";
import { resolveWhatsAppInboundPolicy } from "./inbound-policy.js";
import { loginWeb } from "./login.js";

vi.mock("./login.js", () => ({ loginWeb: vi.fn() }));

const ownerNumber = "+15550101001";
const groupSender = "+15550101002";

function configureDefault(
  cfg: OpenClawConfig,
  harness: ReturnType<typeof createQueuedWizardPrompter>,
  options?: { deferDeviceLinkToClient: boolean },
) {
  return runSetupWizardConfigure({
    configure: createPluginSetupWizardConfigure(whatsappSetupPlugin),
    cfg,
    accountOverrides: { whatsapp: "Default" },
    shouldPromptAccountIds: true,
    prompter: harness.prompter,
    options,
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
        Default: { dmPolicy: "disabled" as const, allowFrom: [groupSender] },
        Work: {
          dmPolicy: "allowlist" as const,
          groupPolicy: "allowlist" as const,
          allowFrom: ["+15550101003"],
        },
      },
    },
    conflict: /Work.*groupAllowFrom/,
  },
  {
    source: "senders with groupPolicy omitted",
    whatsapp: {
      accounts: {
        Default: { dmPolicy: "disabled" as const, allowFrom: [groupSender] },
        Work: { dmPolicy: "disabled" as const, allowFrom: [groupSender, "+15550101003"] },
      },
    },
    conflict: /Work.*groupAllowFrom/,
  },
  {
    source: "open group command access",
    whatsapp: {
      accounts: {
        Default: { dmPolicy: "disabled" as const, allowFrom: [groupSender] },
        Work: {
          dmPolicy: "disabled" as const,
          groupPolicy: "open" as const,
          groupAllowFrom: ["+15550101003"],
        },
      },
    },
    conflict: /Work/,
  },
])(
  "stops before linking Default if changing $source would affect Work",
  async ({ whatsapp, conflict }) => {
    vi.mocked(loginWeb).mockClear();
    const cfg = { channels: { whatsapp: structuredClone(whatsapp) } };
    const harness = createQueuedWizardPrompter({
      confirmValues: [true],
      selectValues: ["personal"],
      textValues: [ownerNumber],
    });
    const setup = configureDefault(cfg, harness);
    await expect(setup).rejects.toThrow(conflict);
    expect(loginWeb).not.toHaveBeenCalled();
    expect(cfg.channels.whatsapp).toEqual(whatsapp);
  },
);

it.each([
  {
    reason: "the group list matches Work's senders",
    previous: groupSender,
    work: { dmPolicy: "allowlist" as const, allowFrom: [groupSender] },
  },
  {
    reason: "Work already allows all group commands",
    previous: groupSender,
    work: { dmPolicy: "disabled" as const, groupPolicy: "open" as const, groupAllowFrom: ["*"] },
  },
  {
    reason: "Work lists the same Brazilian mobile without the ninth digit",
    previous: "+5561988881234",
    work: {
      dmPolicy: "disabled" as const,
      groupPolicy: "open" as const,
      groupAllowFrom: ["+556188881234", ownerNumber],
    },
  },
  {
    reason: "Work inherits the same number",
    previous: ownerNumber,
    work: { dmPolicy: "allowlist" as const },
  },
])("allows Personal setup on Default when $reason", async ({ previous, work }) => {
  const accounts = {
    Default: { dmPolicy: "disabled" as const, allowFrom: [previous] },
    Work: structuredClone(work),
  };
  const harness = createQueuedWizardPrompter({
    selectValues: ["personal"],
    textValues: [ownerNumber],
  });
  const input = await validateTestChannelConfig(
    "whatsapp",
    WhatsAppConfigSchema.parse({ accounts }),
  );
  const before = resolveWhatsAppInboundPolicy({ cfg: input, accountId: "work" });
  const { cfg } = await configureDefault(input, harness, { deferDeviceLinkToClient: true });
  const saved = WhatsAppConfigSchema.parse(cfg.channels?.whatsapp);
  const reloaded = await validateTestChannelConfig("whatsapp", saved);
  expect(saved.accounts?.Work).toEqual(work);
  expect(saved.accounts?.Default?.allowFrom).toEqual(["15550101001"]);
  const after = resolveWhatsAppInboundPolicy({ cfg: reloaded, accountId: "work" });
  expect(after).toMatchObject({
    dmPolicy: before.dmPolicy,
    groupPolicy: before.groupPolicy,
    groupAllowFrom: before.groupAllowFrom,
  });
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
      configureDefault({ channels: { whatsapp } }, harness, { deferDeviceLinkToClient: true }),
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
    const harness = createQueuedWizardPrompter({
      selectValues: ["separate", "pairing", "unset"],
      confirmValues: [false],
    });
    await expect(configureDefault(cfg, harness)).rejects.toThrow(/Work, Team\./);
    expect(cfg.channels.whatsapp).toEqual(whatsapp);
  },
);
