import { resolveAccountKey } from "openclaw/plugin-sdk/account-resolution";
import {
  DEFAULT_ACCOUNT_ID,
  createSetupTranslator,
  type ChannelSetupWizard,
  type DmPolicy,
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
import {
  isWildcardSender,
  promptWhatsAppDmAccess,
  type WhatsAppDmAccess,
} from "./setup-dm-access.js";

const t = createSetupTranslator();

type SetupPrompter = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["prompter"];
type SetupRuntime = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["runtime"];

function isDefaultWhatsAppAccountKey(accountId: string): boolean {
  return accountId.trim().toLowerCase() === DEFAULT_ACCOUNT_ID;
}

function resolveWhatsAppAccountWriteKey(
  cfg: OpenClawConfig,
  accountId: string,
): string | undefined {
  const accounts = cfg.channels?.whatsapp?.accounts;
  if (isDefaultWhatsAppAccountKey(accountId) && Object.keys(accounts ?? {}).length === 0) {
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

  async function promptDeviceLink() {
    const linked = hasWebCredsSync(authDir);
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
  const isDefault = isDefaultWhatsAppAccountKey(accountId);
  const accessPrompt = {
    account,
    configPathPrefix:
      accountKey === undefined ? "channels.whatsapp" : `channels.whatsapp.accounts.${accountKey}`,
    prompter,
  };

  function hasInheritedSenders(): boolean {
    if (accountKey === undefined) {
      return false;
    }
    const inherited = isDefault
      ? cfg.channels?.whatsapp
      : resolveMergedWhatsAppAccountConfig({ cfg, accountId: DEFAULT_ACCOUNT_ID });
    return Boolean(inherited?.allowFrom?.length);
  }

  function checkDefaultAccess(change: { dmPolicy: DmPolicy; changesSenders: boolean }) {
    if (!isDefault) {
      return;
    }
    const changesPolicy = (account.dmPolicy ?? "pairing") !== change.dmPolicy;
    const dependents = Object.entries(cfg.channels?.whatsapp?.accounts ?? {})
      .filter(
        ([key, entry]) =>
          !isDefaultWhatsAppAccountKey(key) &&
          ((change.changesSenders && entry?.allowFrom === undefined) ||
            (changesPolicy && entry?.dmPolicy === undefined)),
      )
      .map(([key]) => key);
    if (dependents.length) {
      throw new Error(
        `Cannot save WhatsApp setup. Changing Default would also change access for ${dependents.join(", ")}. Set their inherited allowFrom or dmPolicy explicitly first.`,
      );
    }
  }

  async function promptWhatsAppLinkedPhone(): Promise<WhatsAppDmAccess> {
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
    if (phone === "separate") {
      const dmPolicy = account.dmPolicy ?? "pairing";
      return {
        selfChatMode: false,
        dmPolicy: dmPolicy === "allowlist" && !account.allowFrom?.length ? "pairing" : dmPolicy,
      };
    }
    const allowFrom = account.allowFrom?.filter((entry) => !isWildcardSender(entry));
    return {
      selfChatMode: true,
      dmPolicy: "allowlist",
      allowFrom: allowFrom?.length ? allowFrom : undefined,
    };
  }

  let access =
    params.options?.deferDeviceLinkToClient && !forceAllowFrom
      ? await promptWhatsAppLinkedPhone()
      : await promptWhatsAppDmAccess({ ...accessPrompt, forceAllowFrom });
  if (access.selfChatMode) {
    const needsOwner = !access.allowFrom?.length && hasInheritedSenders();
    if (needsOwner || account.allowFrom?.some(isWildcardSender)) {
      checkDefaultAccess({ dmPolicy: access.dmPolicy, changesSenders: true });
    }
    if (needsOwner) {
      access = await promptWhatsAppDmAccess({ ...accessPrompt, forceAllowFrom: true });
    }
  } else if ("allowFrom" in access && access.allowFrom === undefined) {
    checkDefaultAccess({
      dmPolicy: access.dmPolicy,
      changesSenders: Boolean(account.allowFrom?.length),
    });
    if (hasInheritedSenders()) {
      access.allowFrom = [];
    }
  }
  if (!params.options?.deferDeviceLinkToClient) {
    await promptDeviceLink();
  }
  const patch =
    accountKey !== undefined && !isDefault
      ? { ...access, enabled: cfg.channels?.whatsapp?.accounts?.[accountKey]?.enabled ?? true }
      : access;
  return { cfg: mergeWhatsAppConfig(cfg, accountKey, patch) };
}
