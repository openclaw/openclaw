import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { note } from "../../packages/terminal-core/src/note.js";
import { normalizeChatChannelId } from "../channels/ids.js";
import { resolveReadOnlyChannelPluginsForConfig } from "../channels/plugins/read-only.js";
import {
  getChannelPlugin,
  resolveChannelPluginRegistration,
} from "../channels/plugins/registry.js";
import { formatCliCommand } from "../cli/command-format.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { PairingChannel } from "../pairing/pairing-store.types.js";
import { PluginSetupPreparationRequiredError } from "../plugins/plugin-setup-module.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { INTERNAL_MESSAGE_CHANNEL } from "../utils/message-channel-constants.js";

/** Resolve installed setup contracts without activating channel runtimes during Doctor. */
export function createCommandOwnerChannelResolver(cfg: OpenClawConfig) {
  let plugins: ReturnType<typeof resolveReadOnlyChannelPluginsForConfig>["plugins"] | undefined;
  return (channel: string) => {
    const loaded = resolveChannelPluginRegistration(channel, { loadedOnly: true })?.plugin;
    if (loaded) {
      return loaded;
    }
    if (!plugins) {
      try {
        plugins = resolveReadOnlyChannelPluginsForConfig(cfg, {
          includePersistedAuthState: false,
          includeSetupFallbackPlugins: true,
        }).plugins;
      } catch (error) {
        if (error instanceof PluginSetupPreparationRequiredError) {
          throw error;
        }
        // Discovery failures already have Doctor diagnostics; never drop an unknown kind.
        plugins = [];
      }
    }
    const setup = plugins.find((plugin) => plugin.id === channel);
    return setup?.messaging?.inferTargetChatType ? setup : (getChannelPlugin(channel) ?? setup);
  };
}

/** Preserve plugin-owned target kinds while normalizing legacy owner envelopes. */
export function migrateLegacyCommandOwners(cfg: OpenClawConfig, changes: string[]): OpenClawConfig {
  const owners = cfg.commands?.ownerAllowFrom;
  if (!Array.isArray(owners)) {
    return cfg;
  }
  let changed = false;
  const resolveChannel = createCommandOwnerChannelResolver(cfg);
  const ownerAllowFrom = owners.map((entry, index) => {
    // Only the old channel:user:id envelope is unambiguous. Keep native IDs containing
    // colons (for example Matrix and workspace-qualified Slack IDs) untouched.
    const legacy =
      typeof entry === "string" ? /^([^:]+):user:([^:\s*]+)$/i.exec(entry.trim()) : null;
    const channel = legacy && normalizeChatChannelId(legacy[1]);
    if (!channel || !legacy) {
      return entry;
    }
    const plugin = resolveChannel(channel);
    // Without a channel contract, dropping the kind could turn a DM into a shared target.
    if (!plugin || plugin.messaging?.directTargetStyle === "user-prefixed") {
      return entry;
    }
    changed = true;
    changes.push(
      `Normalized commands.ownerAllowFrom[${index}] from ${channel}:user:id to ${channel}:id.`,
    );
    return `${channel}:${legacy[2]}`;
  });
  return changed ? { ...cfg, commands: { ...cfg.commands, ownerAllowFrom } } : cfg;
}

function resolveConfiguredCommandOwners(cfg: OpenClawConfig): string[] {
  const owners = cfg.commands?.ownerAllowFrom;
  if (!Array.isArray(owners)) {
    return [];
  }
  return normalizeStringEntries(owners.map((entry) => String(entry ?? ""))).filter(
    (entry) => entry !== "*" && !entry.endsWith(":*"),
  );
}

export function hasConfiguredCommandOwners(cfg: OpenClawConfig): boolean {
  return resolveConfiguredCommandOwners(cfg).length > 0;
}

/** Formats a channel sender id into the commands.ownerAllowFrom entry shape. */
export function formatCommandOwnerFromChannelSender(params: {
  channel: PairingChannel;
  accountId?: string | null;
  id: string;
}): string | null {
  const id = normalizeOptionalString(params.id);
  if (!id) {
    return null;
  }
  const separatorIndex = id.indexOf(":");
  if (separatorIndex > 0) {
    const prefix = id.slice(0, separatorIndex);
    if (prefix.toLowerCase() === String(params.channel).toLowerCase()) {
      return params.accountId == null
        ? id
        : `account:${params.channel}:${normalizeAccountId(params.accountId)}:${id.slice(separatorIndex + 1)}`;
    }
  }
  return params.accountId == null
    ? `${params.channel}:${id}`
    : `account:${params.channel}:${normalizeAccountId(params.accountId)}:${id}`;
}

/** Gives admitted senders an operator-run command without granting owner authority. */
export function formatCommandOwnerHint(params: {
  cfg?: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
  id?: string | null;
}): string {
  if (params.channel === INTERNAL_MESSAGE_CHANNEL) {
    return "Ask the operator to grant this Gateway client operator.admin access.";
  }
  const owner =
    params.channel && params.id
      ? formatCommandOwnerFromChannelSender({
          channel: params.channel,
          accountId: params.accountId,
          id: params.id,
        })
      : null;
  if (!owner) {
    return "Ask the operator to set commands.ownerAllowFrom to your channel user id.";
  }
  if (!params.cfg) {
    return `Ask the operator to add \`${owner}\` to \`commands.ownerAllowFrom\`.`;
  }
  const owners = JSON.stringify([
    ...new Set([...resolveConfiguredCommandOwners(params.cfg), owner]),
  ]).replaceAll("'", process.platform === "win32" ? "''" : "'\\''");
  const command = formatCliCommand("openclaw config set commands.ownerAllowFrom");
  return `Ask the operator to run \`${command} '${owners}'\` in a terminal to make this sender a command owner.`;
}

export function noteCommandOwnerHealth(cfg: OpenClawConfig): void {
  if (hasConfiguredCommandOwners(cfg)) {
    return;
  }
  note(
    [
      "No channel command owner is configured.",
      "A command owner is your trusted human operator account, allowed to update OpenClaw with /update, restart the Gateway, change configuration, and approve commands. Chat allowlists do not grant this authority.",
      `Local Control UI/WebChat clients with operator.admin already have owner authority; no channel is required. Run ${formatCliCommand("openclaw dashboard")} on the Gateway host and open its link in your browser (use ${formatCliCommand("openclaw dashboard --json --browser-only")} on a headless host).`,
      `If this browser needs administrator access, open Settings > Profile > Your access > Request admin, then run its displayed ${formatCliCommand("openclaw devices approve <requestId>")} command on the Gateway host.`,
      `For external channels, run ${formatCliCommand("openclaw channels add")} and complete a channel's setup to choose your operator account, including servers and groups without DM pairing.`,
      `For CLI channel pairing, run ${formatCliCommand("openclaw pairing approve <channel> <code> --owner")} to set the first owner, only when no command owner is configured.`,
      "Without --owner, approval grants DM access only. Control UI channel-sender approval has a separate owner checkbox.",
      `For an existing channel sender, set commands.ownerAllowFrom to your channel user id, for example ${formatCliCommand("openclaw config set commands.ownerAllowFrom '[\"telegram:123456789\"]'")}`,
      "Restart the Gateway after changing commands.ownerAllowFrom if it is already running.",
    ].join("\n"),
    "Command owner",
  );
}
