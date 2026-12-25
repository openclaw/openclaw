import { parseAllowFromEntries } from "openclaw/plugin-sdk/allow-from";
import {
  createSetupTranslator,
  type DmPolicy,
  type WizardPrompter,
  type WizardSelectParams,
} from "openclaw/plugin-sdk/setup";
import { formatDocsLink } from "openclaw/plugin-sdk/setup-tools";
import type { ResolvedWhatsAppAccount } from "./accounts.js";
import {
  normalizeWhatsAppAllowFromEntries,
  normalizeWhatsAppAllowFromEntry,
} from "./normalize-target.js";

const t = createSetupTranslator();

type WhatsAppSenderConfig = Pick<
  ResolvedWhatsAppAccount,
  "dmPolicy" | "allowFrom" | "groupAllowFrom"
>;

export type WhatsAppDmAccess = {
  selfChatMode: boolean;
  dmPolicy: DmPolicy;
  allowFrom?: string[];
  groupAllowFrom?: string[];
};

function trimPromptText(value: string | null | undefined): string {
  return value?.trim() ?? "";
}

export function isWildcardSender(entry: string): boolean {
  return entry.trim() === "*";
}

export function clearWhatsAppDmSenders(account: WhatsAppSenderConfig) {
  if (account.allowFrom?.length && !account.groupAllowFrom?.length) {
    return { allowFrom: [], groupAllowFrom: account.allowFrom };
  }
  return { allowFrom: [] };
}

export function resolveWhatsAppPersonalAccess(account: WhatsAppSenderConfig): WhatsAppDmAccess {
  const access: WhatsAppDmAccess = { selfChatMode: true, dmPolicy: "allowlist" };
  if (account.dmPolicy === "disabled") {
    return { ...access, ...clearWhatsAppDmSenders(account) };
  }
  const numbers = account.allowFrom?.filter((entry) => !isWildcardSender(entry));
  return { ...access, allowFrom: numbers?.length ? numbers : undefined };
}

function normalizeOwnerNumber(value: string): string | null {
  return isWildcardSender(value) ? null : normalizeWhatsAppAllowFromEntry(value);
}

function parseWhatsAppAllowFromEntries(raw: string) {
  return parseAllowFromEntries(raw, (entry) => {
    const value = normalizeWhatsAppAllowFromEntry(entry);
    return value ? { value } : { error: `Invalid number: ${entry}` };
  });
}

