import { normalizeStringEntries } from "../../packages/normalization-core/src/string-normalization.js";
import {
  clearTopLevelChannelConfigFields,
  deleteAccountFromConfigSection as deleteAccountFromConfigSectionInSection,
  setAccountEnabledInConfigSection as setAccountEnabledInConfigSectionInSection,
  setTopLevelChannelEnabledInConfigSection,
  writeChannelSection,
} from "../channels/plugins/config-helpers.js";
import {
  resolveChannelConfigWritesShared,
  type ConfigWriteAuthorizationResultLike,
  type ConfigWriteScopeLike,
  type ConfigWriteTargetLike,
} from "../channels/plugins/config-write-policy-shared.js";
import { buildAccountScopedDmSecurityPolicy } from "../channels/plugins/helpers.js";
import type { ChannelConfigAdapter } from "../channels/plugins/types.adapters.js";
import type { ChannelSecurityDmPolicy } from "../channels/plugins/types.core.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ChannelAccountKeyPolicy } from "../routing/account-lookup.js";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "../routing/session-key.js";

export { clearAccountFieldsFromConfigSection } from "../channels/plugins/config-helpers.js";
export {
  collectAccountCommandOwnerWarnings,
  resolveCommandOwnerEntries,
} from "../config/command-owner-selectors.js";

export {
  ensureOpenDmPolicyAllowFromWildcard,
  normalizeChannelDmPolicy,
  normalizeLegacyDmAliases,
  resolveChannelDmAccess,
  resolveChannelDmAllowFrom,
  resolveChannelDmPolicy,
  setCanonicalDmAllowFrom,
  type ChannelDmAccess,
  type ChannelDmAllowFromMode,
  type ChannelDmPolicy,
  type DmAccessRecord,
} from "../channels/plugins/dm-access.js";

export type ConfigWriteScope = ConfigWriteScopeLike;
export type ConfigWriteTarget = ConfigWriteTargetLike;
export type ConfigWriteAuthorizationResult = ConfigWriteAuthorizationResultLike;

type ChannelCrudConfigAdapter<ResolvedAccount> = Pick<
  ChannelConfigAdapter<ResolvedAccount>,
  | "listAccountIds"
  | "resolveAccount"
  | "inspectAccount"
  | "defaultAccountId"
  | "setAccountEnabled"
  | "deleteAccount"
>;

type ChannelConfigAdapterWithAccessors<ResolvedAccount> =
  ChannelCrudConfigAdapter<ResolvedAccount> &
    Pick<
      ChannelConfigAdapter<ResolvedAccount>,
      "resolveAllowFrom" | "formatAllowFrom" | "resolveDefaultTo"
    >;

export function resolveChannelConfigWrites(params: {
  cfg: OpenClawConfig;
  channelId?: string | null;
  accountId?: string | null;
}): boolean {
  return resolveChannelConfigWritesShared(params);
}

export {
  authorizeConfigWrite,
  canBypassConfigWritePolicy,
  formatConfigWriteDeniedMessage,
} from "../channels/plugins/config-writes.js";

type ChannelConfigAccessorParams<Config extends OpenClawConfig = OpenClawConfig> = {
  cfg: Config;
  accountId?: string | null;
};

type ChannelAccountAccessors<AccessorAccount> = {
  resolveAllowFrom: (account: AccessorAccount) => Array<string | number> | null | undefined;
  formatAllowFrom: (allowFrom: Array<string | number>) => string[];
  resolveDefaultTo?: (account: AccessorAccount) => string | number | null | undefined;
};

type ResolvedAccountAccessors<ResolvedAccount> = ChannelAccountAccessors<ResolvedAccount> & {
  resolveAccessorAccount?: undefined;
};

type ProjectedAccountAccessors<
  AccessorAccount,
  Config extends OpenClawConfig,
> = ChannelAccountAccessors<AccessorAccount> & {
  resolveAccessorAccount: (params: ChannelConfigAccessorParams<Config>) => AccessorAccount;
};

type ChannelAccountAccessorOptions<
  ResolvedAccount,
  AccessorAccount,
  Config extends OpenClawConfig,
> = ChannelAccountAccessors<AccessorAccount> &
  ([ResolvedAccount] extends [AccessorAccount]
    ? { resolveAccessorAccount?: (params: ChannelConfigAccessorParams<Config>) => AccessorAccount }
    : { resolveAccessorAccount: (params: ChannelConfigAccessorParams<Config>) => AccessorAccount });

type MultiAccountChannelConfigAdapterParams<
  ResolvedAccount,
  AccessorAccount,
  Config extends OpenClawConfig,
> = NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> &
  (ResolvedAccountAccessors<ResolvedAccount> | ProjectedAccountAccessors<AccessorAccount, Config>);

