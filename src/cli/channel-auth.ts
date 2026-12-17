import { expectDefined } from "@openclaw/normalization-core";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { sanitizeForLog } from "../../packages/terminal-core/src/ansi.js";
import { resolveChannelAccount } from "../channels/account-resolution.js";
import { resolveChannelDefaultAccountId } from "../channels/plugins/helpers.js";
import {
  getChannelPlugin,
  listChannelPlugins,
  normalizeChannelId,
} from "../channels/plugins/index.js";
import { resolveInstallableChannelPlugin } from "../commands/channel-setup/channel-plugin-resolution.js";
import { parseAccountSelector } from "../commands/channels/account-selector.js";
import { parseChannelSelector } from "../commands/channels/channel-selector.js";
import { requireValidConfigForWrite } from "../commands/config-validation.js";
import { captureRuntimeConfigAsyncReader, type OpenClawConfig } from "../config/config.js";
import { applyPluginAutoEnable } from "../config/plugin-auto-enable.js";
import { callGateway } from "../gateway/call.js";
import type { ChannelAccountStartOutcome } from "../gateway/server-channel-runtime.types.js";
import { setVerbose } from "../globals.js";
import { formatErrorMessage } from "../infra/errors.js";
import { isBlockedObjectKey } from "../infra/prototype-keys.js";
import { commitConfigWithPendingPluginInstalls } from "../plugins/install-record-commit.js";
import { normalizeOptionalAccountId } from "../routing/account-id.js";
import { resolveAccountKey } from "../routing/account-lookup.js";
import { defaultRuntime, type RuntimeEnv } from "../runtime.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { formatCliCommand } from "./command-format.js";
import { formatUnsupportedChannelActionMessage } from "./error-format.js";
import { throwExpectedCliError } from "./expected-cli-error.js";

type ChannelAuthOptions = {
  agent?: string;
  channel?: string;
  account?: string;
  verbose?: boolean;
};

type ChannelPlugin = NonNullable<ReturnType<typeof getChannelPlugin>>;
type ChannelAuthMode = "login" | "logout";

function unsupportedChannelAuth(channel: string, action: ChannelAuthMode): Error {
  return new Error(
    formatUnsupportedChannelActionMessage({
      channel,
      action,
      inspectCommand: "openclaw channels status --channel " + channel,
    }),
  );
}

// An explicit --account must resolve to the account the user sees. Configured keys win over
// canonical ids so distinct keys such as "Team Chat" and "team-chat", or a non-Latin "工作",
// keep their own auth directory; only an unconfigured value is trimmed and normalized.
// A remote-mode logout is executed by the Gateway against the Gateway's own config, so its
// explicit selector is forwarded trimmed before any local lookup or normalization: a value that
// is locally unconfigured but normalizable ("Team Chat" -> "team-chat") must not be retargeted
// onto a different account the Gateway configures separately. Local login/logout never guess a
// directory and refuse unrepresentable values instead.
function resolveAuthAccountId(params: {
  plugin: ChannelPlugin;
  cfg: OpenClawConfig;
  account?: string;
  delegateExplicitToRemoteGateway?: boolean;
}): string {
  const explicit = parseAccountSelector(params.account);
  if (explicit === undefined) {
    return resolveChannelDefaultAccountId({ plugin: params.plugin, cfg: params.cfg });
  }
  if (params.delegateExplicitToRemoteGateway) {
    return explicit.trim();
  }
  const channelCfg = (params.cfg.channels as Record<string, unknown> | undefined)?.[
    params.plugin.id
  ];
  const accounts = asOptionalRecord(asOptionalRecord(channelCfg)?.accounts);
  const configuredKey = resolveAccountKey(accounts, explicit);
  if (configuredKey !== undefined) {
    return configuredKey;
  }
  const accountId = normalizeOptionalAccountId(explicit);
  if (!accountId) {
    throwExpectedCliError(
      `--account "${explicit}" does not match a configured account and is not a valid account ID.`,
    );
  }
  return accountId;
}

function supportsChannelAuthMode(plugin: ChannelPlugin, mode: ChannelAuthMode): boolean {
  return mode === "login" ? Boolean(plugin.auth?.login) : Boolean(plugin.gateway?.logoutAccount);
}

