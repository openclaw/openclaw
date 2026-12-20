import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  type ChannelDmAllowFromMode,
  resolveChannelDmAccess,
  resolveChannelDmAllowFrom,
  resolveChannelDmPolicy,
} from "../channels/plugins/dm-access.js";
import {
  type JsonSchemaValidationError,
  validateJsonSchemaValue,
} from "../plugins/schema-validator.js";
import { DEFAULT_ACCOUNT_ID } from "../routing/account-id.js";
import { resolveAccountKey } from "../routing/account-lookup.js";
import { isRecord } from "../utils.js";
import { GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA } from "./bundled-channel-config-metadata.generated.js";
import type { ChannelDmPolicyMetadata } from "./channel-config-metadata.js";
import type { ConfigValidationIssue, OpenClawConfig } from "./types.js";
import { mapJsonSchemaIssueToConfigIssue } from "./validation-issues.js";
import { evaluateDmPolicyAllowFromDependency } from "./zod-schema.core.js";

const configurableBundledChannels = GENERATED_BUNDLED_CHANNEL_CONFIG_METADATA.filter(
  (entry) => entry.configurable !== false,
);
const bundledChannelsById = new Map(
  configurableBundledChannels.map((entry) => [entry.channelId, entry]),
);

export const bundledChannelIds = Object.freeze(
  configurableBundledChannels
    .map((entry) => normalizeLowercaseStringOrEmpty(entry.channelId))
    .filter((channelId) => channelId.length > 0),
);

const DM_POLICY_PSEUDO_CHANNEL_KEYS = new Set(["defaults", "modelByChannel", "tools"]);

function hasDefinedConfigValue(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined;
}

function hasConfiguredDmAllowFrom(record: Record<string, unknown>): boolean {
  const dm = isRecord(record.dm) ? record.dm : null;
  return (
    hasDefinedConfigValue(record, "allowFrom") ||
    (dm !== null && hasDefinedConfigValue(dm, "allowFrom"))
  );
}

export function hasChannelDmPolicyDependencyWarningCandidates(config: OpenClawConfig): boolean {
  if (!config.channels || !isRecord(config.channels)) {
    return false;
  }
  return Object.entries(config.channels).some(
    ([channelId, channelValue]) =>
      !DM_POLICY_PSEUDO_CHANNEL_KEYS.has(channelId) &&
      isRecord(channelValue) &&
      channelValue.enabled !== false,
  );
}