type NamedAccountChannelConfigBaseParams<
  ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
> = {
  sectionKey: string;
  accountKeyPolicy?: ChannelAccountKeyPolicy;
  listAccountIds: (cfg: Config) => string[];
  resolveAccount: (cfg: Config, accountId?: string | null) => ResolvedAccount;
  defaultAccountId: (cfg: Config) => string;
  inspectAccount?: (cfg: Config, accountId?: string | null) => unknown;
  clearBaseFields: string[];
};

export function mapAllowFromEntries(
  allowFrom: Array<string | number> | null | undefined,
): string[] {
  return (allowFrom ?? []).map((entry) => String(entry));
}

export function formatTrimmedAllowFromEntries(allowFrom: Array<string | number>): string[] {
  return normalizeStringEntries(allowFrom);
}

export function resolveOptionalConfigString(
  value: string | number | null | undefined,
): string | undefined {
  if (value == null) {
    return undefined;
  }
  const normalized = String(value).trim();
  return normalized || undefined;
}

export function adaptScopedAccountAccessor<Result, Config extends OpenClawConfig = OpenClawConfig>(
  accessor: (params: { cfg: Config; accountId?: string | null }) => Result,
): (cfg: Config, accountId?: string | null) => Result {
  return (cfg, accountId) => accessor({ cfg, accountId });
}

export function createScopedAccountConfigAccessors<
  ResolvedAccount,
  // oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- Config preserves caller-specific config subtype for account resolvers.
  Config extends OpenClawConfig = OpenClawConfig,
>(params: {
  resolveAccount: (params: { cfg: Config; accountId?: string | null }) => ResolvedAccount;
  resolveAllowFrom: (account: ResolvedAccount) => Array<string | number> | null | undefined;
  formatAllowFrom: (allowFrom: Array<string | number>) => string[];
  resolveDefaultTo?: (account: ResolvedAccount) => string | number | null | undefined;
}): Pick<
  ChannelConfigAdapter<ResolvedAccount>,
  "resolveAllowFrom" | "formatAllowFrom" | "resolveDefaultTo"
> {
  const base = {
    resolveAllowFrom({ cfg, accountId }: { cfg: OpenClawConfig; accountId?: string | null }) {
      return mapAllowFromEntries(
        params.resolveAllowFrom(params.resolveAccount({ cfg: cfg as Config, accountId })),
      );
    },
    formatAllowFrom({ allowFrom }: { allowFrom: Array<string | number> }) {
      return params.formatAllowFrom(allowFrom);
    },
  };

  if (!params.resolveDefaultTo) {
    return base;
  }

  return {
    ...base,
    resolveDefaultTo({ cfg, accountId }) {
      return resolveOptionalConfigString(
        params.resolveDefaultTo?.(params.resolveAccount({ cfg: cfg as Config, accountId })),
      );
    },
  };
}

function createChannelConfigAdapterFromBase<
  ResolvedAccount,
  AccessorAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: {
    base: ChannelCrudConfigAdapter<ResolvedAccount>;
    resolveAccountForAccessors: (params: ChannelConfigAccessorParams<Config>) => ResolvedAccount;
  } & (
    | ResolvedAccountAccessors<ResolvedAccount>
    | ProjectedAccountAccessors<AccessorAccount, Config>
  ),
): ChannelConfigAdapterWithAccessors<ResolvedAccount> {
  const accessors =
    params.resolveAccessorAccount != null
      ? createScopedAccountConfigAccessors<AccessorAccount, Config>({
          resolveAccount: params.resolveAccessorAccount,
          resolveAllowFrom: params.resolveAllowFrom,
          formatAllowFrom: params.formatAllowFrom,
          resolveDefaultTo: params.resolveDefaultTo,
        })
      : createScopedAccountConfigAccessors<ResolvedAccount, Config>({
          resolveAccount: params.resolveAccountForAccessors,
          resolveAllowFrom: params.resolveAllowFrom,
          formatAllowFrom: params.formatAllowFrom,
          resolveDefaultTo: params.resolveDefaultTo,
        });
  return {
    ...params.base,
    ...accessors,
  };
}