async function isConfiguredAuthPlugin(
  plugin: ChannelPlugin,
  cfg: OpenClawConfig,
): Promise<boolean> {
  const key = plugin.id;
  if (isBlockedObjectKey(key)) {
    return false;
  }
  const channelCfg = (cfg.channels as Record<string, unknown> | undefined)?.[key];
  if (
    channelCfg &&
    typeof channelCfg === "object" &&
    "enabled" in channelCfg &&
    (channelCfg as { enabled?: unknown }).enabled === false
  ) {
    return false;
  }

  for (const accountId of plugin.config.listAccountIds(cfg)) {
    try {
      const account = await resolveChannelAccount({ plugin, cfg, accountId });
      const enabled = plugin.config.isEnabled
        ? plugin.config.isEnabled(account, cfg)
        : account && typeof account === "object"
          ? ((account as { enabled?: boolean }).enabled ?? true)
          : true;
      if (enabled) {
        return true;
      }
    } catch {
      continue;
    }
  }

  return false;
}

async function resolveConfiguredAuthChannelInput(mode: ChannelAuthMode): Promise<string> {
  const cfg = applyPluginAutoEnable({
    config: await captureRuntimeConfigAsyncReader()(),
    env: process.env,
  }).config;
  const configured: string[] = [];
  for (const plugin of listChannelPlugins()) {
    if (supportsChannelAuthMode(plugin, mode) && (await isConfiguredAuthPlugin(plugin, cfg))) {
      configured.push(plugin.id);
    }
  }

  if (configured.length === 1) {
    return expectDefined(configured[0], "configured entry at 0");
  }
  if (configured.length === 0) {
    throw new Error(
      `No configured channel supports ${mode}. Run ${formatCliCommand("openclaw channels status")} to inspect channels or ${formatCliCommand("openclaw channels add --channel <channel>")} to add one.`,
    );
  }
  const safeIds = configured.map(sanitizeForLog);
  throw new Error(
    `Multiple configured channels support ${mode}: ${safeIds.join(", ")}. Choose one with --channel <channel>.`,
  );
}

async function resolveChannelPluginForMode(
  opts: ChannelAuthOptions,
  mode: ChannelAuthMode,
  runtime: RuntimeEnv,
) {
  parseAccountSelector(opts.account);
  parseChannelSelector(opts.channel);
  const writeSnapshot = await requireValidConfigForWrite(runtime);
  if (!writeSnapshot) {
    return null;
  }
  const cfg = writeSnapshot.snapshot.sourceConfig;
  const explicitChannel = opts.channel?.trim();
  const channelInput = explicitChannel || (await resolveConfiguredAuthChannelInput(mode));
  const normalizedChannelId = normalizeChannelId(channelInput);

  const resolved = await resolveInstallableChannelPlugin({
    cfg,
    runtime,
    agentId: opts.agent,
    rawChannel: channelInput,
    ...(normalizedChannelId ? { channelId: normalizedChannelId } : {}),
    allowInstall: true,
    supports: (candidate) => supportsChannelAuthMode(candidate, mode),
  });
  const channelId = resolved.channelId ?? normalizedChannelId;
  if (!channelId) {
    throw new Error(
      `Unsupported channel "${channelInput}". Run ${formatCliCommand("openclaw channels list")} to see available channels.`,
    );
  }
  const plugin = resolved.plugin;
  if (!plugin || !supportsChannelAuthMode(plugin, mode)) {
    throw unsupportedChannelAuth(channelId, mode);
  }
  if (resolved.configChanged) {
    await commitConfigWithPendingPluginInstalls({
      sourceConfig: resolved.cfg,
      baseHash: writeSnapshot.snapshot.hash,
      writeOptions: writeSnapshot.writeOptions,
    });
  }
  return {
    cfg: await captureRuntimeConfigAsyncReader()(),
    channelInput,
    channelId,
    plugin,
  };
}

function isChannelMissingFromGatewayRegistry(error: unknown): error is Error {
  const requestError = error as (Error & { gatewayCode?: unknown }) | undefined;
  return (
    requestError instanceof Error &&
    requestError.name === "GatewayClientRequestError" &&
    requestError.gatewayCode === "INVALID_REQUEST" &&
    requestError.message === "invalid channels.start channel"
  );
}

