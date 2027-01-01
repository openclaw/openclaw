import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  resolveAccountKey,
  resolveChannelAccountKey,
  type ChannelAccountKeyPolicy,
} from "../../routing/account-lookup.js";
import { DEFAULT_ACCOUNT_ID } from "../../routing/session-key.js";

type ChannelSection = {
  accounts?: Record<string, Record<string, unknown>>;
  enabled?: boolean;
};

export function writeChannelSection(
  cfg: OpenClawConfig,
  channelKey: string,
  section: Record<string, unknown> | undefined,
): OpenClawConfig {
  if (section !== undefined) {
    return { ...cfg, channels: { ...cfg.channels, [channelKey]: section } };
  }
  const channels = { ...cfg.channels };
  delete channels[channelKey];
  const next = { ...cfg };
  if (Object.keys(channels).length > 0) {
    next.channels = channels;
  } else {
    delete next.channels;
  }
  return next;
}

export function setTopLevelChannelEnabledInConfigSection(params: {
  cfg: OpenClawConfig;
  sectionKey: string;
  enabled: boolean;
}): OpenClawConfig {
  return writeChannelSection(params.cfg, params.sectionKey, {
    ...params.cfg.channels?.[params.sectionKey],
    enabled: params.enabled,
  });
}

export function clearTopLevelChannelConfigFields(params: {
  cfg: OpenClawConfig;
  sectionKey: string;
  clearBaseFields: string[];
}): OpenClawConfig {
  const section = params.cfg.channels?.[params.sectionKey];
  if (!section) {
    return params.cfg;
  }
  const nextSection = { ...section };
  for (const field of params.clearBaseFields) {
    delete nextSection[field];
  }
  return writeChannelSection(params.cfg, params.sectionKey, nextSection);
}

function isConfiguredSecretValue(value: unknown): boolean {
  if (typeof value === "string") {
    return value.trim().length > 0;
  }
  return Boolean(value);
}

export function setAccountEnabledInConfigSection(params: {
  cfg: OpenClawConfig;
  sectionKey: string;
  accountId: string;
  accountKeyPolicy?: ChannelAccountKeyPolicy;
  enabled: boolean;
  allowTopLevel?: boolean;
}): OpenClawConfig {
  const accountId = params.accountId || DEFAULT_ACCOUNT_ID;
  const channels = params.cfg.channels as Record<string, unknown> | undefined;
  const base = channels?.[params.sectionKey] as ChannelSection | undefined;
  const storedAccountKey = resolveChannelAccountKey(
    base?.accounts,
    accountId,
    params.sectionKey,
    (id) => id,
    params.accountKeyPolicy,
    { allowMissing: true },
  );
  const hasAccounts = Boolean(base?.accounts);
  if (params.allowTopLevel && storedAccountKey === DEFAULT_ACCOUNT_ID && !hasAccounts) {
    return setTopLevelChannelEnabledInConfigSection(params);
  }

  const baseAccounts = base?.accounts ?? {};
  const existing = baseAccounts[storedAccountKey] ?? {};
  return writeChannelSection(params.cfg, params.sectionKey, {
    ...base,
    accounts: {
      ...baseAccounts,
      [storedAccountKey]: { ...existing, enabled: params.enabled },
    },
  });
}

export function deleteAccountFromConfigSection(params: {
  cfg: OpenClawConfig;
  sectionKey: string;
  accountId: string;
  accountKeyPolicy?: ChannelAccountKeyPolicy;
  clearBaseFields?: string[];
}): OpenClawConfig {
  const accountId = params.accountId || DEFAULT_ACCOUNT_ID;
  const channels = params.cfg.channels as Record<string, unknown> | undefined;
  const base = channels?.[params.sectionKey] as ChannelSection | undefined;
  const resolveStoredKey = (accounts: ChannelSection["accounts"]) =>
    resolveChannelAccountKey(
      accounts,
      accountId,
      params.sectionKey,
      (id) => id,
      params.accountKeyPolicy,
    );
  const storedAccountKey = resolveStoredKey(base?.accounts);
  if (!base) {
    return params.cfg;
  }

  const accounts = base.accounts && typeof base.accounts === "object" ? { ...base.accounts } : {};
  if (accountId === DEFAULT_ACCOUNT_ID && Object.keys(accounts).length === 0) {
    return writeChannelSection(params.cfg, params.sectionKey, undefined);
  }

  if (storedAccountKey !== undefined) {
    delete accounts[storedAccountKey];
    const remainingKey = resolveStoredKey(accounts);
    if (remainingKey !== undefined) {
      throw new Error(
        `Cannot delete account "${accountId}": stored keys "${storedAccountKey}" and "${remainingKey}" resolve to the same account. Resolve the collision before deleting.`,
      );
    }
  }
  const baseRecord = { ...(base as Record<string, unknown>) };
  if (accountId === DEFAULT_ACCOUNT_ID) {
    for (const field of params.clearBaseFields ?? []) {
      if (field in baseRecord) {
        baseRecord[field] = undefined;
      }
    }
  }
  return writeChannelSection(params.cfg, params.sectionKey, {
    ...baseRecord,
    accounts: Object.keys(accounts).length ? accounts : undefined,
  });
}

