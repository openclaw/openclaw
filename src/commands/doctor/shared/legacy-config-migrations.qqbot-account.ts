import { getRecord } from "../../../config/legacy.shared.js";
import { isBlockedObjectKey } from "../../../infra/prototype-keys.js";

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

export function migrateDefaultAccount(qqbot: Record<string, unknown>, changes: string[]): void {
  const accounts = getRecord(qqbot.accounts);
  const configuredDefaultAccount =
    typeof qqbot.defaultAccount === "string" ? qqbot.defaultAccount.trim() : "";
  const normalizedDefaultAccount = configuredDefaultAccount.toLowerCase();
  const defaultAccount = getRecord(accounts?.default);
  if (configuredDefaultAccount && normalizedDefaultAccount !== "default") {
    const selectedAccountId = normalizedDefaultAccount;
    const selectedAccount = getRecord(accounts?.[selectedAccountId]);
    if (!selectedAccount) {
      delete qqbot.defaultAccount;
      changes.push(
        `Removed invalid channels.qqbot.defaultAccount=${configuredDefaultAccount}; the bundled plugin already fell back to its normal account selection order.`,
      );
      return;
    }
    if (qqbot.appId || hasEnvironmentValue("QQBOT_APP_ID") || defaultAccount) {
      return;
    }
    const reorderedAccounts: Record<string, unknown> = {
      [selectedAccountId]: selectedAccount,
    };
    for (const [accountId, account] of Object.entries(accounts ?? {})) {
      if (accountId !== selectedAccountId && !isBlockedObjectKey(accountId)) {
        reorderedAccounts[accountId] = account;
      }
    }
    if (Object.keys(reorderedAccounts)[0] !== selectedAccountId) {
      return;
    }
    qqbot.accounts = reorderedAccounts;
    delete qqbot.defaultAccount;
    changes.push(
      `Moved channels.qqbot.accounts.${selectedAccountId} to the first account position and removed defaultAccount so Tencent QQBot 2.0 preserves the selected named default.`,
    );
    return;
  }
  if (!accounts || !defaultAccount) {
    if (Object.hasOwn(qqbot, "defaultAccount")) {
      delete qqbot.defaultAccount;
      changes.push(
        "Removed channels.qqbot.defaultAccount=default because Tencent QQBot 2.0 selects the root account directly.",
      );
    }
    return;
  }
  const stopped = Object.entries(accounts).flatMap(([id, value]) => {
    const account = getRecord(value);
    return id !== "default" && account?.appId && account.enabled !== false ? [id] : [];
  });
  const stopsOthers =
    stopped.length > 0 && defaultAccount.enabled === false && qqbot.enabled !== false;
  for (const [key, value] of Object.entries(defaultAccount)) {
    if (key !== "accounts" && !isBlockedObjectKey(key)) {
      qqbot[key] = value;
    }
  }
  delete accounts.default;
  if (Object.keys(accounts).length === 0) {
    delete qqbot.accounts;
  }
  delete qqbot.defaultAccount;
  changes.push(
    "Moved channels.qqbot.accounts.default overrides to channels.qqbot for Tencent QQBot 2.0 default-account resolution.",
  );
  if (stopsOthers) {
    changes.push(
      `QQBot account${stopped.length > 1 ? "s" : ""} ${stopped.join(", ")} ${stopped.length > 1 ? "are" : "is"} now off too, because turning off the main account turns off the whole channel in Tencent QQBot 2.0. To run ${stopped.length > 1 ? "them" : "it"} without the main account: 1. If QQBOT_APP_ID is set for the Gateway, remove it; otherwise the main account can start again. 2. Save channels.qqbot.appId and channels.qqbot.clientSecret somewhere safe, then remove both from the config. 3. Set channels.qqbot.enabled to true and restart the Gateway.`,
    );
  }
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
  if (params.entry.clientSecret !== undefined) {
    delete params.entry.clientSecretFile;
    params.changes.push(
      `Removed ${params.path}.clientSecretFile (${params.path}.clientSecret already set).`,
    );
    return;
  }
  const filePath =
    typeof params.entry.clientSecretFile === "string" ? params.entry.clientSecretFile.trim() : "";
  if (!filePath) {
    params.entry.enabled = false;
    delete params.entry.clientSecretFile;
    params.changes.push(
      `Removed invalid ${params.path}.clientSecretFile and disabled this QQBot account.`,
    );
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
