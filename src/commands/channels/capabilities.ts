import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { resolveChannelAccount } from "../../channels/account-resolution.js";
import { resolveChannelDefaultAccountId } from "../../channels/plugins/helpers.js";
import {
  createMessageActionDiscoveryContext,
  resolveMessageActionDiscoveryForPluginAsync,
} from "../../channels/plugins/message-action-discovery.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../../channels/plugins/read-only.js";
import { hasChannelMessageSender } from "../../channels/message/adapter.js";
import { resolveThreadActions } from "../../channels/plugins/thread-actions.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type {
  ChannelCapabilities,
  ChannelCapabilitiesDiagnostics,
  ChannelCapabilitiesDisplayLine,
  ChannelThreadActions,
  ChannelThreadingAdapter,
} from "../../channels/plugins/types.public.js";
import { resolveCommandConfigWithSecrets } from "../../cli/command-config-resolution.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { getChannelsCommandSecretTargetIds } from "../../cli/command-secret-targets.js";
import { formatUnknownChannelMessage } from "../../cli/error-format.js";
import { ExpectedCliError } from "../../cli/expected-cli-error.js";
import { parseTimeoutMsWithFallback } from "../../cli/parse-timeout.js";
import { getCliPluginInvocationResources } from "../../cli/runtime-cleanup-scope.js";
import { captureRuntimeConfigAsyncReader, type OpenClawConfig } from "../../config/config.js";
import { danger } from "../../globals.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { runCliPluginInspection } from "../../plugins/plugin-instance-invocation.js";
import { getPluginValueInstance } from "../../plugins/plugin-instance-scope.js";
import { defaultRuntime, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { ABSOLUTE_DEADLINE_EXPIRED, awaitWithinDeadline } from "../../utils/absolute-deadline.js";
import { resolveInstallableChannelPlugin } from "../channel-setup/channel-plugin-resolution.js";
import {
  requireValidConfigFileSnapshot,
  requireValidConfigForWrite,
} from "../config-validation.js";
import { persistChannelPluginConfig } from "./plugin-config-persistence.js";
import { formatChannelAccountLabel } from "./shared.js";

const CHANNEL_CAPABILITIES_TIMEOUT_MAX_MS = 30_000;

async function runChannelCapabilitiesCheck<T>(params: {
  timeoutMs: number;
  callback: object;
  run: () => T | Promise<T>;
  failure: (error: unknown, timedOut: boolean) => T;
}): Promise<T> {
  try {
    const deadline = performance.now() + params.timeoutMs;
    const instance = getCliPluginInvocationResources() && getPluginValueInstance(params.callback);
    const run = async (expire?: () => void) => {
      const result = await awaitWithinDeadline(
        async () => params.run(),
        deadline,
        () => performance.now(),
      );
      if (result === ABSOLUTE_DEADLINE_EXPIRED) {
        expire?.();
      }
      return result;
    };
    const result = await (instance ? runCliPluginInspection(instance, run) : run());
    return result === ABSOLUTE_DEADLINE_EXPIRED ? params.failure(undefined, true) : result;
  } catch (error) {
    return params.failure(error, false);
  }
}

function formatSupport(capabilities?: ChannelCapabilities) {
  if (!capabilities) {
    return "unknown";
  }
  const bits: string[] = [];
  if (capabilities.chatTypes?.length) {
    bits.push(`chatTypes=${capabilities.chatTypes.join(",")}`);
  }
  for (const capability of [
    "polls",
    "reactions",
    "edit",
    "unsend",
    "reply",
    "effects",
    "groupManagement",
    "threads",
    "media",
    "nativeCommands",
    "blockStreaming",
  ] as const) {
    if (capabilities[capability]) {
      bits.push(capability);
    }
  }
  return bits.length ? bits.join(" ") : "none";
}

function formatGenericProbeLines(probe: unknown): ChannelCapabilitiesDisplayLine[] {
  if (!probe || typeof probe !== "object") {
    return [];
  }
  const probeObj = probe as Record<string, unknown>;
  const ok = typeof probeObj.ok === "boolean" ? probeObj.ok : undefined;
  if (ok === true) {
    return [{ text: "Check: ok" }];
  }
  if (ok === false) {
    const error =
      typeof probeObj.error === "string" && probeObj.error ? ` (${probeObj.error})` : "";
    return [{ text: `Check: failed${error}`, tone: "error" }];
  }
  return [];
}

function renderDisplayLine(line: ChannelCapabilitiesDisplayLine) {
  const text = sanitizeTerminalText(line.text);
  switch (line.tone) {
    case "muted":
    case "success":
    case "warn":
    case "error":
      return theme[line.tone](text);
    default:
      return text;
  }
}

async function resolveCapabilitiesRuntimeConfig(config: OpenClawConfig, runtime: RuntimeEnv) {
  return (
    await resolveCommandConfigWithSecrets({
      config,
      commandName: "channels",
      targetIds: getChannelsCommandSecretTargetIds(),
      runtime,
    })
  ).effectiveConfig;
}

export async function channelsCapabilitiesCommand(
  opts: {
    agent?: string;
    channel?: string;
    account?: string;
    target?: string;
    timeout?: string;
    json?: boolean;
  },
  runtime: RuntimeEnv = defaultRuntime,
) {
  const rawChannel = normalizeLowercaseStringOrEmpty(opts.channel);
  const canInstall = Boolean(rawChannel && rawChannel !== "all");
  const writeSnapshot = canInstall ? await requireValidConfigForWrite(runtime) : null;
  const configSnapshot = canInstall
    ? writeSnapshot?.snapshot
    : await requireValidConfigFileSnapshot(runtime);
  if (!configSnapshot) {
    return;
  }
  let cfg = await resolveCapabilitiesRuntimeConfig(configSnapshot.config, runtime);
  const timeoutMs = Math.min(
    parseTimeoutMsWithFallback(opts.timeout, 10_000, { invalidType: "error" }),
    CHANNEL_CAPABILITIES_TIMEOUT_MAX_MS,
  );
  const rawTarget = normalizeOptionalString(opts.target) ?? "";

  if ((!rawChannel || rawChannel === "all") && (opts.account || rawTarget)) {
    const option = opts.account ? "--account" : "--target";
    const message = `${option} requires a specific --channel. Run ${formatCliCommand("openclaw channels list")} to choose one.`;
    throw new ExpectedCliError({ message, humanOutput: danger(message), machineOutput: message });
  }

  const plugins = await listReadOnlyChannelPluginsForConfigAsync(cfg, {
    includeSetupFallbackPlugins: true,
  });
  let selected = plugins;
  if (canInstall) {
    const resolved = await resolveInstallableChannelPlugin({
      cfg: configSnapshot.sourceConfig,
      runtime,
      agentId: opts.agent,
      rawChannel,
      allowInstall: true,
    });
    if (resolved.configChanged) {
      await persistChannelPluginConfig({
        cfg: resolved.cfg,
        pluginInstalled: resolved.pluginInstalled,
        baseHash: configSnapshot.hash,
        writeOptions: writeSnapshot?.writeOptions,
        runtime,
      });
      cfg = await resolveCapabilitiesRuntimeConfig(
        await captureRuntimeConfigAsyncReader()(),
        runtime,
      );
    }
    selected = resolved.plugin ? [resolved.plugin] : [];
  }

  if (selected.length === 0) {
    if (!canInstall) {
      if (opts.json) {
        writeRuntimeJson(runtime, { channels: [] });
        return;
      }
      runtime.log(
        theme.muted(
          `No configured channel capabilities found. Run ${formatCliCommand(
            "openclaw channels list --all",
          )} to see available channels.`,
        ),
      );
      return;
    }
    const message = formatUnknownChannelMessage({ channel: rawChannel });
    throw new ExpectedCliError({ message, humanOutput: danger(message), machineOutput: message });
  }

  const reports: {
    plugin: ChannelPlugin;
    channel: string;
    accountId: string;
    accountName?: string;
    configured?: boolean;
    enabled?: boolean;
    support?: ChannelCapabilities;
    actions: string[];
    threadActions: ChannelThreadActions;
    threadDiscovery?: ChannelThreadingAdapter["discovery"];
    threadAddressing?: ChannelThreadingAdapter["threadAddressing"];
    probe?: unknown;
    diagnostics?: ChannelCapabilitiesDiagnostics;
  }[] = [];
  for (const plugin of selected) {
    const accountOverride = normalizeOptionalString(opts.account);
    const target = rawTarget || undefined;
    const accountIds = accountOverride
      ? [accountOverride]
      : (() => {
          const ids = plugin.config.listAccountIds(cfg);
          return ids.length > 0
            ? ids
            : [resolveChannelDefaultAccountId({ plugin, cfg, accountIds: ids })];
        })();

    for (const accountId of accountIds) {
      const resolvedAccount = await resolveChannelAccount({ plugin, cfg, accountId });
      const configured = plugin.config.isConfigured
        ? await plugin.config.isConfigured(resolvedAccount, cfg)
        : Boolean(resolvedAccount);
      const enabled = plugin.config.isEnabled
        ? plugin.config.isEnabled(resolvedAccount, cfg)
        : (resolvedAccount as { enabled?: boolean }).enabled !== false;
      let probe: unknown;
      const status = configured && enabled ? plugin.status : undefined;
      const probeAccount = status?.probeAccount;
      if (probeAccount) {
        probe = await runChannelCapabilitiesCheck({
          timeoutMs,
          callback: probeAccount,
          failure: (error, timedOut) =>
            timedOut
              ? { ok: false, timedOut: true, error: `check timed out after ${timeoutMs}ms` }
              : { ok: false, error: formatErrorMessage(error) },
          run: () =>
            probeAccount.call(status, {
              account: resolvedAccount,
              timeoutMs,
              cfg,
            }),
        });
      }

      const buildDiagnostics = status?.buildCapabilitiesDiagnostics;
      const diagnostics = buildDiagnostics
        ? await runChannelCapabilitiesCheck<ChannelCapabilitiesDiagnostics | undefined>({
            timeoutMs,
            callback: buildDiagnostics,
            failure: (error, timedOut) => ({
              lines: [
                {
                  text: timedOut
                    ? `Diagnostics: timed out after ${timeoutMs}ms`
                    : `Diagnostics: failed (${formatErrorMessage(error)})`,
                  tone: "error",
                },
              ],
              ...(timedOut ? { details: { timedOut: true } } : {}),
            }),
            run: () =>
              buildDiagnostics.call(status, {
                account: resolvedAccount,
                timeoutMs,
                cfg,
                probe,
                target,
              }),
          })
        : undefined;
      const discoveredActions = (
        await resolveMessageActionDiscoveryForPluginAsync({
          pluginId: plugin.id,
          actions: plugin.actions,
          context: createMessageActionDiscoveryContext({
            cfg,
            accountId,
          }),
          includeActions: true,
        })
      ).actions;
      const available = [
        ...discoveredActions,
        ...(plugin.actions?.describeOperatorThreadActions?.({ cfg, accountId }) ?? []),
      ];
      if (!plugin.actions && hasChannelMessageSender(plugin)) {
        available.push("send");
      }
      const threadActions: ChannelThreadActions = configured && enabled
        ? resolveThreadActions(available, plugin.threading?.operations)
        : {};
      const actions = Array.from(new Set<string>(["send", "broadcast", ...available]));

      reports.push({
        plugin,
        channel: plugin.id,
        accountId,
        accountName:
          typeof (resolvedAccount as { name?: string }).name === "string"
            ? normalizeOptionalString((resolvedAccount as { name?: string }).name)
            : undefined,
        configured,
        enabled,
        support: plugin.capabilities,
        probe,
        actions,
        threadActions,
        threadDiscovery: threadActions.list ? plugin.threading?.discovery : undefined,
        threadAddressing: threadActions.reply ? plugin.threading?.threadAddressing : undefined,
        diagnostics,
      });
    }
  }

  if (opts.json) {
    writeRuntimeJson(runtime, { channels: reports });
    return;
  }

  const lines: string[] = [];
  for (const report of reports) {
    const label = formatChannelAccountLabel({
      channel: report.channel,
      accountId: report.accountId,
      name: report.accountName,
      channelLabel: report.plugin.meta.label ?? report.channel,
      channelStyle: theme.accent,
      accountStyle: theme.heading,
    });
    lines.push(theme.heading(label));
    lines.push(`Support: ${formatSupport(report.support)}`);
    lines.push(`Actions: ${report.actions.join(", ")}`);
    const threads = Object.entries(report.threadActions);
    if (threads.length) {
      lines.push(
        `Thread actions: ${threads.map(([operation, action]) => `${operation}=${action}`).join(", ")}`,
      );
    }
    if (report.configured === false || report.enabled === false) {
      const configuredLabel = report.configured === false ? "not configured" : "configured";
      const enabledLabel = report.enabled === false ? "disabled" : "enabled";
      lines.push(`Status: ${configuredLabel}, ${enabledLabel}`);
    }
    const formattedProbeLines = report.plugin.status?.formatCapabilitiesProbe?.({
      probe: report.probe,
    });
    const probeLines = formattedProbeLines?.length
      ? formattedProbeLines
      : formatGenericProbeLines(report.probe);
    if (probeLines.length > 0) {
      lines.push(...probeLines.map(renderDisplayLine));
    } else if (report.configured && report.enabled) {
      lines.push(theme.muted("Check: unavailable"));
    }
    if (report.diagnostics?.lines?.length) {
      lines.push(...report.diagnostics.lines.map(renderDisplayLine));
    }
    lines.push("");
  }

  runtime.log(lines.join("\n").trimEnd());
}