export function clearAccountEntryFields<TAccountEntry extends object>(params: {
  accounts?: Record<string, TAccountEntry>;
  channelId?: string;
  accountId: string;
  accountKeyPolicy?: ChannelAccountKeyPolicy;
  fields: string[];
  isValueSet?: (value: unknown) => boolean;
  markClearedOnFieldPresence?: boolean;
}): {
  nextAccounts?: Record<string, TAccountEntry>;
  changed: boolean;
  cleared: boolean;
} {
  const accountId = params.accountId || DEFAULT_ACCOUNT_ID;
  const accountKey = params.channelId
    ? resolveChannelAccountKey(
        params.accounts,
        accountId,
        params.channelId,
        (id) => id,
        params.accountKeyPolicy,
      )
    : resolveAccountKey(params.accounts, accountId, (id) => id, params.accountKeyPolicy);
  const baseAccounts =
    params.accounts && typeof params.accounts === "object" ? { ...params.accounts } : undefined;
  if (!baseAccounts || accountKey === undefined) {
    return { nextAccounts: baseAccounts, changed: false, cleared: false };
  }

  const entry = baseAccounts[accountKey];
  if (!entry || typeof entry !== "object") {
    return { nextAccounts: baseAccounts, changed: false, cleared: false };
  }

  const nextEntry = { ...(entry as Record<string, unknown>) };
  const hasAnyField = params.fields.some((field) => field in nextEntry);
  if (!hasAnyField) {
    return { nextAccounts: baseAccounts, changed: false, cleared: false };
  }

  const isValueSet = params.isValueSet ?? isConfiguredSecretValue;
  let cleared = Boolean(params.markClearedOnFieldPresence);
  for (const field of params.fields) {
    if (!(field in nextEntry)) {
      continue;
    }
    if (isValueSet(nextEntry[field])) {
      cleared = true;
    }
    delete nextEntry[field];
  }

  if (Object.keys(nextEntry).length === 0) {
    delete baseAccounts[accountKey];
  } else {
    baseAccounts[accountKey] = nextEntry as TAccountEntry;
  }

  const nextAccounts = Object.keys(baseAccounts).length > 0 ? baseAccounts : undefined;
  return {
    nextAccounts,
    changed: true,
    cleared,
  };
}

export function clearAccountFieldsFromConfigSection(params: {
  cfg: OpenClawConfig;
  sectionKey: string;
  accountId: string;
  accountKeyPolicy?: ChannelAccountKeyPolicy;
  fields: string[];
  markClearedOnFieldPresence?: boolean;
}): { nextConfig: OpenClawConfig; changed: boolean; cleared: boolean } {
  // SAFETY: Channel sections are config objects; the account helper checks nested entries.
  const section = params.cfg.channels?.[params.sectionKey] as
    | (ChannelSection & Record<string, unknown>)
    | undefined;
  const nextSection = { ...section };
  const clearedRoot =
    params.accountId === DEFAULT_ACCOUNT_ID &&
    params.fields.some((field) => Boolean(nextSection[field]));
  if (clearedRoot) {
    for (const field of params.fields) {
      delete nextSection[field];
    }
  }
  const accountCleanup = clearAccountEntryFields({
    accounts: nextSection.accounts,
    channelId: params.sectionKey,
    accountKeyPolicy: params.accountKeyPolicy,
    accountId: params.accountId,
    fields: params.fields,
    markClearedOnFieldPresence: params.markClearedOnFieldPresence,
  });
  if (!clearedRoot && !accountCleanup.changed) {
    return { nextConfig: params.cfg, changed: false, cleared: false };
  }
  if (accountCleanup.changed) {
    if (accountCleanup.nextAccounts) {
      nextSection.accounts = accountCleanup.nextAccounts;
    } else {
      delete nextSection.accounts;
    }
  }
  const nextConfig = writeChannelSection(
    params.cfg,
    params.sectionKey,
    Object.keys(nextSection).length > 0 ? nextSection : undefined,
  );
  return { nextConfig, changed: true, cleared: clearedRoot || accountCleanup.cleared };
}
