import { isDeepStrictEqual } from "node:util";
import {
  DEFAULT_ACCOUNT_ID,
  createSetupTranslator,
  type ChannelSetupWizard,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/setup";
import { formatCliCommand, formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import { resolveMergedWhatsAppAccountConfig } from "./account-config.js";
import { resolveWhatsAppAccount } from "./accounts.js";
import { hasWebCredsSync } from "./creds-files.js";
import { resolveWhatsAppInboundPolicy } from "./inbound-policy.js";
import {
  normalizeWhatsAppAllowFromEntries,
  normalizeWhatsAppAllowFromEntry,
  resolveWhatsAppCommandOwnerKey,
} from "./normalize-target.js";
import {
  isDefaultWhatsAppAccountKey,
  mergeWhatsAppConfig,
  resolveWhatsAppAccountWriteKey,
} from "./setup-core.js";
import {
  clearWhatsAppDmSenders,
  isWildcardSender,
  promptWhatsAppDmAccess,
  resolveWhatsAppPersonalAccess,
  type WhatsAppDmAccess,
} from "./setup-dm-access.js";

const t = createSetupTranslator();

type SetupPrompter = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["prompter"];
type SetupRuntime = Parameters<NonNullable<ChannelSetupWizard["finalize"]>>[0]["runtime"];

function senderKey(entry: string) {
  return resolveWhatsAppCommandOwnerKey(entry) ?? entry.trim();
}

function senderSet(entries: string[] = []) {
  if (entries.some(isWildcardSender)) {
    return new Set(["*"]);
  }
  return new Set(entries.map(senderKey));
}

function sharedSenders(current: string[], inherited: string[]) {
  if (current.some(isWildcardSender)) {
    return inherited;
  }
  const fallback = senderSet(inherited);
  return fallback.has("*") ? current : current.filter((sender) => fallback.has(senderKey(sender)));
}

function resolveAccountAccess(cfg: OpenClawConfig, accountId: string) {
  const { account, dmPolicy, configuredAllowFrom, groupAllowFrom } = resolveWhatsAppInboundPolicy({
    cfg,
    accountId,
  });
  const groupPolicy = account.groupPolicy ?? "allowlist";
  const groupCommandSenders =
    groupPolicy === "open" ? [...groupAllowFrom, ...configuredAllowFrom] : groupAllowFrom;
  return {
    dmPolicy,
    dmSenders: dmPolicy === "disabled" ? undefined : senderSet(configuredAllowFrom),
    groupSenders: groupPolicy === "disabled" ? undefined : senderSet(groupCommandSenders),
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

  function resolveInheritedSenders(): string[] {
    if (accountKey === undefined) {
      return [];
    }
    const inherited = isDefault
      ? cfg.channels?.whatsapp
      : resolveMergedWhatsAppAccountConfig({ cfg, accountId: DEFAULT_ACCOUNT_ID });
    return inherited?.allowFrom ?? [];
  }

  function checkDefaultAccess(next: OpenClawConfig) {
    const dependents = Object.keys(cfg.channels?.whatsapp?.accounts ?? {}).filter(
      (key) =>
        !isDefaultWhatsAppAccountKey(key) &&
        !isDeepStrictEqual(resolveAccountAccess(cfg, key), resolveAccountAccess(next, key)),
    );
    if (dependents.length) {
      throw new Error(
        `Cannot save WhatsApp setup. Changing Default would also change access for ${dependents.join(", ")}. Set their inherited allowFrom, groupAllowFrom or dmPolicy explicitly first.`,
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
    return resolveWhatsAppPersonalAccess(account);
  }

  let access =
    params.options?.deferDeviceLinkToClient && !forceAllowFrom
      ? await promptWhatsAppLinkedPhone()
      : await promptWhatsAppDmAccess({ ...accessPrompt, forceAllowFrom });
  const wasDisabled = access.selfChatMode && account.dmPolicy === "disabled";
  const removesWildcard = access.selfChatMode && account.allowFrom?.some(isWildcardSender);
  const inherited = resolveInheritedSenders();
  const needsOwner =
    access.selfChatMode && !access.allowFrom?.length && (wasDisabled || inherited.length > 0);
  const unset = !access.selfChatMode && "allowFrom" in access && access.allowFrom === undefined;
  const { allowFrom: current = [], groupAllowFrom } = account;
  const openGroups = account.groupPolicy === "open";
  const preserve = unset && openGroups ? sharedSenders(current, inherited) : current;

  function applyAccess(proposed: WhatsAppDmAccess) {
    const patch =
      accountKey !== undefined && !isDefault
        ? { ...proposed, enabled: cfg.channels?.whatsapp?.accounts?.[accountKey]?.enabled ?? true }
        : { ...proposed };
    if ((wasDisabled || unset) && openGroups && groupAllowFrom?.length) {
      const retained = senderSet([...groupAllowFrom, ...(proposed.allowFrom ?? [])]);
      const missing: string[] = [];
      for (const sender of preserve) {
        const key = senderKey(sender);
        if (!retained.has("*") && !retained.has(key)) {
          missing.push(sender);
          retained.add(key);
        }
      }
      if (missing.length) {
        patch.groupAllowFrom = [...groupAllowFrom, ...missing];
      }
    }
    return mergeWhatsAppConfig(cfg, accountKey, patch);
  }

  if (needsOwner) {
    if (isDefault && removesWildcard) {
      checkDefaultAccess(applyAccess({ ...access, allowFrom: [] }));
    }
    access = await promptWhatsAppDmAccess({ ...accessPrompt, forceAllowFrom: true });
  } else if (unset && inherited.length > 0) {
    access = { ...access, ...clearWhatsAppDmSenders({ allowFrom: preserve, groupAllowFrom }) };
  }
  const next = applyAccess(access);
  if (isDefault && (wasDisabled || removesWildcard || needsOwner || unset)) {
    checkDefaultAccess(next);
  }
  if (!params.options?.deferDeviceLinkToClient) {
    await promptDeviceLink();
  }
  return { cfg: next };
}
