import { resolveNormalizedAccountEntry } from "openclaw/plugin-sdk/account-core";
import {
  defineChannelSetupContract,
  type ChannelSetupAdapter,
  type ChannelSetupInput,
} from "openclaw/plugin-sdk/channel-setup";
import { parseTcpPort } from "openclaw/plugin-sdk/number-runtime";
import { DEFAULT_ACCOUNT_ID, normalizeAccountId } from "openclaw/plugin-sdk/routing";
import {
  applyAccountNameToChannelSection,
  createSetupInputPresenceValidator,
  createTopLevelChannelAllowFromSetter,
  createTopLevelChannelDmPolicySetter,
  patchScopedAccountConfig,
} from "openclaw/plugin-sdk/setup";
import { mergeIrcAccountConfig } from "./accounts.js";
import type { CoreConfig, IrcAccountConfig, IrcNickServConfig } from "./types.js";

const channel = "irc" as const;
const accountKeyPolicy = { canonicalAliasesRequireOwnField: "host" };
export const setIrcDmPolicy = createTopLevelChannelDmPolicySetter({
  channel,
});
export const setIrcAllowFrom = createTopLevelChannelAllowFromSetter({
  channel,
});
const validateIrcRequiredSetupInput = createSetupInputPresenceValidator({
  whenNotUseEnv: [
    { someOf: ["host"], message: "IRC requires host." },
    { someOf: ["nick"], message: "IRC requires nick." },
  ],
});

type IrcSetupInput = ChannelSetupInput & {
  host?: string;
  port?: number | string;
  tls?: boolean;
  nick?: string;
  username?: string;
  realname?: string;
  channels?: string[];
  password?: string;
};

function validateIrcPortInput(input: ChannelSetupInput): string | null {
  const raw = (input as IrcSetupInput).port;
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  return parseTcpPort(String(raw)) !== null ? null : "IRC port must be between 1 and 65535.";
}

export function updateIrcAccountConfig(
  cfg: CoreConfig,
  accountId: string,
  patch: Partial<IrcAccountConfig>,
): CoreConfig {
  return patchScopedAccountConfig({
    cfg,
    channelKey: channel,
    accountId,
    patch,
    ensureChannelEnabled: false,
    ensureAccountEnabled: false,
  }) as CoreConfig;
}

export function setIrcNickServ(
  cfg: CoreConfig,
  accountId: string,
  nickserv?: IrcNickServConfig,
): CoreConfig {
  return updateIrcAccountConfig(cfg, accountId, { nickserv });
}

export function setIrcGroupAccess(
  cfg: CoreConfig,
  accountId: string,
  policy: "open" | "allowlist" | "disabled",
  entries: string[],
  normalizeGroupEntry: (raw: string) => string | null,
): CoreConfig {
  if (policy !== "allowlist") {
    return updateIrcAccountConfig(cfg, accountId, { enabled: true, groupPolicy: policy });
  }
  const normalizedEntries = [
    ...new Set(entries.flatMap((entry) => normalizeGroupEntry(entry) ?? [])),
  ];
  const groups = Object.fromEntries(normalizedEntries.map((entry) => [entry, {}]));
  return updateIrcAccountConfig(cfg, accountId, {
    enabled: true,
    groupPolicy: "allowlist",
    groups,
  });
}

function findSavedAccount(cfg: CoreConfig, accountId: string): IrcAccountConfig | undefined {
  return resolveNormalizedAccountEntry(
    cfg.channels?.irc?.accounts,
    accountId,
    normalizeAccountId,
    accountKeyPolicy,
  );
}

export const ircSetupAdapter: ChannelSetupAdapter = {
  singleAccountKeysToMove: ["password"],
  resolveAccountId: ({ accountId }) => normalizeAccountId(accountId),
  prepareAccountConfigInput: ({ cfg, accountId, input }) =>
    accountId === DEFAULT_ACCOUNT_ID || findSavedAccount(cfg, accountId)?.password
      ? input
      : { password: "", ...input },
  applyAccountName: ({ cfg, accountId, name }) =>
    applyAccountNameToChannelSection({
      cfg,
      channelKey: channel,
      accountId,
      name,
    }),
  validateInput: (params) =>
    validateIrcRequiredSetupInput(params) ?? validateIrcPortInput(params.input),
  applyAccountConfig: ({ cfg, accountId, input }) => {
    const setupInput = input as IrcSetupInput;
    const namedConfig = applyAccountNameToChannelSection({
      cfg,
      channelKey: channel,
      accountKeyPolicy,
      accountId,
      name: setupInput.name,
    });
    const portInput =
      typeof setupInput.port === "number" ? String(setupInput.port) : (setupInput.port ?? "");
    const patch: Partial<IrcAccountConfig> = {
      enabled: true,
      host: setupInput.host?.trim(),
      port: portInput
        ? (parseTcpPort(portInput) ?? (setupInput.tls === false ? 6667 : 6697))
        : undefined,
      tls: setupInput.tls,
      nick: setupInput.nick?.trim(),
      username: setupInput.username?.trim(),
      realname: setupInput.realname?.trim(),
      password: setupInput.password?.trim() || undefined,
      channels: setupInput.channels,
    };
    const { host, port, tls, ...settings }: Partial<IrcAccountConfig> = Object.fromEntries(
      Object.entries(patch).filter(
        ([key]) => key === "enabled" || setupInput[key as keyof IrcSetupInput] !== undefined,
      ),
    );
    const saved =
      accountId === DEFAULT_ACCOUNT_ID
        ? cfg.channels?.irc
        : findSavedAccount(cfg, accountId) && mergeIrcAccountConfig(cfg, accountId);
    const keepsConnection =
      !setupInput.useEnv &&
      host &&
      host.toLowerCase() === saved?.host?.trim().toLowerCase() &&
      (setupInput.port === undefined || port === saved.port) &&
      (tls === undefined || tls === saved.tls);
    return patchScopedAccountConfig({
      cfg: namedConfig,
      channelKey: channel,
      accountKeyPolicy,
      accountId,
      patch: keepsConnection ? settings : patch,
    }) as CoreConfig;
  },
};

export const ircSetupContract = defineChannelSetupContract({
  fields: {
    host: { kind: "string", cli: { flags: "--host <host>", description: "IRC server host" } },
    port: { kind: "string", cli: { flags: "--port <port>", description: "IRC server port" } },
    tls: { kind: "boolean", cli: { flags: "--tls", description: "Use TLS for IRC" } },
    nick: { kind: "string", cli: { flags: "--nick <nick>", description: "IRC nickname" } },
    username: { kind: "string", cli: { flags: "--username <name>", description: "IRC username" } },
    realname: { kind: "string", cli: { flags: "--realname <name>", description: "IRC real name" } },
    channels: {
      kind: "string-list",
      cli: { flags: "--channels <names>", description: "IRC channels" },
    },
    password: {
      kind: "string",
      sensitive: true,
      cli: { flags: "--password <password>", description: "IRC server password" },
    },
    useEnv: {
      kind: "boolean",
      cli: { flags: "--use-env", description: "Use IRC environment configuration" },
      envVars: ["IRC_HOST", "IRC_NICK"],
    },
  },
  legacyAdapter: ircSetupAdapter,
});
