import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRecord } from "../../../config/legacy.shared.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { isBlockedObjectKey } from "../../../infra/prototype-keys.js";
import { normalizeAccountId } from "../../../routing/account-id.js";

function hasEnvironmentValue(name: "QQBOT_APP_ID" | "QQBOT_CLIENT_SECRET"): boolean {
  return Boolean(process.env[name]?.trim());
}

export function shouldCreateEnvironmentOnlyQQBotConfig(raw: Record<string, unknown>): boolean {
  const channels = getRecord(raw.channels);
  return Boolean(
    (raw.channels === undefined || channels) &&
    !getRecord(channels?.qqbot) &&
    hasEnvironmentValue("QQBOT_APP_ID") &&
    hasEnvironmentValue("QQBOT_CLIENT_SECRET"),
  );
}

export function listQQBotConfigEntries(qqbot: Record<string, unknown>) {
  const rootSnapshot = structuredClone(qqbot);
  const entries: Array<{
    entry: Record<string, unknown>;
    path: string;
    aliasSuffix?: string;
    inheritedEntry?: Record<string, unknown>;
  }> = [{ entry: qqbot, path: "channels.qqbot" }];
  const accounts = getRecord(qqbot.accounts);
  if (!accounts) {
    return entries;
  }
  for (const [accountId, accountValue] of Object.entries(accounts)) {
    const account = getRecord(accountValue);
    if (account) {
      entries.push({
        entry: account,
        path: `channels.qqbot.accounts.${accountId}`,
        aliasSuffix: accountId,
        inheritedEntry: accountId === "default" ? rootSnapshot : undefined,
      });
    }
  }
  return entries;
}

export function resolveNamedQQBotDefaultAccount(config: unknown): string | undefined {
  const qqbot = getRecord(getRecord(getRecord(config)?.channels)?.qqbot);
  const accountId = normalizeOptionalString(qqbot?.defaultAccount)?.toLowerCase();
  const account = accountId ? getRecord(getRecord(qqbot?.accounts)?.[accountId]) : undefined;
  return accountId !== "default" && account?.appId ? accountId : undefined;
}

export function namesQQBot(channel: string | undefined, to: string): boolean {
  return channel === "qqbot" || ((channel ?? "last") === "last" && /^\s*qqbot:/iu.test(to));
}

export function listUnnamedQQBotCronDefaults(cfg: OpenClawConfig): string[] {
  const cron = getRecord(cfg.cron);
  const scopes = ["agents", "creators"].flatMap((group) =>
    Object.entries(getRecord(cron?.[group]) ?? {}).map(
      ([id, value]) => [`cron.${group}.${id}`, value] as const,
    ),
  );
  return [["cron", cron] as const, ...scopes].flatMap(([path, scope]) =>
    ["delivery", "failureAlert"].flatMap((field) => {
      const route = getRecord(getRecord(scope)?.[field]);
      const to = normalizeOptionalString(route?.to);
      const unnamed =
        to &&
        namesQQBot(normalizeOptionalString(route?.channel), to) &&
        route?.mode !== "webhook" &&
        !route?.accountId;
      return unnamed ? [`${path}.${field}`] : [];
    }),
  );
}

function parkDisabledMainBot(
  qqbot: Record<string, unknown>,
  accounts: Record<string, unknown>,
  changes: string[],
): string | undefined {
  if (
    !qqbot.appId &&
    !Object.hasOwn(qqbot, "clientSecret") &&
    !Object.hasOwn(qqbot, "clientSecretFile")
  ) {
    return undefined;
  }
  const usedIds = new Set(Object.keys(accounts).map((id) => normalizeAccountId(id)));
  let accountId = "main-bot";
  for (let suffix = 2; usedIds.has(accountId); suffix += 1) {
    accountId = `main-bot-${suffix}`;
  }
  const { accounts: _accounts, defaultAccount: _defaultAccount, ...settings } = qqbot;
  if (settings.appId && !settings.clientSecret && !settings.clientSecretFile) {
    settings.clientSecret = { source: "env", provider: "default", id: "QQBOT_CLIENT_SECRET" };
  }
  accounts[accountId] = { ...structuredClone(settings), enabled: false };
  delete qqbot.appId;
  delete qqbot.clientSecret;
  delete qqbot.clientSecretFile;
  changes.push(
    `Moved the main bot, which is off, to channels.qqbot.accounts.${accountId}. In QQBot 2, turning off the main bot would turn off the other accounts too. To use it again, set enabled to true there.`,
  );
  return accountId;
}