export function createScopedChannelConfigBase<
  ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> & {
    allowTopLevel?: boolean;
  },
): ChannelCrudConfigAdapter<ResolvedAccount> {
  const { listAccountIds, resolveAccount, inspectAccount, defaultAccountId } = params;
  return {
    listAccountIds: (cfg) => listAccountIds(cfg as Config),
    resolveAccount: (cfg, accountId) => resolveAccount(cfg as Config, accountId),
    inspectAccount: inspectAccount
      ? (cfg, accountId) => inspectAccount(cfg as Config, accountId)
      : undefined,
    defaultAccountId: (cfg) => defaultAccountId(cfg as Config),
    setAccountEnabled({ cfg, accountId, enabled }) {
      return setAccountEnabledInConfigSectionInSection({
        cfg,
        sectionKey: params.sectionKey,
        accountKeyPolicy: params.accountKeyPolicy,
        accountId: normalizeAccountId(accountId),
        enabled,
        allowTopLevel: params.allowTopLevel ?? true,
      });
    },
    deleteAccount({ cfg, accountId }) {
      return deleteAccountFromConfigSectionInSection({
        cfg,
        sectionKey: params.sectionKey,
        accountKeyPolicy: params.accountKeyPolicy,
        accountId: normalizeAccountId(accountId),
        clearBaseFields: params.clearBaseFields,
      });
    },
  };
}

export function createScopedChannelConfigAdapter<ResolvedAccount>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount> &
    ResolvedAccountAccessors<ResolvedAccount> & {
      allowTopLevel?: boolean;
    },
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createScopedChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> &
    ProjectedAccountAccessors<AccessorAccount, Config> & {
      allowTopLevel?: boolean;
    },
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createScopedChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> &
    ChannelAccountAccessorOptions<ResolvedAccount, AccessorAccount, Config> & {
      allowTopLevel?: boolean;
    },
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createScopedChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: MultiAccountChannelConfigAdapterParams<ResolvedAccount, AccessorAccount, Config> & {
    allowTopLevel?: boolean;
  },
): ChannelConfigAdapterWithAccessors<ResolvedAccount> {
  return createChannelConfigAdapterFromBase<ResolvedAccount, AccessorAccount, Config>({
    ...params,
    base: createScopedChannelConfigBase<ResolvedAccount, Config>({ ...params }),
    resolveAccountForAccessors({ cfg, accountId }) {
      return params.resolveAccount(cfg, accountId);
    },
  });
}

export function createTopLevelChannelConfigBase<
  ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(params: {
  sectionKey: string;
  resolveAccount: (cfg: Config) => ResolvedAccount;
  listAccountIds?: (cfg: Config) => string[];
  defaultAccountId?: (cfg: Config) => string;
  inspectAccount?: (cfg: Config) => unknown;
  deleteMode?: "remove-section" | "clear-fields";
  clearBaseFields?: string[];
}): ChannelCrudConfigAdapter<ResolvedAccount> {
  return {
    listAccountIds(cfg) {
      return params.listAccountIds?.(cfg as Config) ?? [DEFAULT_ACCOUNT_ID];
    },
    resolveAccount(cfg) {
      return params.resolveAccount(cfg as Config);
    },
    inspectAccount: params.inspectAccount
      ? (cfg) => params.inspectAccount?.(cfg as Config)
      : undefined,
    defaultAccountId(cfg) {
      return params.defaultAccountId?.(cfg as Config) ?? DEFAULT_ACCOUNT_ID;
    },
    setAccountEnabled({ cfg, enabled }) {
      return setTopLevelChannelEnabledInConfigSection({
        cfg: cfg as Config,
        sectionKey: params.sectionKey,
        enabled,
      });
    },
    deleteAccount({ cfg }) {
      return params.deleteMode === "clear-fields"
        ? clearTopLevelChannelConfigFields({
            cfg: cfg as Config,
            sectionKey: params.sectionKey,
            clearBaseFields: params.clearBaseFields ?? [],
          })
        : writeChannelSection(cfg, params.sectionKey, undefined);
    },
  };
}

export function createTopLevelChannelConfigAdapter<ResolvedAccount>(
  params: Parameters<typeof createTopLevelChannelConfigBase<ResolvedAccount>>[0] &
    ResolvedAccountAccessors<ResolvedAccount>,
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createTopLevelChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: Parameters<typeof createTopLevelChannelConfigBase<ResolvedAccount, Config>>[0] &
    ProjectedAccountAccessors<AccessorAccount, Config>,
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createTopLevelChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: Parameters<typeof createTopLevelChannelConfigBase<ResolvedAccount, Config>>[0] &
    ChannelAccountAccessorOptions<ResolvedAccount, AccessorAccount, Config>,
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createTopLevelChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: Parameters<typeof createTopLevelChannelConfigBase<ResolvedAccount, Config>>[0] &
    (
      | ResolvedAccountAccessors<ResolvedAccount>
      | ProjectedAccountAccessors<AccessorAccount, Config>
    ),
): ChannelConfigAdapterWithAccessors<ResolvedAccount> {
  return createChannelConfigAdapterFromBase<ResolvedAccount, AccessorAccount, Config>({
    ...params,
    base: createTopLevelChannelConfigBase<ResolvedAccount, Config>({ ...params }),
    resolveAccountForAccessors({ cfg }) {
      return params.resolveAccount(cfg);
    },
  });
}

