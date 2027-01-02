import { realpath } from "node:fs/promises";
import path from "node:path";
import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { formatDocsLink } from "../../../packages/terminal-core/src/links.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import {
  hasConfiguredUnavailableCredentialStatus,
  hasResolvedCredentialValue,
} from "../../channels/account-snapshot-fields.js";
import { normalizeChatChannelId } from "../../channels/ids.js";
import { normalizeChannelId } from "../../channels/plugins/index.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../../channels/plugins/read-only.js";
import {
  resolveChannelAccountSnapshot,
  buildReadOnlySourceChannelAccountSnapshot,
} from "../../channels/plugins/status.js";
import { resolveCommandConfigWithSecrets } from "../../cli/command-config-resolution.js";
import { formatCliCommand } from "../../cli/command-format.js";
import { getConfiguredChannelsCommandSecretTargetIds } from "../../cli/command-secret-targets.js";
import { formatUnknownChannelMessage } from "../../cli/error-format.js";
import { throwExpectedCliError } from "../../cli/expected-cli-error.js";
import { prepareCliGatewayStateAccess } from "../../cli/gateway-rpc.runtime.js";
import { readConfigFileSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayRequestFunction } from "../../gateway/call-options.js";
import { isImplicitLocalGatewayTarget } from "../../gateway/call.js";
import { collectChannelStatusIssues } from "../../infra/channels-status-issues.js";
import { formatDurationCompact } from "../../infra/format-time/format-duration.js";
import { formatTimeAgo } from "../../infra/format-time/format-relative.ts";
import { formatPhoneNumberForCli } from "../../infra/phone-number-presentation.js";
import {
  listConfiguredAnnounceChannelIdsForConfig,
  listExplicitConfiguredChannelIdsForConfig,
} from "../../plugins/channel-plugin-ids.js";
import { normalizePluginsConfig } from "../../plugins/config-state.js";
import { resolvePluginControlPlaneWorkspace } from "../../plugins/control-plane-workspace.js";
import { resolveManifestOwnerBasePolicyBlock } from "../../plugins/manifest-owner-policy.js";
import {
  resolveMissingOfficialExternalChannelPluginRepairHints,
  resolveOfficialExternalPluginRepairHint,
} from "../../plugins/official-external-plugin-repair-hints.js";
import { type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { resolveTrustedChannelCatalogInput } from "../channel-setup/trusted-catalog.js";
import { requireValidConfigFileSnapshot } from "../config-validation.js";
import { parseChannelSelector } from "./channel-selector.js";
import {
  appendBaseUrlBit,
  appendEnabledConfiguredLinkedBits,
  appendModeBit,
  appendTokenSourceBits,
  buildChannelAccountLine,
  type ChatChannel,
  formatNoConfiguredChatChannelsLine,
} from "./shared.js";
import type { ChannelsStatusOptions, MissingPluginStatusLine } from "./status.js";

function formatEventLoopBits(value: unknown): string | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Record<string, unknown>;
  if (record.degraded !== true) {
    return null;
  }
  const reasons = Array.isArray(record.reasons)
    ? record.reasons.filter((reason): reason is string => typeof reason === "string")
    : [];
  const delayMaxMs = asFiniteNumber(record.delayMaxMs);
  const utilization = asFiniteNumber(record.utilization);
  const cpuCoreRatio = asFiniteNumber(record.cpuCoreRatio);
  const degradedSinceMs = asFiniteNumber(record.degradedSinceMs);
  const delayP99Ms = asFiniteNumber(record.delayP99Ms);
  return [
    degradedSinceMs != null
      ? `for ${formatDurationCompact(Math.max(0, degradedSinceMs)) ?? "0s"}`
      : null,
    delayP99Ms != null ? `(p99 ${Math.round(delayP99Ms)}ms)` : null,
    reasons.length ? `reasons=${reasons.join(",")}` : null,
    delayMaxMs != null ? `eventLoopDelayMaxMs=${Math.round(delayMaxMs)}` : null,
    utilization != null ? `eventLoopUtilization=${utilization}` : null,
    cpuCoreRatio != null ? `cpuCoreRatio=${cpuCoreRatio}` : null,
  ]
    .filter((part): part is string => Boolean(part))
    .join(" ");
}