export async function runChannelLogin(
  opts: ChannelAuthOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const resolvedChannel = await resolveChannelPluginForMode(opts, "login", runtime);
  if (!resolvedChannel) {
    return;
  }
  const { cfg, channelInput, plugin } = resolvedChannel;
  const login = plugin.auth?.login;
  if (!login) {
    throw unsupportedChannelAuth(channelInput, "login");
  }
  setVerbose(Boolean(opts.verbose));
  const accountId = resolveAuthAccountId({ plugin, cfg, account: opts.account });
  await login({
    cfg,
    accountId,
    runtime,
    verbose: Boolean(opts.verbose),
    channelInput,
  });
  const channelId = plugin.id;
  if (!plugin.gateway?.startAccount) {
    return;
  }
  if (cfg.gateway?.mode === "remote") {
    runtime.log(
      `Gateway is in remote mode; local login saved auth for ${channelId}/${accountId} but did not start the remote runtime.`,
    );
    return;
  }
  try {
    const result = await callGateway<{ outcome?: ChannelAccountStartOutcome }>({
      config: cfg,
      method: "channels.start",
      params: {
        channel: channelId,
        accountId,
      },
      mode: GATEWAY_CLIENT_MODES.BACKEND,
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      deviceIdentity: null,
    });
    if (result.outcome && result.outcome.status !== "handed-off") {
      runtime.log(
        `Local login saved auth for ${channelId}/${accountId}. Gateway start: ${result.outcome.reason}. Check ${formatCliCommand(`openclaw channels status --channel ${channelId} --probe`)}.`,
      );
    }
  } catch (error) {
    if (isChannelMissingFromGatewayRegistry(error)) {
      try {
        await callGateway({
          config: cfg,
          method: "gateway.restart.request",
          params: { reason: `channel login: load ${channelId}` },
          mode: GATEWAY_CLIENT_MODES.BACKEND,
          clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
          deviceIdentity: null,
        });
        runtime.log(
          `Gateway restart requested to load ${channelId}; the channel will start after restart.`,
        );
        return;
      } catch {}
    }
    runtime.log(
      `Local login saved auth for ${channelId}/${accountId}, but the running gateway did not restart it: ${formatErrorMessage(error)}`,
    );
  }
}

export async function runChannelLogout(
  opts: ChannelAuthOptions,
  runtime: RuntimeEnv = defaultRuntime,
) {
  const resolvedChannel = await resolveChannelPluginForMode(opts, "logout", runtime);
  if (!resolvedChannel) {
    return;
  }
  const { cfg, channelInput, plugin } = resolvedChannel;
  const logoutAccount = plugin.gateway?.logoutAccount;
  if (!logoutAccount) {
    throw unsupportedChannelAuth(channelInput, "logout");
  }
  const accountId = resolveAuthAccountId({
    plugin,
    cfg,
    account: opts.account,
    delegateExplicitToRemoteGateway: cfg.gateway?.mode === "remote",
  });
  let result: { cleared: boolean; loggedOut?: boolean } | null;
  const channelId = plugin.id;
  try {
    result = await callGateway<{ cleared: boolean; loggedOut?: boolean }>({
      config: cfg,
      method: "channels.logout",
      params: {
        channel: channelId,
        accountId,
      },
      mode: GATEWAY_CLIENT_MODES.BACKEND,
      clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
      deviceIdentity: null,
    });
  } catch (error) {
    if (cfg.gateway?.mode === "remote") {
      throw error;
    }
    runtime.log(
      `Local logout will clear auth for ${channelId}/${accountId}, but the running gateway did not stop it: ${formatErrorMessage(error)}`,
    );
    result = null;
  }
  if (!result) {
    const account = await resolveChannelAccount({ plugin, cfg, accountId });
    result = await logoutAccount({
      cfg,
      accountId,
      account,
      runtime,
    });
  }
  const scope = sanitizeForLog(`${plugin.id}/${accountId}`);
  runtime.log(
    `${result.cleared ? "Cleared saved auth" : "No saved auth was cleared"} for ${scope}.${
      result.loggedOut === false ? " Other credentials may still be active." : ""
    }`,
  );
}