export function createHybridChannelConfigBase<
  ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> & {
    preserveSectionOnDefaultDelete?: boolean;
  },
): ChannelCrudConfigAdapter<ResolvedAccount> {
  const base = createScopedChannelConfigBase({ ...params, allowTopLevel: false });
  return {
    ...base,
    setAccountEnabled(input) {
      return normalizeAccountId(input.accountId) === DEFAULT_ACCOUNT_ID
        ? setTopLevelChannelEnabledInConfigSection({
            cfg: input.cfg,
            sectionKey: params.sectionKey,
            enabled: input.enabled,
          })
        : base.setAccountEnabled!(input);
    },
    deleteAccount(input) {
      return normalizeAccountId(input.accountId) === DEFAULT_ACCOUNT_ID &&
        params.preserveSectionOnDefaultDelete
        ? clearTopLevelChannelConfigFields({
            cfg: input.cfg,
            sectionKey: params.sectionKey,
            clearBaseFields: params.clearBaseFields,
          })
        : base.deleteAccount!(input);
    },
  };
}

export function createHybridChannelConfigAdapter<ResolvedAccount>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount> &
    ResolvedAccountAccessors<ResolvedAccount> & {
      preserveSectionOnDefaultDelete?: boolean;
    },
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createHybridChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> &
    ProjectedAccountAccessors<AccessorAccount, Config> & {
      preserveSectionOnDefaultDelete?: boolean;
    },
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createHybridChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: NamedAccountChannelConfigBaseParams<ResolvedAccount, Config> &
    ChannelAccountAccessorOptions<ResolvedAccount, AccessorAccount, Config> & {
      preserveSectionOnDefaultDelete?: boolean;
    },
): ChannelConfigAdapterWithAccessors<ResolvedAccount>;
export function createHybridChannelConfigAdapter<
  ResolvedAccount,
  AccessorAccount = ResolvedAccount,
  Config extends OpenClawConfig = OpenClawConfig,
>(
  params: MultiAccountChannelConfigAdapterParams<ResolvedAccount, AccessorAccount, Config> & {
    preserveSectionOnDefaultDelete?: boolean;
  },
): ChannelConfigAdapterWithAccessors<ResolvedAccount> {
  return createChannelConfigAdapterFromBase<ResolvedAccount, AccessorAccount, Config>({
    ...params,
    base: createHybridChannelConfigBase<ResolvedAccount, Config>({ ...params }),
    resolveAccountForAccessors({ cfg, accountId }) {
      return params.resolveAccount(cfg, accountId);
    },
  });
}

export function createScopedDmSecurityResolver<
  ResolvedAccount extends { accountId?: string | null },
>(params: {
  channelKey: string;
  resolvePolicy: (account: ResolvedAccount) => string | null | undefined;
  resolveAllowFrom: (account: ResolvedAccount) => Array<string | number> | null | undefined;
  resolveAccess?: (params: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    account: ResolvedAccount;
  }) => {
    dmPolicy?: string | null;
    allowFrom?: Array<string | number> | null;
  };
  resolveFallbackAccountId?: (account: ResolvedAccount) => string | null | undefined;
  defaultPolicy?: string;
  allowFromPathSuffix?: string;
  policyPathSuffix?: string;
  approveChannelId?: string;
  approveHint?: string;
  normalizeEntry?: (raw: string) => string;
  classifyEntryAuthentication?: ChannelSecurityDmPolicy["classifyEntryAuthentication"];
  inheritSharedDefaultsFromDefaultAccount?: boolean;
}) {
  return ({
    cfg,
    accountId,
    account,
  }: {
    cfg: OpenClawConfig;
    accountId?: string | null;
    account: ResolvedAccount;
  }) => {
    const access = params.resolveAccess?.({ cfg, accountId, account });
    return buildAccountScopedDmSecurityPolicy({
      cfg,
      channelKey: params.channelKey,
      accountId,
      fallbackAccountId: params.resolveFallbackAccountId?.(account) ?? account.accountId,
      policy: access?.dmPolicy ?? params.resolvePolicy(account),
      allowFrom: access?.allowFrom ?? params.resolveAllowFrom(account) ?? [],
      defaultPolicy: params.defaultPolicy,
      allowFromPathSuffix: params.allowFromPathSuffix,
      policyPathSuffix: params.policyPathSuffix,
      approveChannelId: params.approveChannelId,
      approveHint: params.approveHint,
      normalizeEntry: params.normalizeEntry,
      classifyEntryAuthentication: params.classifyEntryAuthentication,
      inheritSharedDefaultsFromDefaultAccount: params.inheritSharedDefaultsFromDefaultAccount,
    });
  };
}

export { buildAccountScopedDmSecurityPolicy };