function formatChannelStatusHints(
  heading: string,
  hints: readonly MissingPluginStatusLine[],
): string[] {
  return [theme.warn(heading), ...hints.map((hint) => `- ${hint.label}: ${hint.repairHint}`)];
}

export async function resolveGatewayMissingOfficialExternalPluginRepairHints(
  payload: Record<string, unknown>,
  request: GatewayRequestFunction,
  signal: AbortSignal,
): Promise<MissingPluginStatusLine[]> {
  const isLocal = await isImplicitLocalGatewayTarget({});
  signal.throwIfAborted();
  if (!isLocal) {
    return [];
  }
  await prepareCliGatewayStateAccess();
  signal.throwIfAborted();
  const snapshot = await readConfigFileSnapshot({ observe: false });
  signal.throwIfAborted();
  if (!snapshot.valid) {
    return [];
  }
  const { config } = snapshot;
  const reportedAccounts = new Map<string, unknown>(
    Object.entries(payload.channelAccounts ?? {}).map(([id, accounts]) => [
      id.toLowerCase(),
      accounts,
    ]),
  );
  // channelOrder also names channels whose status failed and has no channelAccounts entry.
  const gatewayChannelIds = new Set(
    [
      ...(Array.isArray(payload.channelOrder) ? payload.channelOrder : []),
      ...reportedAccounts.keys(),
    ].map((id) => String(id).toLowerCase()),
  );
  const channelIds = listExplicitConfiguredChannelIdsForConfig(config).filter((id) => {
    const accounts = reportedAccounts.get(id.toLowerCase());
    return accounts === undefined || (Array.isArray(accounts) && accounts.length === 0);
  });
  const candidates = channelIds.flatMap((channelId) => {
    const hint = resolveOfficialExternalPluginRepairHint(channelId);
    return hint?.channelId === channelId ? [hint] : [];
  });
  if (!candidates.length) {
    return [];
  }
  const gatewayConfig = await request<{
    path?: string;
    configRevisionHash?: string | null;
    appliedConfigHash?: string | null;
    runtimeConfig?: Pick<OpenClawConfig, "plugins">;
  }>("config.get", {}, { signal });
  signal.throwIfAborted();
  if (
    typeof gatewayConfig?.path !== "string" ||
    !path.isAbsolute(gatewayConfig.path) ||
    typeof gatewayConfig.configRevisionHash !== "string" ||
    !gatewayConfig.configRevisionHash ||
    gatewayConfig.configRevisionHash !== gatewayConfig.appliedConfigHash ||
    !gatewayConfig.runtimeConfig
  ) {
    return [];
  }
  if (snapshot.path !== gatewayConfig.path) {
    const [localPath, gatewayPath] = await Promise.all([
      realpath(snapshot.path),
      realpath(gatewayConfig.path),
    ]);
    signal.throwIfAborted();
    if (localPath !== gatewayPath) {
      return [];
    }
  }
  // The Gateway may resolve ${VAR} entries differently from this shell, so use its plugin policy.
  const normalizedConfig = normalizePluginsConfig(gatewayConfig.runtimeConfig.plugins);
  const missing = new Set(
    resolveMissingOfficialExternalChannelPluginRepairHints({
      config,
      channelIds: channelIds.filter((id) => !gatewayChannelIds.has(id.toLowerCase())),
    }).map((hint) => hint.pluginId),
  );
  return candidates.map((hint) => {
    const noAccount = {
      label: hint.label,
      repairHint: "Configured, but the Gateway reported no account.",
    };
    // The Gateway already has a plugin for this channel, so install and policy advice do not apply.
    if (gatewayChannelIds.has((hint.channelId ?? "").toLowerCase())) {
      return noAccount;
    }
    // Installing a plugin also adds it to plugins.allow, so an allowlist does not block the advice.
    const block = resolveManifestOwnerBasePolicyBlock({
      plugin: { id: hint.pluginId },
      normalizedConfig,
      allowRestrictiveAllowlistBypass: true,
    });
    if (!block) {
      return missing.has(hint.pluginId) ? hint : noAccount;
    }
    const setting =
      block === "plugins-disabled"
        ? "plugins.enabled=false"
        : block === "plugin-disabled"
          ? `plugins.entries.${hint.pluginId}.enabled=false`
          : "plugins.deny";
    return { label: hint.label, repairHint: `Configured, but blocked by ${setting}.` };
  });
}