export function collectChannelDmPolicyDependencyWarnings(
  config: OpenClawConfig,
  options: {
    dmPolicyMetadata?: ReadonlyMap<string, ChannelDmPolicyMetadata>;
  } = {},
): ConfigValidationIssue[] {
  if (!config.channels || !isRecord(config.channels)) {
    return [];
  }
  const warnings: ConfigValidationIssue[] = [];
  for (const [channelId, channelValue] of Object.entries(config.channels)) {
    if (
      DM_POLICY_PSEUDO_CHANNEL_KEYS.has(channelId) ||
      !isRecord(channelValue) ||
      channelValue.enabled === false
    ) {
      continue;
    }
    const metadata = options.dmPolicyMetadata?.get(channelId);
    const mode: ChannelDmAllowFromMode = metadata?.dmAllowFromMode ?? "topOnly";
    const openDmRequiresAllowFromWildcard = metadata?.openDmRequiresAllowFromWildcard !== false;
    const nested = mode === "nestedOnly";
    const policyKey = nested ? "dm.policy" : "dmPolicy";
    const customAllowFromKey = !nested ? metadata?.dmAllowFromKey : undefined;
    const allowFromKey = customAllowFromKey ?? (nested ? "dm.allowFrom" : "allowFrom");
    const policyAlternatives =
      metadata?.dmSupportsPairing === false ? '"allowlist"' : '"pairing"/"allowlist"';
    const accounts = isRecord(channelValue.accounts) ? channelValue.accounts : undefined;
    const defaultKey = metadata?.dmInheritsDefaultAccount
      ? resolveAccountKey(accounts, DEFAULT_ACCOUNT_ID)
      : undefined;
    const shared = defaultKey ? accounts?.[defaultKey] : undefined;
    const hasSharedList = isRecord(shared) && hasConfiguredDmAllowFrom(shared);
    const sharedAccess =
      isRecord(shared) && (hasSharedList || hasDefinedConfigValue(shared, "dmPolicy"))
        ? resolveChannelDmAccess({ account: shared, parent: channelValue, mode })
        : undefined;
    const appendWarning = (account: Record<string, unknown>, accountId?: string) => {
      const defaults =
        accountId !== undefined && accountId !== defaultKey ? sharedAccess : undefined;
      const parent = accountId === undefined ? undefined : channelValue;
      const accountDm = isRecord(account.dm) ? account.dm : undefined;
      const parentDm = parent && isRecord(parent.dm) ? parent.dm : undefined;
      if (nested && (accountDm?.enabled ?? parentDm?.enabled) === false) {
        return;
      }
      const access = {
        account: nested ? { dm: accountDm } : account,
        parent: defaults ?? (nested ? { dm: parentDm } : parent),
        mode,
      };
      const configured = customAllowFromKey ? account[customAllowFromKey] : undefined;
      const allowFrom = resolveChannelDmAllowFrom({
        ...access,
        dmAllowFromKey: customAllowFromKey,
      });
      if (customAllowFromKey && allowFrom === undefined) {
        return;
      }
      const policy = resolveChannelDmPolicy(access);
      const violation = evaluateDmPolicyAllowFromDependency({ policy, allowFrom });
      if (
        violation &&
        (violation !== "open_requires_wildcard" || openDmRequiresAllowFromWildcard)
      ) {
        const channelBase = `channels.${channelId}`;
        const scope = accountId ? `${channelBase}.accounts.${accountId}` : channelBase;
        const allowFromPath = `${scope}.${allowFromKey}`;
        const parentAllowFromPath =
          defaults && hasSharedList
            ? `${channelBase}.accounts.${defaultKey}.${allowFromKey}`
            : `${channelBase}.${allowFromKey}`;
        const policyPath = `${scope}.${policyKey}`;
        const inherited =
          Boolean(accountId) &&
          !(customAllowFromKey ? configured != null : hasConfiguredDmAllowFrom(access.account));
        const allowFromSubject = inherited
          ? `${allowFromPath} is unset and ${parentAllowFromPath}`
          : allowFromPath;
        const accountInheritedTarget = inherited && !defaults ? ` or ${parentAllowFromPath}` : "";
        const canInherit =
          !defaults ||
          evaluateDmPolicyAllowFromDependency({ policy, allowFrom: defaults.allowFrom }) === null;
        const accountOverrideFix =
          accountId && !inherited && canInherit
            ? `, remove ${allowFromPath} to inherit ${parentAllowFromPath},`
            : "";
        const message =
          violation === "open_requires_wildcard"
            ? `${policyPath}="open" but ${allowFromSubject} does not include "*"; DMs from unlisted senders will be dropped. Add "*" to ${allowFromPath}${accountInheritedTarget}${accountOverrideFix} or set ${policyPath} to ${policyAlternatives}.`
            : `${policyPath}="allowlist" but ${allowFromSubject} is empty; all DMs will be dropped. Add at least one sender ID to ${allowFromPath}${accountInheritedTarget}${accountOverrideFix} or change ${policyPath}.`;
        warnings.push({ path: allowFromPath, message });
      }
    };
    appendWarning(channelValue);
    if (!accounts) {
      continue;
    }
    for (const [accountId, accountValue] of Object.entries(accounts)) {
      if (!isRecord(accountValue) || accountValue.enabled === false) {
        continue;
      }
      appendWarning(accountValue, accountId);
    }
  }
  return warnings;
}

export function appendChannelSchemaEnumHint(
  message: string,
  error: JsonSchemaValidationError,
  hints: Readonly<Record<string, unknown>> | undefined,
): string {
  if (!hints || !error.allowedValues || !error.valuePath) {
    return message;
  }
  const path = error.valuePath;
  const hintPath =
    path[0] === "accounts" && path.length > 2
      ? [path[0], "*", ...path.slice(2)].join(".")
      : path.join(".");
  const hint = hints[hintPath];
  const help = isRecord(hint) && typeof hint.help === "string" ? hint.help : undefined;
  return help ? message + ". " + help : message;
}

export function collectRawBundledChannelConfigIssues(
  config: OpenClawConfig,
): ConfigValidationIssue[] {
  if (!config.channels || !isRecord(config.channels)) {
    return [];
  }
  const issues: ConfigValidationIssue[] = [];
  for (const [channelId, entry] of bundledChannelsById) {
    if (!Object.hasOwn(config.channels, channelId)) {
      continue;
    }
    const result = validateJsonSchemaValue({
      schema: entry.schema,
      cacheKey: `raw-channel:${channelId}`,
      value: config.channels[channelId],
      applyDefaults: false,
    });
    if (result.ok) {
      continue;
    }
    for (const error of result.errors) {
      const message = error.additionalProperty
        ? `${error.message}: "${error.additionalProperty}"`
        : error.message;
      issues.push(
        mapJsonSchemaIssueToConfigIssue(
          error,
          ["channels", channelId],
          config.channels[channelId],
          appendChannelSchemaEnumHint("invalid config: " + message, error, entry.uiHints),
        ),
      );
    }
  }
  return issues;
}
