import {
  DEFAULT_ACCOUNT_ID,
  createSetupTranslator,
  type ChannelSetupWizard,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import { formatCliCommand, formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import type { WhatsAppAccountConfig } from "./account-types.js";
import {
  resolveDefaultWhatsAppAccountId,
  resolveWhatsAppAccount,
  resolveWhatsAppAuthDir,
} from "./accounts.js";
import { hasWebCredsSync } from "./creds-files.js";
import {
  normalizeWhatsAppAllowFromEntries,
  normalizeWhatsAppAllowFromEntry,
} from "./normalize-target.js";
import { whatsappSetupAdapter } from "./setup-core.js";
import { promptWhatsAppDmAccess } from "./setup-dm-access.js";

const t = createSetupTranslator();

type SetupPrompter = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["prompter"];
type SetupRuntime = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["runtime"];
type WhatsAppConfig = NonNullable<NonNullable<OpenClawConfig["channels"]>["whatsapp"]>;

function isDefaultWhatsAppAccountKey(accountId: string): boolean {
  return accountId.trim().toLowerCase() === DEFAULT_ACCOUNT_ID;
}

function resolveWhatsAppAccountWriteKey(
  cfg: OpenClawConfig,
  accountId: string,
): string | undefined {
  if (accountId !== DEFAULT_ACCOUNT_ID) {
    return accountId;
  }
  const accounts = cfg.channels?.whatsapp?.accounts;
  const keys = Object.keys(accounts ?? {});
  if (!accounts?.default && !keys.some((key) => !isDefaultWhatsAppAccountKey(key))) {
    return undefined;
  }
  return keys.find(isDefaultWhatsAppAccountKey) ?? DEFAULT_ACCOUNT_ID;
}

function resolveWhatsAppConfigPathPrefix(cfg: OpenClawConfig, accountId: string): string {
  const key = resolveWhatsAppAccountWriteKey(cfg, accountId);
  return key === undefined ? "channels.whatsapp" : `channels.whatsapp.accounts.${key}`;
}

function mergeWhatsAppConfig(
  cfg: OpenClawConfig,
  accountId: string,
  patch: Partial<WhatsAppAccountConfig>,
  options?: { unsetOnUndefined?: string[] },
): OpenClawConfig {
  const channelConfig: WhatsAppConfig = { ...cfg.channels?.whatsapp };
  const targetAccountId = resolveWhatsAppAccountWriteKey(cfg, accountId);
  const atRoot = targetAccountId === undefined;
  const accounts = { ...channelConfig.accounts };
  const lowerDefaultAccount =
    accountId === DEFAULT_ACCOUNT_ID && targetAccountId !== DEFAULT_ACCOUNT_ID
      ? accounts[DEFAULT_ACCOUNT_ID]
      : undefined;
  const target: WhatsAppAccountConfig = atRoot
    ? channelConfig
    : { ...accounts[targetAccountId], ...lowerDefaultAccount };
  const mutableTarget = target as Record<string, unknown>;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) {
      if (options?.unsetOnUndefined?.includes(key)) {
        delete mutableTarget[key];
      }
      continue;
    }
    mutableTarget[key] = value;
  }
  if (!atRoot) {
    accounts[targetAccountId] = target;
    if (lowerDefaultAccount) {
      delete accounts[DEFAULT_ACCOUNT_ID];
    }
    channelConfig.accounts = accounts;
  }
  return {
    ...cfg,
    channels: {
      ...cfg.channels,
      whatsapp: channelConfig,
    },
  };
}

export function addWhatsAppLinkedOwner(
  cfg: OpenClawConfig,
  accountId: string,
  e164: string,
): OpenClawConfig | undefined {
  const account = resolveWhatsAppAccount({ cfg, accountId });
  const owner = normalizeWhatsAppAllowFromEntry(e164);
  const allowFrom = account.allowFrom ?? [];
  if (
    account.selfChatMode !== true ||
    !owner ||
    allowFrom.includes("*") ||
    normalizeWhatsAppAllowFromEntries(allowFrom).includes(owner)
  ) {
    return undefined;
  }
  return mergeWhatsAppConfig(cfg, accountId, { allowFrom: [...allowFrom, owner] });
}