export function formatGatewayChannelsStatusLines(
  payload: Record<string, unknown>,
  missingHints: readonly MissingPluginStatusLine[] = [],
): string[] {
  const lines: string[] = [];
  lines.push(theme.success("Gateway reachable."));
  const eventLoopLine = formatEventLoopBits(payload.eventLoop);
  if (eventLoopLine) {
    lines.push(theme.warn(`Gateway event loop degraded ${eventLoopLine}`));
  }
  const statusWarnings = Array.isArray(payload.warnings)
    ? payload.warnings
        .filter(
          (warning): warning is string => typeof warning === "string" && warning.trim().length > 0,
        )
        .slice(0, 50)
    : [];
  if (payload.partial === true || statusWarnings.length > 0) {
    lines.push(theme.warn("Channel status is partial:"));
    for (const warning of statusWarnings) {
      lines.push(`- ${warning.slice(0, 500)}`);
    }
    lines.push("");
  }
  const channelLabels =
    payload.channelLabels && typeof payload.channelLabels === "object"
      ? (payload.channelLabels as Record<string, unknown>)
      : {};
  const accountLines = (provider: ChatChannel, accounts: Array<Record<string, unknown>>) =>
    accounts.map((account) => {
      const bits: string[] = [];
      appendEnabledConfiguredLinkedBits(bits, account);
      if (typeof account.running === "boolean") {
        bits.push(account.running ? "running" : "stopped");
      }
      if (typeof account.connected === "boolean") {
        bits.push(account.connected ? "connected" : "disconnected");
      }
      for (const [key, label] of [
        ["lastInboundAt", "in"],
        ["lastOutboundAt", "out"],
        ["lastTransportActivityAt", "transport"],
      ] as const) {
        const timestamp = asFiniteNumber(account[key]);
        if (timestamp) {
          bits.push(`${label}:${formatTimeAgo(Date.now() - timestamp)}`);
        }
      }
      appendModeBit(bits, account);
      const bot = account.bot as { username?: string | null } | undefined;
      const probeBot = (account.probe as { bot?: { username?: string | null } } | undefined)?.bot;
      const botUsername = normalizeOptionalString(bot?.username ?? probeBot?.username);
      if (botUsername) {
        bits.push(`bot:${botUsername.startsWith("@") ? botUsername : `@${botUsername}`}`);
      }
      if (typeof account.dmPolicy === "string" && account.dmPolicy.length > 0) {
        bits.push(`dm:${account.dmPolicy}`);
      }
      if (Array.isArray(account.allowFrom) && account.allowFrom.length > 0) {
        const allowFrom = account.allowFrom
          .slice(0, 2)
          .map((entry) => formatPhoneNumberForCli(String(entry)));
        bits.push(`allow:${allowFrom.join(",")}`);
      }
      appendTokenSourceBits(bits, account);
      const application = account.application as
        | { intents?: { messageContent?: string } }
        | undefined;
      const messageContent = application?.intents?.messageContent;
      if (
        typeof messageContent === "string" &&
        messageContent.length > 0 &&
        messageContent !== "enabled"
      ) {
        bits.push(`intents:content=${messageContent}`);
      }
      if (account.allowUnmentionedGroups === true) {
        bits.push("groups:unmentioned");
      }
      if (typeof account.healthState === "string" && account.healthState) {
        bits.push(`health:${account.healthState}`);
      }
      appendBaseUrlBit(bits, account);
      const probe = account.probe as { ok?: boolean } | undefined;
      if (probe && typeof probe.ok === "boolean") {
        bits.push(probe.ok ? "works" : "check failed");
      }
      const audit = account.audit as { ok?: boolean } | undefined;
      if (audit && typeof audit.ok === "boolean") {
        bits.push(audit.ok ? "audit ok" : "audit failed");
      }
      const rawChannelLabel = channelLabels[provider];
      return buildChannelAccountLine(provider, account, bits, {
        channelLabel: typeof rawChannelLabel === "string" ? rawChannelLabel : provider,
      });
    });

  const accountsByChannel = payload.channelAccounts as Record<string, unknown> | undefined;
  const accountLinesStart = lines.length;
  for (const channelId of Object.keys(accountsByChannel ?? {}).toSorted()) {
    const accounts = accountsByChannel?.[channelId];
    if (Array.isArray(accounts) && accounts.length > 0) {
      lines.push(...accountLines(channelId, accounts));
    }
  }
  if (missingHints.length > 0) {
    if (lines.length > accountLinesStart) {
      lines.push("");
    }
    lines.push(
      ...formatChannelStatusHints("Configured channels without reported accounts:", missingHints),
    );
  } else if (lines.length === accountLinesStart) {
    lines.push(theme.muted(formatNoConfiguredChatChannelsLine()));
  }

  lines.push("");
  const issues = collectChannelStatusIssues(payload);
  if (issues.length > 0) {
    lines.push(theme.warn("Warnings:"));
    for (const issue of issues) {
      lines.push(
        `- ${issue.channel} ${issue.accountId}: ${issue.message}${issue.fix ? ` (${issue.fix})` : ""}`,
      );
    }
    lines.push(`- Run: ${formatCliCommand("openclaw doctor")}`);
    lines.push("");
  }
  lines.push(
    `Tip: ${formatDocsLink("/cli/status", "status --deep")} adds gateway health checks to status output (requires a reachable gateway).`,
  );
  return lines;
}

