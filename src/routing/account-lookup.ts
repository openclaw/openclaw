import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { BUNDLED_CANONICAL_ACCOUNT_KEY_CHANNELS } from "../channels/bundled-channel-ids.generated.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { snapshotReaderSlot } from "../plugins/plugin-metadata-snapshot-readers.js";
import {
  normalizeAccountId as normalizeRoutingAccountId,
  normalizeOptionalAccountId,
} from "./account-id.js";

export type ChannelAccountKeyPolicy = {
  canonicalAliasesRequireOwnField: string;
};

export type ChannelAccountKeyPolicyInput =
  | (ChannelAccountKeyPolicy & { canonicalAliases?: never })
  | { canonicalAliases: "always"; canonicalAliasesRequireOwnField?: never };

function hasOwnAliasField(value: unknown, field: string): boolean {
  const entry = asOptionalRecord(value);
  return Boolean(entry && Object.hasOwn(entry, field) && normalizeOptionalString(entry[field]));
}

export function resolveChannelAccountKeyPolicy(
  channelId: string,
): ChannelAccountKeyPolicyInput | undefined {
  const snapshot = snapshotReaderSlot.getCurrentPluginMetadataSnapshot?.({
    allowScopedSnapshot: true,
    allowWorkspaceScopedSnapshot: true,
  });
  const declared = snapshot?.owners.channelAccountKeyPolicies?.get(channelId);
  if (declared) {
    return declared;
  }
  const canonical = snapshot
    ? snapshot.owners.enabledCanonicalAccountKeyChannels?.has(channelId)
    : BUNDLED_CANONICAL_ACCOUNT_KEY_CHANNELS.includes(channelId);
  return canonical ? { canonicalAliases: "always" } : undefined;
}

export function resolveChannelAccountKey<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
  channelId: string,
  normalizeAccountId: ((accountId: string) => string) | undefined,
  accountKeyPolicy: ChannelAccountKeyPolicyInput | undefined,
  options: { allowMissing: true },
): string;
export function resolveChannelAccountKey<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
  channelId: string,
  normalizeAccountId?: (accountId: string) => string,
  accountKeyPolicy?: ChannelAccountKeyPolicyInput,
  options?: { allowMissing?: boolean },
): string | undefined;
export function resolveChannelAccountKey<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
  channelId: string,
  normalizeAccountId?: (accountId: string) => string,
  accountKeyPolicy?: ChannelAccountKeyPolicyInput,
  options?: { allowMissing?: boolean },
): string | undefined {
  return resolveAccountKey(accounts, accountId, normalizeAccountId, accountKeyPolicy, {
    ...options,
    channelId,
  });
}

export function resolveChannelAccountEntry<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
  channelId: string,
  normalizeAccountId?: (accountId: string) => string,
  accountKeyPolicy?: ChannelAccountKeyPolicyInput,
): T | undefined {
  const key = resolveChannelAccountKey(
    accounts,
    accountId,
    channelId,
    normalizeAccountId,
    accountKeyPolicy,
  );
  return key === undefined ? undefined : accounts?.[key];
}

export function resolveAccountEntry<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
): T | undefined {
  const key = resolveAccountKey(accounts, accountId);
  return key === undefined ? undefined : accounts?.[key];
}

export function resolveNormalizedAccountEntry<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
  normalizeAccountId: (accountId: string) => string,
  policy?: ChannelAccountKeyPolicyInput,
): T | undefined {
  const key = resolveAccountKey(accounts, accountId, normalizeAccountId, policy);
  return key === undefined ? undefined : accounts?.[key];
}

export function resolveAccountKey<T>(
  accounts: Record<string, T> | undefined,
  accountId: string,
  normalizeAccountId?: (accountId: string) => string,
  policy?: ChannelAccountKeyPolicyInput,
  options?: { allowMissing?: boolean; channelId?: string },
): string | undefined {
  const effectivePolicy =
    policy ?? (options?.channelId ? resolveChannelAccountKeyPolicy(options.channelId) : undefined);
  const requiredField = effectivePolicy?.canonicalAliasesRequireOwnField;
  const canonicalAliases = effectivePolicy?.canonicalAliases === "always" && !normalizeAccountId;
  const normalizer =
    requiredField || canonicalAliases ? normalizeRoutingAccountId : normalizeAccountId;
  const normalize = normalizer ?? normalizeLowercaseStringOrEmpty;
  const entries = accounts && typeof accounts === "object" ? accounts : undefined;
  const validAlias = !canonicalAliases || Boolean(normalizeOptionalAccountId(accountId));
  if (
    options?.allowMissing &&
    (isBlockedObjectKey(normalizeLowercaseStringOrEmpty(accountId)) ||
      isBlockedObjectKey(normalize(accountId)))
  ) {
    throw new Error(`Account id "${accountId}" is reserved. Choose a different account id.`);
  }
  if (!validAlias) {
    if (options?.allowMissing) {
      throw new Error(`Account id "${accountId}" is invalid. Choose a different account id.`);
    }
    return undefined;
  }
  if (canonicalAliases && entries && Object.hasOwn(entries, accountId)) {
    return accountId;
  }
  const targetId = requiredField || canonicalAliases ? normalize(accountId) : accountId;
  if (
    entries &&
    Object.hasOwn(entries, targetId) &&
    (!normalizer || !isBlockedObjectKey(targetId))
  ) {
    return targetId;
  }
  const missingKey = options?.allowMissing ? targetId : undefined;
  if (!entries) {
    return missingKey;
  }
  const normalized = normalize(targetId);
  const lowercaseTarget = normalizeLowercaseStringOrEmpty(targetId);
  let canonicalMatch: string | undefined;
  for (const key of Object.keys(entries)) {
    if (normalizer && isBlockedObjectKey(key)) {
      continue;
    }
    if (requiredField !== undefined && normalizeLowercaseStringOrEmpty(key) === lowercaseTarget) {
      return key;
    }
    const candidate = normalize(key);
    if (
      (!normalizer ||
        (Boolean(normalizeOptionalAccountId(key)) && !isBlockedObjectKey(candidate))) &&
      candidate === normalized
    ) {
      if (requiredField === undefined) {
        return key;
      }
      if (canonicalMatch === undefined && hasOwnAliasField(entries[key], requiredField)) {
        canonicalMatch = key;
      }
    }
  }
  return canonicalMatch ?? missingKey;
}
