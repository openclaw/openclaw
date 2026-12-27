import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { formatDocsLink } from "../../../packages/terminal-core/src/links.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { projectSafeChannelAccountSnapshotFields } from "../../channels/account-snapshot-fields.js";
import { isChannelVisibleInConfiguredLists } from "../../channels/plugins/exposure.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../../channels/plugins/read-only.js";
import { resolveChannelAccountSnapshot } from "../../channels/plugins/status.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelAccountSnapshot } from "../../channels/plugins/types.public.js";
import { normalizeRuntimeChannelAccountSnapshots } from "../../channels/status/read-model.js";
import { resolveTimeoutMs } from "../../config/timeout-defaults.js";
import { callGateway } from "../../gateway/call.js";
import { resolvePluginControlPlaneWorkspace } from "../../plugins/control-plane-workspace.js";
import { resolveMissingOfficialExternalChannelPluginRepairHints } from "../../plugins/official-external-plugin-repair-hints.js";
import { resolvePluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import { listPluginContributionIds } from "../../plugins/plugin-registry.js";
import { defaultRuntime, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { isAccountEnabled } from "../../shared/account-enabled.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { listTrustedChannelPluginCatalogEntries } from "../channel-setup/trusted-catalog.js";
import {
  formatChannelAccountLabel,
  NO_CONFIGURED_CHAT_CHANNELS_LINE,
  requireValidChannelConfig,
} from "./shared.js";

async function readGatewayChannelStatus(signal?: AbortSignal) {
  try {
    return await callGateway({
      method: "channels.status",
      params: {
        probe: false,
        timeoutMs: resolveTimeoutMs("commands.list.gateway-channel-status", 5_000),
      },
      timeoutMs: resolveTimeoutMs("commands.list.gateway-channel-status", 5_000),
      signal,
    });
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

function formatEnabled(value: boolean | undefined): string {
  return value === false ? theme.error("disabled") : theme.success("enabled");
}

function hasSavedChannelSettings(value: unknown): boolean {
  return Object.keys(asOptionalRecord(value) ?? {}).some(
    (key) => key !== "enabled" && key !== "accounts",
  );
}

function formatPresence(label: string, value: boolean): string {
  return value ? theme.success(label) : theme.warn(`not ${label}`);
}

function formatSource(label: string, source?: string, status?: string): string {
  const value = source || "none";
  const formatted =
    value === "none"
      ? theme.error(value)
      : status === "configured_unavailable"
        ? theme.warn(`${value}-unavailable`)
        : value === "env"
          ? theme.accent(value)
          : theme.success(value);
  return `${label}=${formatted}`;
}

function formatAccountLine(params: {
  plugin: ChannelPlugin;
  snapshot: ChannelAccountSnapshot;
  installed: boolean;
}): string {
  const { plugin: channel, snapshot, installed } = params;
  const label = formatChannelAccountLabel({
    channel: channel.id,
    accountId: snapshot.accountId,
    name: snapshot.name,
    channelLabel: channel.meta.label ?? channel.id,
    channelStyle: theme.accent,
    accountStyle: theme.heading,
  });
  const bits = [formatPresence("installed", installed)];
  if (isChannelVisibleInConfiguredLists(channel.meta) && typeof snapshot.configured === "boolean") {
    bits.push(formatPresence("configured", snapshot.configured));
  }
  if (typeof snapshot.enabled === "boolean") {
    bits.push(formatEnabled(snapshot.enabled));
  }
  if (snapshot.linked !== undefined) {
    bits.push(formatPresence("linked", snapshot.linked));
  }
  if (snapshot.tokenSource) {
    bits.push(formatSource("token", snapshot.tokenSource, snapshot.tokenStatus));
  }
  if (snapshot.botTokenSource) {
    bits.push(formatSource("bot", snapshot.botTokenSource, snapshot.botTokenStatus));
  }
  if (snapshot.appTokenSource) {
    bits.push(formatSource("app", snapshot.appTokenSource, snapshot.appTokenStatus));
  }
  if (snapshot.baseUrl) {
    bits.push(`base=${theme.muted(snapshot.baseUrl)}`);
  }
  return `- ${label}: ${bits.join(", ")}`;
}

export async function channelsListCommand(
  opts: {
    json?: boolean;
    all?: boolean;
  },
  runtime: RuntimeEnv = defaultRuntime,
) {
  const signal = getAsyncWorkSignal();
  signal?.throwIfAborted();
  const cfg = await requireValidChannelConfig(runtime);
  if (!cfg) {
    return;
  }
  const showAll = opts.all === true;
  const workspace = resolvePluginControlPlaneWorkspace({
    config: cfg,
    env: process.env,
  });
  const workspaceDir = workspace.workspaceDir;
  const metadataSnapshot = resolvePluginMetadataSnapshot({
    config: cfg,
    ...(workspaceDir ? { workspaceDir } : {}),
    env: process.env,
    allowWorkspaceScopedCurrent: true,
  });

  const plugins = await listReadOnlyChannelPluginsForConfigAsync(cfg, {
    includeDisabledConfiguredChannels: true,
    ...(!opts.json ? { includeSetupFallbackPlugins: true } : {}),
    metadataSnapshot,
  });
  const catalogEntries = listTrustedChannelPluginCatalogEntries({
    cfg,
    ...(workspaceDir ? { workspaceDir } : {}),
    ...(metadataSnapshot.discovery ? { discovery: metadataSnapshot.discovery } : {}),
    ...(metadataSnapshot.index.installRecords
      ? { installRecords: metadataSnapshot.index.installRecords }
      : {}),
  });
  const runtimeAccountsByChannel =
    opts.json === true
      ? new Map<string, ChannelAccountSnapshot[]>()
      : normalizeRuntimeChannelAccountSnapshots(await readGatewayChannelStatus(signal));
  signal?.throwIfAborted();
  const manifestInstalledChannelIds = new Set<string>(
    listPluginContributionIds({
      contribution: "channels",
      includeDisabled: true,
      lookUpTable: metadataSnapshot,
    }),
  );
  const installedByChannelId = new Map(
    catalogEntries.map((entry) => [entry.id, manifestInstalledChannelIds.has(entry.id)]),
  );
  const isInstalled = (channelId: string): boolean => installedByChannelId.get(channelId) ?? true;

  const accountLines: string[] = [];
  const accountIdsByPlugin = new Map(
    plugins.map((plugin) => [plugin.id, plugin.config.listAccountIds(cfg) ?? []]),
  );
  const renderedPlugins = plugins.filter(
    (plugin) =>
      (accountIdsByPlugin.get(plugin.id)?.length ?? 0) > 0 ||
      !isAccountEnabled(cfg.channels?.[plugin.id]) ||
      (showAll && isChannelVisibleInConfiguredLists(plugin.meta)),
  );
  const renderedChannelIds = new Set(renderedPlugins.map((plugin) => plugin.id));

  for (const plugin of opts.json ? [] : renderedPlugins) {
    const accountIds = accountIdsByPlugin.get(plugin.id) ?? [];
    const disabled = !isAccountEnabled(cfg.channels?.[plugin.id]);
    if (
      disabled &&
      (accountIds.length === 0 || hasSavedChannelSettings(cfg.channels?.[plugin.id]))
    ) {
      accountLines.push(
        `- ${theme.accent(sanitizeTerminalText(plugin.meta.label ?? plugin.id))}: ${formatPresence("installed", isInstalled(plugin.id))}, ${formatEnabled(false)}`,
      );
    }
    let snapshots: ChannelAccountSnapshot[];
    if (accountIds.length > 0 || disabled) {
      const runtimeAccounts = disabled ? [] : (runtimeAccountsByChannel.get(plugin.id) ?? []);
      snapshots = [];
      for (const accountId of uniqueStrings([
        ...accountIds,
        ...runtimeAccounts.map((account) => account.accountId),
      ])) {
        snapshots.push(
          runtimeAccounts.find((account) => account.accountId === accountId) ??
            (disabled
              ? {
                  ...projectSafeChannelAccountSnapshotFields(
                    plugin.config.resolveAccount(cfg, accountId),
                  ),
                  accountId,
                  configured: true,
                  enabled: false,
                }
              : await resolveChannelAccountSnapshot({ plugin, cfg, accountId })),
        );
      }
    } else {
      const snapshot = await resolveChannelAccountSnapshot({ plugin, cfg, accountId: "default" });
      const runtimeSnapshot = runtimeAccountsByChannel
        .get(plugin.id)
        ?.find((account) => account.accountId === "default");
      snapshots = [runtimeSnapshot ?? snapshot];
    }
    for (const snapshot of snapshots) {
      accountLines.push(formatAccountLine({ plugin, snapshot, installed: isInstalled(plugin.id) }));
    }
  }

  const catalogOnlyEntries = catalogEntries.filter((entry) => !renderedChannelIds.has(entry.id));
  const repairHintsByChannelId = new Map(
    resolveMissingOfficialExternalChannelPluginRepairHints({
      config: cfg,
      channelIds: catalogOnlyEntries.map((entry) => entry.id),
      ...(workspaceDir ? { workspaceDir } : {}),
      manifestRecords: metadataSnapshot.plugins,
    }).map((hint) => [hint.channelId, hint]),
  );
  const catalogOnlyLines = catalogOnlyEntries
    .map((entry) => {
      const hint = repairHintsByChannelId.get(entry.id);
      return {
        entry,
        installed: isInstalled(entry.id),
        configured: Boolean(hint),
        repairHint: hint ? `run ${hint.installCommand} or ${hint.doctorFixCommand}` : undefined,
      };
    })
    .filter((line) => showAll || line.configured);

  if (opts.json) {
    type JsonChannelEntry = {
      accounts: string[];
      label: string;
      docsPath?: string;
      installed: boolean;
      enabled?: false;
      origin: "configured" | "available" | "installable";
    };
    const chat: Record<string, JsonChannelEntry> = {};
    const catalogById = new Map(catalogEntries.map((entry) => [entry.id, entry]));
    for (const plugin of renderedPlugins) {
      const accountIds = accountIdsByPlugin.get(plugin.id) ?? [];
      const installed = isInstalled(plugin.id);
      const catalog = catalogById.get(plugin.id);
      const metadata = {
        label: catalog?.meta.label ?? plugin.meta.label,
        ...(catalog?.officialDocsPath ? { docsPath: catalog.officialDocsPath } : {}),
      };
      chat[plugin.id] = {
        accounts: accountIds,
        ...metadata,
        installed,
        origin:
          accountIds.length > 0 || !isAccountEnabled(cfg.channels?.[plugin.id])
            ? "configured"
            : "available",
        ...(!isAccountEnabled(cfg.channels?.[plugin.id]) ? { enabled: false as const } : {}),
      };
    }
    for (const line of catalogOnlyLines) {
      chat[line.entry.id] = {
        accounts: [],
        label: line.entry.meta.label,
        ...(line.entry.officialDocsPath ? { docsPath: line.entry.officialDocsPath } : {}),
        installed: line.installed,
        origin: line.configured ? "configured" : line.installed ? "available" : "installable",
      };
    }
    writeRuntimeJson(runtime, {
      chat,
      ...(workspace.diagnostic ? { diagnostics: [workspace.diagnostic] } : {}),
    });
    return;
  }

  const lines: string[] = [];
  lines.push(theme.heading("Chat channels:"));
  if (workspace.diagnostic) {
    lines.push(theme.warn(`- ${workspace.diagnostic.message}`));
  }
  if (accountLines.length === 0 && catalogOnlyLines.length === 0) {
    lines.push(
      theme.muted(showAll ? "- no chat channels found" : NO_CONFIGURED_CHAT_CHANNELS_LINE),
    );
  } else {
    lines.push(...accountLines);
    for (const { entry, installed, configured, repairHint } of catalogOnlyLines) {
      const bits = [
        formatPresence("installed", installed),
        formatPresence("configured", configured),
        formatEnabled(false),
      ];
      if (repairHint) {
        bits.push(repairHint);
      }
      lines.push(
        `- ${theme.accent(sanitizeTerminalText(entry.meta.label ?? entry.id))}: ${bits.join(", ")}`,
      );
    }
  }

  runtime.log(lines.join("\n"));

  runtime.log("");
  runtime.log(
    theme.muted(
      "Model provider usage moved out of `channels list` — see `openclaw status` or `openclaw models list`.",
    ),
  );
  runtime.log(`Docs: ${formatDocsLink("/gateway/configuration", "gateway/configuration")}`);
}
