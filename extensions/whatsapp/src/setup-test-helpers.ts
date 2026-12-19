import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createQueuedWizardPrompter,
  runSetupWizardFinalize,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { RuntimeEnv } from "openclaw/plugin-sdk/runtime-env";
import { DEFAULT_ACCOUNT_ID } from "openclaw/plugin-sdk/setup";
import { expect } from "vitest";
import { createRuntimeSpies } from "../../test-support/runtime-spies.js";
import { whatsappSetupWizard } from "./setup-surface.js";

type WhatsAppSetupConfig = Pick<OpenClawConfig, "channels">;

type WizardPromptHarness = Record<"text" | "select" | "note", (...args: unknown[]) => unknown>;

const WHATSAPP_OWNER_NUMBER_INPUT = "+1 (555) 555-0123";
const WHATSAPP_OWNER_NUMBER_E164 = "+15555550123";
const WHATSAPP_OWNER_NUMBER = "15555550123";

export async function runFinalizeWithHarness(params: {
  harness: ReturnType<typeof createQueuedWizardPrompter>;
  cfg?: OpenClawConfig;
  runtime?: RuntimeEnv;
  forceAllowFrom?: boolean;
  accountId?: string;
  options?: Parameters<NonNullable<typeof whatsappSetupWizard.finalize>>[0]["options"];
}) {
  const result = await runSetupWizardFinalize({
    finalize: whatsappSetupWizard.finalize,
    cfg: params.cfg ?? {},
    accountId: params.accountId ?? DEFAULT_ACCOUNT_ID,
    runtime: params.runtime ?? createRuntimeSpies(),
    prompter: params.harness.prompter,
    options: params.options,
    forceAllowFrom: params.forceAllowFrom ?? false,
  });
  if (!result?.cfg) {
    throw new Error("Expected WhatsApp finalize result with cfg");
  }
  return { cfg: result.cfg };
}

export function createSeparatePhoneHarness(selectValues: string[]) {
  return createQueuedWizardPrompter({ confirmValues: [false], selectValues });
}

export function whatsappConfig(
  whatsapp: NonNullable<NonNullable<OpenClawConfig["channels"]>["whatsapp"]>,
): OpenClawConfig {
  return { channels: { whatsapp } };
}

export function workConfig(
  extra: { defaultAccount?: string; accounts?: Record<string, { authDir: string }> } = {},
) {
  return { channels: { whatsapp: { accounts: { work: { authDir: "/tmp/work" } }, ...extra } } };
}

export function createWhatsAppRootAllowFromConfig(): WhatsAppSetupConfig {
  return { channels: { whatsapp: { allowFrom: [WHATSAPP_OWNER_NUMBER_E164] } } };
}

export function createWhatsAppOwnerAllowlistHarness() {
  return createQueuedWizardPrompter({
    confirmValues: [false],
    textValues: [WHATSAPP_OWNER_NUMBER_INPUT],
  });
}

export function createWhatsAppPersonalPhoneHarness() {
  return createQueuedWizardPrompter({
    confirmValues: [false],
    selectValues: ["personal"],
    textValues: ["+1 (555) 111-2222"],
  });
}

export function createWhatsAppLinkingHarness() {
  return createQueuedWizardPrompter({
    confirmValues: [true],
    selectValues: ["separate", "disabled"],
  });
}

export function createWhatsAppWorkAccountConfig(
  params: { defaultAccount?: string } = {},
): WhatsAppSetupConfig {
  return {
    channels: {
      whatsapp: {
        ...(params.defaultAccount ? { defaultAccount: params.defaultAccount } : {}),
        dmPolicy: "disabled",
        allowFrom: [WHATSAPP_OWNER_NUMBER_E164],
        accounts: { work: { authDir: "/tmp/work" } },
      },
    },
  };
}

export function createWhatsAppAllowlistModeInput(): {
  selectValues: string[];
  textValues: string[];
} {
  return {
    selectValues: ["separate", "allowlist", "list"],
    textValues: [`${WHATSAPP_OWNER_NUMBER_INPUT}, ${WHATSAPP_OWNER_NUMBER}, *`],
  };
}

function expectWhatsAppDmAccess(
  cfg: WhatsAppSetupConfig,
  selfChatMode: boolean,
  dmPolicy: string,
  allowFrom?: string[],
): void {
  const whatsapp = cfg.channels?.whatsapp;
  expect([whatsapp?.selfChatMode, whatsapp?.dmPolicy, whatsapp?.allowFrom]).toEqual([
    selfChatMode,
    dmPolicy,
    allowFrom,
  ]);
}

export function expectWhatsAppWorkAccountOpenAccess(cfg: WhatsAppSetupConfig): void {
  expect(cfg.channels?.whatsapp).toMatchObject({
    dmPolicy: "disabled",
    allowFrom: [WHATSAPP_OWNER_NUMBER_E164],
    accounts: { work: { dmPolicy: "open", allowFrom: ["*", WHATSAPP_OWNER_NUMBER] } },
  });
}

export function expectWhatsAppOwnerAllowlistSetup(
  cfg: WhatsAppSetupConfig,
  harness: WizardPromptHarness,
): void {
  expectWhatsAppDmAccess(cfg, true, "allowlist", [WHATSAPP_OWNER_NUMBER]);
  expect(harness.text).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Your personal WhatsApp number (the phone you will message from)",
    }),
  );
}

export function expectWhatsAppAllowlistModeSetup(cfg: WhatsAppSetupConfig): void {
  expectWhatsAppDmAccess(cfg, false, "allowlist", [WHATSAPP_OWNER_NUMBER, "*"]);
}

export function expectWhatsAppPersonalPhoneSetup(cfg: WhatsAppSetupConfig): void {
  expectWhatsAppDmAccess(cfg, true, "allowlist", ["15551112222"]);
}

export function expectWhatsAppOpenPolicySetup(
  cfg: WhatsAppSetupConfig,
  harness: WizardPromptHarness,
): void {
  expectWhatsAppDmAccess(cfg, false, "open", ["*", WHATSAPP_OWNER_NUMBER]);
  expect(harness.select).toHaveBeenCalledTimes(2);
  expect(harness.text).not.toHaveBeenCalled();
}

export function expectNoWhatsAppLoginFollowup(harness: WizardPromptHarness): void {
  expect(harness.note).not.toHaveBeenCalledWith(
    expect.stringContaining("openclaw channels login"),
    "WhatsApp",
  );
}

export function expectWhatsAppLoginFollowup(harness: WizardPromptHarness): void {
  expect(harness.note).toHaveBeenCalledWith(
    expect.stringContaining("openclaw channels login"),
    "WhatsApp",
  );
}

function expectAccountAccessNote(harness: WizardPromptHarness, account: string): void {
  const prefix = `channels.whatsapp.accounts.${account}`;
  expect(harness.note).toHaveBeenCalledWith(
    expect.stringContaining(`\`${prefix}.dmPolicy\` + \`${prefix}.allowFrom\``),
    "WhatsApp DM access",
  );
}

export function expectWhatsAppWorkAccountAccessNote(harness: WizardPromptHarness): void {
  expectAccountAccessNote(harness, "work");
}

export function expectWhatsAppDefaultAccountAccessNote(harness: WizardPromptHarness): void {
  expectAccountAccessNote(harness, "default");
}