export async function renderChannelsStatusFallback(params: {
  opts: ChannelsStatusOptions;
  runtime: RuntimeEnv;
  safeError: string;
  gatewayAuthUnavailable: boolean;
  expectedErrorOutput?: string;
  signal?: AbortSignal;
}): Promise<void> {
  const { opts, runtime, safeError, gatewayAuthUnavailable, expectedErrorOutput, signal } = params;
  signal?.throwIfAborted();
  const channel = normalizeOptionalLowercaseString(parseChannelSelector(opts.channel));
  const fallbackReason = gatewayAuthUnavailable
    ? "Gateway auth unavailable; showing config-only status."
    : "Gateway not reachable; showing config-only status.";
  if (!opts.json) {
    runtime.error(
      expectedErrorOutput ??
        `${gatewayAuthUnavailable ? "Gateway auth unavailable" : "Gateway not reachable"}: ${safeError}`,
    );
  }
  await prepareCliGatewayStateAccess();
  signal?.throwIfAborted();
  const snapshot = await requireValidConfigFileSnapshot(runtime, { observe: false });
  signal?.throwIfAborted();
  if (!snapshot) {
    return;
  }
  const sourceConfig = snapshot.config;
  const { resolvedConfig: cfg } = await resolveCommandConfigWithSecrets({
    config: sourceConfig,
    commandName: "channels status",
    targetIds: getConfiguredChannelsCommandSecretTargetIds(sourceConfig),
    mode: "read_only_status",
    runtime,
  });
  signal?.throwIfAborted();
  const mode = sourceConfig.gateway?.mode === "remote" ? "remote" : "local";
  const known =
    channel &&
    (normalizeChannelId(channel) ??
      normalizeChatChannelId(channel) ??
      [sourceConfig, cfg]
        .flatMap(listExplicitConfiguredChannelIdsForConfig)
        .find((id) => normalizeOptionalLowercaseString(id) === channel) ??
      resolveTrustedChannelCatalogInput(channel, {
        cfg: sourceConfig,
        workspaceDir: resolvePluginControlPlaneWorkspace({
          config: sourceConfig,
          env: process.env,
        }).workspaceDir,
        env: process.env,
      })?.id);
  const requestedChannel = normalizeOptionalLowercaseString(known) ?? channel;
  const matches = (id: string) =>
    !requestedChannel || normalizeOptionalLowercaseString(id) === requestedChannel;
  const needsLookup = channel && !known;
  const plugins = (
    opts.json && !needsLookup
      ? []
      : await listReadOnlyChannelPluginsForConfigAsync(cfg, {
          activationSourceConfig: sourceConfig,
          includeSetupFallbackPlugins: true,
        })
  ).filter((plugin) => matches(plugin.id));
  if (needsLookup && !plugins.length) {
    throwExpectedCliError(formatUnknownChannelMessage({ channel }));
  }
  if (opts.json) {
    writeRuntimeJson(runtime, {
      gatewayReachable: false,
      error: safeError,
      gatewayAuthUnavailable,
      configOnly: true,
      config: { path: snapshot.path, mode },
      configuredChannels: listConfiguredAnnounceChannelIdsForConfig({
        config: cfg,
        activationSourceConfig: sourceConfig,
        env: process.env,
      }).filter(matches),
    });
    return;
  }
  const lines = [theme.warn(fallbackReason)];
  if (snapshot.path) {
    lines.push(`Config: ${snapshot.path}`);
  }
  lines.push(`Mode: ${mode}`, "");
  const visibleChannelIds = new Set<string>();
  const statusLinesStart = lines.length;
  for (const plugin of plugins) {
    visibleChannelIds.add(plugin.id);
    for (const accountId of plugin.config.listAccountIds(cfg)) {
      const sourceSnapshot = await buildReadOnlySourceChannelAccountSnapshot({
        plugin,
        cfg: sourceConfig,
        accountId,
      });
      signal?.throwIfAborted();
      const resolvedSnapshot = await resolveChannelAccountSnapshot({ plugin, cfg, accountId });
      signal?.throwIfAborted();
      const accountSnapshot =
        sourceSnapshot &&
        hasConfiguredUnavailableCredentialStatus(sourceSnapshot) &&
        (!hasResolvedCredentialValue(resolvedSnapshot) ||
          (sourceSnapshot.configured === true && resolvedSnapshot.configured === false))
          ? sourceSnapshot
          : resolvedSnapshot;
      const bits: string[] = [];
      appendEnabledConfiguredLinkedBits(bits, accountSnapshot);
      appendModeBit(bits, accountSnapshot);
      appendTokenSourceBits(bits, accountSnapshot);
      appendBaseUrlBit(bits, accountSnapshot);
      lines.push(
        buildChannelAccountLine(plugin.id, accountSnapshot, bits, {
          channelLabel: plugin.meta.label ?? plugin.id,
        }),
      );
    }
  }
  const missingChannelIds = [
    ...new Set([
      ...listExplicitConfiguredChannelIdsForConfig(sourceConfig),
      ...listExplicitConfiguredChannelIdsForConfig(cfg),
    ]),
  ].filter((channelId) => matches(channelId) && !visibleChannelIds.has(channelId));
  const missingHints = resolveMissingOfficialExternalChannelPluginRepairHints({
    config: cfg,
    activationSourceConfig: sourceConfig,
    channelIds: missingChannelIds,
  });
  if (missingHints.length > 0) {
    lines.push("", ...formatChannelStatusHints("Missing official external plugins:", missingHints));
  }
  if (lines.length === statusLinesStart) {
    lines.push(theme.muted(formatNoConfiguredChatChannelsLine()));
  }
  lines.push(
    "",
    `Tip: ${formatDocsLink("/cli/status", "status --deep")} adds gateway health checks to status output (requires a reachable gateway).`,
  );
  runtime.log(lines.join("\n"));
}
