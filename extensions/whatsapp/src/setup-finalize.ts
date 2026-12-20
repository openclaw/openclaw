import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import {
  DEFAULT_ACCOUNT_ID,
  createSetupTranslator,
  type ChannelSetupWizard,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import { formatCliCommand, formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { resolveMergedWhatsAppAccountConfig } from "./account-config.js";
import type { WhatsAppAccountConfig } from "./account-types.js";
import { resolveWhatsAppAccount } from "./accounts.js";
import { hasWebCredsSync } from "./creds-files.js";
import {
  normalizeWhatsAppAllowFromEntries,
  normalizeWhatsAppAllowFromEntry,
} from "./normalize-target.js";
import { promptWhatsAppDmAccess } from "./setup-dm-access.js";

const t = createSetupTranslator();

type SetupPrompter = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["prompter"];
type SetupRuntime = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["runtime"];

function resolveWhatsAppAccountWriteKey(
  cfg: OpenClawConfig,
  accountId: string,
): string | undefined {
  const accounts = cfg.channels?.whatsapp?.accounts;
  if (accountId === DEFAULT_ACCOUNT_ID && Object.keys(accounts ?? {}).length === 0) {
    return undefined;
  }
  return resolveAccountKey(accounts, accountId) ?? accountId;
}

function mergeWhatsAppConfig(
  cfg: OpenClawConfig,
  accountKey: string | undefined,
  patch: Pick<WhatsAppAccountConfig, "enabled" | "selfChatMode" | "dmPolicy" | "allowFrom">,
): OpenClawConfig {
  const channel = cfg.channels?.whatsapp;
  const current = accountKey === undefined ? channel : channel?.accounts?.[accountKey];
  const updated = { ...current, ...patch };
  if ("allowFrom" in patch && patch.allowFrom === undefined) {
    delete updated.allowFrom;
  }
  const whatsapp =
    accountKey === undefined
      ? updated
      : { ...channel, accounts: { ...channel?.accounts, [accountKey]: updated } };
  return { ...cfg, channels: { ...cfg.channels, whatsapp } };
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
  const accountKey = resolveWhatsAppAccountWriteKey(cfg, account.accountId);
  return mergeWhatsAppConfig(cfg, accountKey, { allowFrom: [...allowFrom, owner] });
}

export async function finalizeWhatsAppSetup(params: {
  cfg: OpenClawConfig;
  accountId: string;
  forceAllowFrom: boolean;
  prompter: SetupPrompter;
  runtime: SetupRuntime;
  options?: Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["options"];
}) {
  const { cfg } = params;
  const account = resolveWhatsAppAccount({ cfg, accountId: params.accountId });
  const { accountId, authDir } = account;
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
        await loginWeb(false, undefined, params.runtime, accountId, {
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
  const accountKey = resolveWhatsAppAccountWriteKey(cfg, accountId);
  function saveAccess(
    access: Pick<WhatsAppAccountConfig, "selfChatMode" | "dmPolicy" | "allowFrom">,
  ) {
    const patch =
      accountKey !== undefined && accountId !== DEFAULT_ACCOUNT_ID
        ? { ...access, enabled: cfg.channels?.whatsapp?.accounts?.[accountKey]?.enabled ?? true }
        : access;
    return mergeWhatsAppConfig(cfg, accountKey, patch);
  }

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
      return saveAccess({
        selfChatMode: false,
        dmPolicy: keepsPolicy ? account.dmPolicy : "pairing",
      });
    }
    return saveAccess({
      selfChatMode: true,
      dmPolicy: "allowlist",
      allowFrom: allowFrom?.length ? allowFrom : undefined,
    });
  }
  if (params.options?.deferDeviceLinkToClient && !forceAllowFrom) {
    return { cfg: await promptWhatsAppLinkedPhone() };
  }

  const access = await promptWhatsAppDmAccess({
    account,
    configPathPrefix:
      accountKey === undefined ? "channels.whatsapp" : `channels.whatsapp.accounts.${accountKey}`,
    forceAllowFrom,
    prompter,
  });
  if (accountKey !== undefined && "allowFrom" in access && access.allowFrom === undefined) {
    const inherited =
      accountId === DEFAULT_ACCOUNT_ID
        ? cfg.channels?.whatsapp
        : resolveMergedWhatsAppAccountConfig({ cfg, accountId: DEFAULT_ACCOUNT_ID });
    if (inherited?.allowFrom?.length) {
      access.allowFrom = [];
    }
  }
  return { cfg: saveAccess(access) };
}
