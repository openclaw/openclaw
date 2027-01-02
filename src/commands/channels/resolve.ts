import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalLowercaseString,
} from "@openclaw/normalization-core/string-coerce";
import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { resolveConfiguredAgentId } from "../../agents/agent-scope-config.js";
import type {
  ChannelResolveKind,
  ChannelResolveResult,
} from "../../channels/plugins/types.adapters.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import { resolveCommandConfigWithSecrets } from "../../cli/command-config-resolution.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { getChannelsCommandSecretTargetIds } from "../../cli/command-secret-targets.js";
import {
  formatChannelPluginNotInstalledMessage,
  formatUnknownChannelMessage,
  formatUnsupportedChannelActionMessage,
} from "../../cli/error-format.js";
import { throwExpectedCliError } from "../../cli/expected-cli-error.js";
import { formatCliOperatorError } from "../../cli/failure-output.js";
import { captureRuntimeConfigAsyncReader } from "../../config/config.js";
import { danger } from "../../globals.js";
import { resolveMessageChannelSelection } from "../../infra/outbound/channel-selection.js";
import { groupPluginRecords as groupRecords } from "../../plugins/record-groups.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { resolveInstallableChannelPlugin } from "../channel-setup/channel-plugin-resolution.js";
import { parseChannelSelector } from "./channel-selector.js";

type ChannelsResolveOptions = {
  agent?: string;
  channel?: string;
  account?: string;
  kind?: "auto" | "user" | "group" | "channel";
  json?: boolean;
  entries?: string[];
};

function detectAutoKindForPlugin(input: string, plugin: ChannelPlugin): ChannelResolveKind {
  const trimmed = input.trim();
  if (
    trimmed.startsWith("@") ||
    /^<@!?/.test(trimmed) ||
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ||
    /^user:/i.test(trimmed)
  ) {
    return "user";
  }
  try {
    const chatType = plugin.messaging?.inferTargetChatType?.({ to: trimmed });
    if (chatType === "direct") {
      return "user";
    }
    if (chatType === "group" || chatType === "channel") {
      return "group";
    }
  } catch {}
  const lowered = normalizeLowercaseStringOrEmpty(trimmed);
  const prefixes = [plugin.id, ...(plugin.meta?.aliases ?? [])]
    .map((entry) => normalizeOptionalLowercaseString(entry))
    .filter((entry): entry is string => Boolean(entry));
  for (const prefix of prefixes) {
    if (!lowered.startsWith(`${prefix}:`)) {
      continue;
    }
    const remainder = lowered.slice(prefix.length + 1);
    if (
      remainder.startsWith("group:") ||
      remainder.startsWith("channel:") ||
      remainder.startsWith("room:") ||
      remainder.startsWith("conversation:") ||
      remainder.startsWith("spaces/") ||
      remainder.startsWith("channels/")
    ) {
      return "group";
    }
    return "user";
  }
  return "group";
}

export async function channelsResolveCommand(opts: ChannelsResolveOptions, runtime: RuntimeEnv) {
  const entries = normalizeStringEntries(opts.entries);
  if (entries.length === 0) {
    throwExpectedCliError(
      `At least one entry is required. Example: ${formatCliCommand("openclaw channels resolve --channel discord <name-or-id>")}.`,
    );
  }

  parseChannelSelector(opts.channel);
  const loadedRaw = await captureRuntimeConfigAsyncReader()();
  const requestedAgent = opts.agent?.trim();
  if (opts.agent !== undefined && !requestedAgent) {
    throwExpectedCliError("--agent must not be blank");
  }
  const agentId = requestedAgent ? resolveConfiguredAgentId(loadedRaw, requestedAgent) : undefined;
  const { effectiveConfig: cfg } = await resolveCommandConfigWithSecrets({
    config: loadedRaw,
    commandName: "channels resolve",
    targetIds: getChannelsCommandSecretTargetIds(),
    agentId,
    mode: "read_only_operational",
    runtime,
    autoEnable: true,
  });

  const explicitChannel = opts.channel?.trim();
  const resolvedExplicit = explicitChannel
    ? await resolveInstallableChannelPlugin({
        cfg,
        runtime,
        agentId,
        rawChannel: explicitChannel,
        allowInstall: false,
        supports: (plugin) => Boolean(plugin.resolver?.resolveTargets),
      })
    : null;
  if (explicitChannel && resolvedExplicit?.catalogEntry && !resolvedExplicit.plugin) {
    throwExpectedCliError(
      formatChannelPluginNotInstalledMessage({ id: resolvedExplicit.catalogEntry.id }),
    );
  }
  if (explicitChannel && !resolvedExplicit?.channelId) {
    const message = agentId
      ? `Unknown channel "${explicitChannel}". Check the channel ID in the workspace for agent "${agentId}". Run \`${formatCliCommand("openclaw channels list --all")}\` to see the shared channel inventory.`
      : formatUnknownChannelMessage({ channel: explicitChannel });
    throwExpectedCliError(formatCliOperatorError(message));
  }
  const selection = explicitChannel
    ? {
        channel: resolvedExplicit?.channelId,
        plugin: resolvedExplicit?.plugin,
      }
    : await resolveMessageChannelSelection({
        cfg,
        channel: opts.channel ?? null,
        agentId,
      });
  const plugin = selection.plugin;
  if (!plugin?.resolver?.resolveTargets) {
    const channelText = selection.channel ?? explicitChannel ?? "";
    throw new Error(
      formatUnsupportedChannelActionMessage({
        channel: channelText,
        action: "resolve",
      }),
    );
  }
  const preferredKind =
    !opts.kind || opts.kind === "auto" ? undefined : opts.kind === "user" ? "user" : "group";

  const byKind: Map<ChannelResolveKind, string[]> = preferredKind
    ? new Map([[preferredKind, entries]])
    : groupRecords(entries, (entry) => detectAutoKindForPlugin(entry, plugin));
  const resolved: ChannelResolveResult[] = [];
  for (const [kind, inputs] of byKind) {
    resolved.push(
      ...(await plugin.resolver.resolveTargets({
        cfg,
        accountId: opts.account ?? null,
        inputs,
        kind,
        runtime,
      })),
    );
  }
  const byInput = new Map(resolved.map((entry) => [entry.input, entry]));
  const orderedResults: ChannelResolveResult[] = preferredKind
    ? resolved
    : entries.map((input) => byInput.get(input) ?? { input, resolved: false });
  const results = orderedResults.map(({ input, resolved: isResolved, id, name, note }) => ({
    input,
    resolved: preferredKind ? isResolved : (isResolved ?? false),
    id,
    name,
    note,
  }));

  if (opts.json) {
    writeRuntimeJson(runtime, results);
    return;
  }

  for (const result of results) {
    if (result.resolved && result.id) {
      const name = result.name ? ` (${result.name})` : "";
      const note = result.note ? ` [${result.note}]` : "";
      runtime.log(`${result.input} -> ${result.id}${name}${note}`);
    } else {
      runtime.error(
        danger(`${result.input} -> unresolved${result.note ? ` (${result.note})` : ""}`),
      );
    }
  }
}