export async function promptWhatsAppDmAccess(params: {
  account: WhatsAppSenderConfig;
  configPathPrefix: string;
  forceAllowFrom: boolean;
  prompter: WizardPrompter;
}): Promise<WhatsAppDmAccess> {
  const { account, configPathPrefix, forceAllowFrom, prompter } = params;
  const existingPolicy = account.dmPolicy ?? "pairing";
  const existingAllowFrom = account.allowFrom ?? [];
  const existingLabel = existingAllowFrom.length > 0 ? existingAllowFrom.join(", ") : "unset";
  const policyKey = `${configPathPrefix}.dmPolicy`;
  const allowFromKey = `${configPathPrefix}.allowFrom`;

  async function applyWhatsAppOwnerAllowlist(
    title: string,
    messageLines: string[],
  ): Promise<WhatsAppDmAccess> {
    await prompter.note(t("wizard.whatsapp.ownerNumberNote"), t("wizard.whatsapp.numberTitle"));
    const access = resolveWhatsAppPersonalAccess(account);
    const numbers = access.allowFrom ?? [];
    const entry = await prompter.text({
      message: t("wizard.whatsapp.personalNumberPrompt"),
      placeholder: "+15555550123",
      initialValue: numbers[0],
      validate: (value) => {
        const raw = trimPromptText(value);
        if (!raw) {
          return t("common.required");
        }
        if (!normalizeOwnerNumber(raw)) {
          return `Invalid number: ${raw}`;
        }
        return undefined;
      },
    });

    const normalized = normalizeOwnerNumber(trimPromptText(entry));
    if (!normalized) {
      throw new Error("Invalid WhatsApp owner number (expected E.164 after validation).");
    }
    access.allowFrom = normalizeWhatsAppAllowFromEntries([...numbers, normalized]);
    await prompter.note([...messageLines, `- allowFrom includes ${normalized}`].join("\n"), title);
    return access;
  }

  if (forceAllowFrom) {
    return await applyWhatsAppOwnerAllowlist(t("wizard.whatsapp.allowlistTitle"), [
      t("wizard.whatsapp.allowlistModeEnabled"),
    ]);
  }

  await prompter.note(
    [
      `WhatsApp direct chats are gated by \`${policyKey}\` + \`${allowFromKey}\`.`,
      "- pairing (default): unknown senders get a pairing code; owner approves",
      "- allowlist: unknown senders are blocked",
      '- open: public inbound DMs (requires allowFrom to include "*")',
      "- disabled: ignore WhatsApp DMs",
      "",
      `Current: dmPolicy=${existingPolicy}, allowFrom=${existingLabel}`,
      t("wizard.channels.docs", { link: formatDocsLink("/channels/whatsapp", "whatsapp") }),
    ].join("\n"),
    t("wizard.whatsapp.dmAccessTitle"),
  );

  const phoneMode = await prompter.select({
    message: t("wizard.whatsapp.phoneSetupPrompt"),
    options: [
      { value: "personal", label: t("wizard.whatsapp.personalPhoneLabel") },
      { value: "separate", label: t("wizard.whatsapp.separatePhoneLabel") },
    ],
  });

  if (phoneMode === "personal") {
    return await applyWhatsAppOwnerAllowlist(t("wizard.whatsapp.personalPhoneTitle"), [
      t("wizard.whatsapp.personalPhoneModeEnabled"),
      t("wizard.whatsapp.dmPolicySetAllowlist"),
    ]);
  }

  const policy = await prompter.select<DmPolicy>({
    message: t("wizard.whatsapp.dmPolicyPrompt"),
    options: [
      { value: "pairing", label: t("wizard.channels.dmPolicyPairing") },
      { value: "allowlist", label: t("wizard.whatsapp.dmPolicyAllowlistOnly") },
      { value: "open", label: t("wizard.channels.dmPolicyOpenOption") },
      { value: "disabled", label: t("wizard.whatsapp.dmPolicyDisabled") },
    ],
  });

  const access = { selfChatMode: false, dmPolicy: policy };
  if (policy === "open") {
    const allowFrom = normalizeWhatsAppAllowFromEntries(["*", ...existingAllowFrom]);
    return { ...access, allowFrom };
  }
  if (policy === "disabled") {
    return access;
  }

  const allowFromOptions: WizardSelectParams<"keep" | "unset" | "list">["options"] = [];
  if (existingAllowFrom.length > 0) {
    allowFromOptions.push({ value: "keep", label: t("wizard.whatsapp.keepCurrentAllowFrom") });
  }
  const pairing = policy === "pairing";
  if (pairing) {
    allowFromOptions.push({
      value: "unset",
      label: t(
        existingAllowFrom.length > 0
          ? "wizard.whatsapp.unsetAllowFromPairing"
          : "wizard.whatsapp.unsetAllowFromDefault",
      ),
    });
  }
  allowFromOptions.push({ value: "list", label: t("wizard.whatsapp.setAllowFromNumbers") });

  const mode =
    allowFromOptions.length === 1
      ? "list"
      : await prompter.select({
          message: t(
            pairing ? "wizard.whatsapp.allowFromPrompt" : "wizard.whatsapp.allowlistTitle",
          ),
          options: allowFromOptions,
        });

  if (mode === "keep") {
    return access;
  }
  if (mode === "unset") {
    return { ...access, allowFrom: undefined };
  }

  const allowRaw = await prompter.text({
    message: t("wizard.whatsapp.allowedSenderNumbers"),
    placeholder: "+15555550123, +447700900123",
    validate: (value) => {
      const { entries, error } = parseWhatsAppAllowFromEntries(trimPromptText(value));
      return error ?? (entries.length === 0 ? t("common.required") : undefined);
    },
  });

  const { entries, error } = parseWhatsAppAllowFromEntries(trimPromptText(allowRaw));
  if (error) {
    throw new Error(error);
  }
  if (entries.length === 0) {
    throw new Error("Invalid WhatsApp allowFrom list (expected at least one E.164 number).");
  }
  return { ...access, allowFrom: entries };
}