export async function finalizeWhatsAppSetup(params: {
  cfg: OpenClawConfig;
  accountId: string;
  forceAllowFrom: boolean;
  prompter: SetupPrompter;
  runtime: SetupRuntime;
  options?: Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["options"];
}) {
  const selectedAccountId = params.accountId.trim() || resolveDefaultWhatsAppAccountId(params.cfg);
  const cfg =
    selectedAccountId === DEFAULT_ACCOUNT_ID
      ? params.cfg
      : whatsappSetupAdapter.applyAccountConfig({
          cfg: params.cfg,
          accountId: selectedAccountId,
          input: {},
        });

  const { authDir } = resolveWhatsAppAuthDir({ cfg, accountId: selectedAccountId });
  const linked = hasWebCredsSync(authDir);

  if (!params.options?.deferDeviceLinkToClient) {
    if (!linked) {
      await params.prompter.note(
        [
          t("wizard.whatsapp.scanQr"),
          t("wizard.whatsapp.credentialsStored", { authDir }),
          t("wizard.channels.docs", { link: formatDocsLink("/channels/whatsapp", "whatsapp") }),
        ].join("\n"),
        t("wizard.whatsapp.linkingTitle"),
      );
    }

    const wantsLink = await params.prompter.confirm({
      message: linked ? t("wizard.whatsapp.relinkPrompt") : t("wizard.whatsapp.linkNowPrompt"),
      initialValue: !linked,
    });
    if (wantsLink) {
      let persistenceGuardFailure: { error: unknown } | undefined;
      try {
        const { loginWeb } = await import("./login.js");
        const beforeCredentialPersistence = params.options?.beforePersistentEffect
          ? async () => {
              try {
                await params.options?.beforePersistentEffect?.();
              } catch (error) {
                persistenceGuardFailure = { error };
                throw error;
              }
            }
          : undefined;
        await loginWeb(false, undefined, params.runtime, selectedAccountId, {
          beforeCredentialPersistence,
        });
      } catch (error) {
        if (persistenceGuardFailure) {
          throw persistenceGuardFailure.error;
        }
        params.runtime.error(`WhatsApp login failed: ${String(error)}`);
        await params.prompter.note(
          t("wizard.channels.docs", { link: formatDocsLink("/channels/whatsapp", "whatsapp") }),
          t("wizard.whatsapp.helpTitle"),
        );
      }
    } else if (!linked) {
      await params.prompter.note(
        t("wizard.whatsapp.linkLater", {
          command: formatCliCommand("openclaw channels login"),
        }),
        "WhatsApp",
      );
    }
  }

  const { forceAllowFrom, prompter } = params;
  const accountId = selectedAccountId.trim() || DEFAULT_ACCOUNT_ID;
  const account = resolveWhatsAppAccount({ cfg, accountId });
  async function promptWhatsAppLinkedPhone(): Promise<OpenClawConfig> {
    const phone = await prompter.select({
      message: t("wizard.whatsapp.linkedPhonePrompt"),
      options: [
        {
          value: "personal",
          label: t("wizard.whatsapp.linkedPhonePersonal"),
          hint: t("wizard.whatsapp.linkedPhonePersonalHint"),
        },
        {
          value: "separate",
          label: t("wizard.whatsapp.linkedPhoneSeparate"),
          hint: t("wizard.whatsapp.linkedPhoneSeparateHint"),
        },
      ],
      initialValue: account.selfChatMode === false ? "separate" : "personal",
    });
    const allowFrom = account.allowFrom?.filter((entry) => entry !== "*");
    if (phone === "separate") {
      const keepsPolicy =
        account.dmPolicy !== undefined &&
        (account.dmPolicy !== "allowlist" || Boolean(account.allowFrom?.length));
      return mergeWhatsAppConfig(cfg, accountId, {
        selfChatMode: false,
        dmPolicy: keepsPolicy ? account.dmPolicy : "pairing",
      });
    }
    return mergeWhatsAppConfig(
      cfg,
      accountId,
      {
        selfChatMode: true,
        dmPolicy: "allowlist",
        allowFrom: allowFrom?.length ? allowFrom : undefined,
      },
      { unsetOnUndefined: ["allowFrom"] },
    );
  }
  if (params.options?.deferDeviceLinkToClient && !forceAllowFrom) {
    return { cfg: await promptWhatsAppLinkedPhone() };
  }

  const access = await promptWhatsAppDmAccess({
    account,
    configPathPrefix: resolveWhatsAppConfigPathPrefix(cfg, accountId),
    forceAllowFrom,
    prompter,
  });
  return { cfg: mergeWhatsAppConfig(cfg, accountId, access, { unsetOnUndefined: ["allowFrom"] }) };
}