export function migrateDefaultAccount(
  qqbot: Record<string, unknown>,
  changes: string[],
): string | undefined {
  let movedAccountId: string | undefined;
  const accounts = getRecord(qqbot.accounts);
  const configuredDefaultAccount =
    typeof qqbot.defaultAccount === "string" ? qqbot.defaultAccount.trim() : "";
  const selectedAccountId = configuredDefaultAccount.toLowerCase();
  const defaultAccount = getRecord(accounts?.default);
  if (accounts && defaultAccount) {
    for (const [key, value] of Object.entries(defaultAccount)) {
      if (key !== "accounts" && key !== "enabled" && !isBlockedObjectKey(key)) {
        qqbot[key] = value;
      }
    }
    delete accounts.default;
    const hasNamedAccounts = Object.keys(accounts).length > 0;
    if (!hasNamedAccounts) {
      delete qqbot.accounts;
    }
    if (defaultAccount.enabled === false && hasNamedAccounts) {
      movedAccountId = parkDisabledMainBot(qqbot, accounts, changes);
    } else if (defaultAccount.enabled !== undefined && qqbot.enabled !== false) {
      qqbot.enabled = defaultAccount.enabled;
    }
    changes.push(
      "Moved channels.qqbot.accounts.default overrides to channels.qqbot for Tencent QQBot 2.0 default-account resolution.",
    );
  }
  if (!Object.hasOwn(qqbot, "defaultAccount")) {
    return movedAccountId;
  }
  delete qqbot.defaultAccount;
  if (!selectedAccountId || selectedAccountId === "default") {
    if (!defaultAccount) {
      changes.push(
        "Removed channels.qqbot.defaultAccount=default because Tencent QQBot 2.0 selects the root account directly.",
      );
    }
    return movedAccountId;
  }
  const selectedAccount = getRecord(accounts?.[selectedAccountId]);
  if (!selectedAccount) {
    changes.push(
      `Removed invalid channels.qqbot.defaultAccount=${configuredDefaultAccount}; the bundled plugin already fell back to its normal account selection order.`,
    );
    return movedAccountId;
  }
  if (!qqbot.appId) {
    const reorderedAccounts: Record<string, unknown> = {
      [selectedAccountId]: selectedAccount,
    };
    for (const [accountId, account] of Object.entries(accounts ?? {})) {
      if (accountId !== selectedAccountId && !isBlockedObjectKey(accountId)) {
        reorderedAccounts[accountId] = account;
      }
    }
    if (Object.keys(reorderedAccounts)[0] === selectedAccountId) {
      qqbot.accounts = reorderedAccounts;
      changes.push(
        `Moved channels.qqbot.accounts.${selectedAccountId} to the first account position and removed defaultAccount so Tencent QQBot 2.0 preserves the selected named default.`,
      );
      return movedAccountId;
    }
  }
  changes.push(
    `Removed channels.qqbot.defaultAccount=${configuredDefaultAccount} because QQBot 2 has no such setting. Messages that don't say which bot to use now go through ${qqbot.appId ? "the main bot" : `"${Object.keys(accounts ?? {})[0]}"`}. To send one through "${selectedAccountId}", add --account ${selectedAccountId} to the command, or set delivery.accountId to "${selectedAccountId}" in an automation.`,
  );
  return movedAccountId;
}

function normalizeProviderAliasSegment(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "account";
}

function isMatchingFileProvider(value: unknown, filePath: string): boolean {
  const provider = getRecord(value);
  return Boolean(
    provider &&
    provider.source === "file" &&
    provider.path === filePath &&
    provider.mode === "singleValue",
  );
}

function allocateFileProviderAlias(params: {
  raw: Record<string, unknown>;
  filePath: string;
  aliasSuffix?: string;
}): string | undefined {
  let providers = params.raw;
  for (const key of ["secrets", "providers"]) {
    let child = getRecord(providers[key]);
    if (!child) {
      if (providers[key] !== undefined) {
        return undefined;
      }
      child = {};
      providers[key] = child;
    }
    providers = child;
  }
  const suffix = params.aliasSuffix ? `-${normalizeProviderAliasSegment(params.aliasSuffix)}` : "";
  const base = `qqbot${suffix}-client-secret`.slice(0, 60).replace(/-+$/g, "");
  for (let index = 1; index <= 999; index += 1) {
    const alias = index === 1 ? base : `${base.slice(0, 60 - String(index).length)}-${index}`;
    const existing = providers[alias];
    if (existing === undefined) {
      providers[alias] = {
        source: "file",
        path: params.filePath,
        mode: "singleValue",
      };
      return alias;
    }
    if (isMatchingFileProvider(existing, params.filePath)) {
      return alias;
    }
  }
  return undefined;
}

export function migrateClientSecretFile(
  params: ReturnType<typeof listQQBotConfigEntries>[number] & {
    raw: Record<string, unknown>;
    changes: string[];
  },
): void {
  if (!Object.hasOwn(params.entry, "clientSecretFile")) {
    return;
  }
  const filePath =
    typeof params.entry.clientSecretFile === "string" ? params.entry.clientSecretFile.trim() : "";
  const { clientSecret } = params.entry;
  const isBlank = typeof clientSecret === "string" && !clientSecret.trim();
  if (clientSecret !== undefined && !(isBlank && filePath)) {
    delete params.entry.clientSecretFile;
    params.changes.push(
      `Removed ${params.path}.clientSecretFile (${params.path}.clientSecret already set).`,
    );
    return;
  }
  if (!filePath) {
    delete params.entry.clientSecretFile;
    params.changes.push(`Removed ${params.path}.clientSecretFile because it was empty.`);
    return;
  }
  const provider = allocateFileProviderAlias({
    raw: params.raw,
    filePath,
    aliasSuffix: params.aliasSuffix,
  });
  if (!provider) {
    params.entry.enabled = false;
    params.changes.push(
      `Disabled ${params.path} because its clientSecretFile could not be migrated while secrets.providers has an incompatible shape.`,
    );
    return;
  }
  params.entry.clientSecret = { source: "file", provider, id: "value" };
  delete params.entry.clientSecretFile;
  params.changes.push(
    `Moved ${params.path}.clientSecretFile → ${params.path}.clientSecret using file provider ${provider}.`,
  );
}
