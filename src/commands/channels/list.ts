import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { uniqueStrings } from "@openclaw/normalization-core/string-normalization";
import { formatDocsLink } from "../../../packages/terminal-core/src/links.js";
import { sanitizeTerminalText } from "../../../packages/terminal-core/src/safe-text.js";
import { theme } from "../../../packages/terminal-core/src/theme.js";
import { isChannelConfigMetadataKey } from "../../channels/config-metadata.js";
import { hasConfiguredAccountValue } from "../../channels/plugins/account-helpers.js";
import type { ChannelPluginCatalogEntry } from "../../channels/plugins/catalog.js";
import { isChannelVisibleInConfiguredLists } from "../../channels/plugins/exposure.js";
import { listReadOnlyChannelPluginsForConfigAsync } from "../../channels/plugins/read-only.js";
import { resolveChannelAccountSnapshot } from "../../channels/plugins/status.js";
import type { AnyChannelPlugin as ChannelPlugin } from "../../channels/plugins/types.plugin.js";
import type { ChannelAccountSnapshot } from "../../channels/plugins/types.public.js";
import { normalizeRuntimeChannelAccountSnapshots } from "../../channels/status/read-model.js";
import { hasMeaningfulChannelConfig } from "../../config/channel-config-activation.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { CommonChannelAccountSchema } from "../../config/zod-schema.channel-messaging-common.js";
import { callGateway } from "../../gateway/call.js";
import { isBlockedObjectKey } from "../../infra/prototype-keys.js";
import { resolvePluginControlPlaneWorkspace } from "../../plugins/control-plane-workspace.js";
import type { PluginManifestRecord } from "../../plugins/manifest-registry.js";
import { resolveMissingOfficialExternalChannelPluginRepairHints } from "../../plugins/official-external-plugin-repair-hints.js";
import { resolvePluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.js";
import { listPluginContributionIds } from "../../plugins/plugin-registry.js";
import { DEFAULT_ACCOUNT_ID, normalizeOptionalAccountId } from "../../routing/session-key.js";
import { defaultRuntime, type RuntimeEnv, writeRuntimeJson } from "../../runtime.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import { isRecord } from "../../utils.js";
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
      params: { probe: false, timeoutMs: 5_000 },
      timeoutMs: 5_000,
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

type DisabledSavedAccount = {
  accountId: string;
  name?: string;
};

type DisabledSavedChannel = {
  id: string;
  label: string;
  docsPath?: string;
  installed: boolean;
  accounts: DisabledSavedAccount[];
};

// Top-level keys that describe the channel or select an account, not a saved account.
const DISABLED_DEFAULT_CHANNEL_METADATA_KEYS = new Set([
  "enabled",
  "accounts",
  "defaultAccount",
]);
// Shared account settings (policies, limits, streaming) do not define a saved account.
const SHARED_CHANNEL_ACCOUNT_SETTING_KEYS = new Set(Object.keys(CommonChannelAccountSchema.shape));

function hasSavedDefaultAccountConfig(
  channelId: string,
  channel: Record<string, unknown>,
): boolean {
  const savedValues = Object.fromEntries(
    Object.entries(channel).filter(
      ([key, value]) =>
        !DISABLED_DEFAULT_CHANNEL_METADATA_KEYS.has(key) &&
        !SHARED_CHANNEL_ACCOUNT_SETTING_KEYS.has(key) &&
        hasConfiguredAccountValue(value),
    ),
  );
  // The config owner drops Microsoft Teams legacyWebhook listener metadata.
  return hasMeaningfulChannelConfig(savedValues, channelId);
}

function listSavedDisabledChannelAccounts(
  channelId: string,
  channel: Record<string, unknown>,
): DisabledSavedAccount[] {
  const accounts = isRecord(channel.accounts) ? channel.accounts : null;
  const byId = new Map<string, string | undefined>();
  if (accounts) {
    for (const rawAccountId of Object.keys(accounts)) {
      if (isBlockedObjectKey(rawAccountId)) {
        continue;
      }
      const accountId = normalizeOptionalAccountId(rawAccountId);
      if (!accountId) {
        continue;
      }
      const rawAccount = accounts[rawAccountId];
      const name =
        isRecord(rawAccount) && typeof rawAccount.name === "string"
          ? normalizeOptionalString(rawAccount.name)
          : undefined;
      if (!byId.has(accountId) || (!byId.get(accountId) && name)) {
        byId.set(accountId, name);
      }
    }
  }
  // A saved top-level account config is the implicit default account, even
  // when named accounts also exist (for example Telegram botToken + accounts.work).
  if (hasSavedDefaultAccountConfig(channelId, channel)) {
    const name =
      typeof channel.name === "string" ? normalizeOptionalString(channel.name) : undefined;
    if (!byId.has(DEFAULT_ACCOUNT_ID) || (!byId.get(DEFAULT_ACCOUNT_ID) && name)) {
      byId.set(DEFAULT_ACCOUNT_ID, name);
    }
  }
  return [...byId.entries()]
    .toSorted(([left], [right]) => left.localeCompare(right))
    .map(([accountId, name]) => (name ? { accountId, name } : { accountId }));
}

function listDisabledSavedChannelInventory(params: {
  cfg: OpenClawConfig;
  catalogById: ReadonlyMap<string, ChannelPluginCatalogEntry>;
  manifestRecords: readonly PluginManifestRecord[];
  installedChannelIds: ReadonlySet<string>;
}): DisabledSavedChannel[] {
  if (!isRecord(params.cfg.channels)) {
    return [];
  }
  const inventory = new Map<string, DisabledSavedChannel>();
  for (const [rawChannelId, rawChannel] of Object.entries(params.cfg.channels)) {
    if (
      isChannelConfigMetadataKey(rawChannelId) ||
      !isRecord(rawChannel) ||
      rawChannel.enabled !== false
    ) {
      continue;
    }
    const channelId = normalizeOptionalLowercaseString(rawChannelId);
    if (!channelId) {
      continue;
    }
    const accounts = listSavedDisabledChannelAccounts(channelId, rawChannel);
    if (accounts.length === 0) {
      continue;
    }
    const catalog = params.catalogById.get(channelId);
    const manifest = params.manifestRecords.find((record) => record.channels.includes(channelId));
    const label =
      catalog?.meta.label ??
      manifest?.channelConfigs?.[channelId]?.label ??
      manifest?.name ??
      channelId;
    inventory.set(channelId, {
      id: channelId,
      label,
      ...(catalog?.officialDocsPath ? { docsPath: catalog.officialDocsPath } : {}),
      installed: params.installedChannelIds.has(channelId),
      accounts,
    });
  }
  return [...inventory.values()];
}

function formatDisabledSavedAccountLines(entry: DisabledSavedChannel): string[] {
  return entry.accounts.map((account) => {
    const label = formatChannelAccountLabel({
      channel: entry.id,
      accountId: account.accountId,
      ...(account.name ? { name: account.name } : {}),
      channelLabel: entry.label,
      channelStyle: theme.accent,
      accountStyle: theme.heading,
    });
    const bits = [
      formatPresence("installed", entry.installed),
      formatPresence("configured", true),
      formatEnabled(false),
    ];
    return `- ${label}: ${bits.join(", ")}`;
  });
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

  const accountLines: Parameters<typeof formatAccountLine>[0][] = [];
  const accountIdsByPlugin = new Map(
    plugins.map((plugin) => [plugin.id, plugin.config.listAccountIds(cfg) ?? []]),
  );
  const renderedPlugins = plugins.filter(
    (plugin) =>
      (accountIdsByPlugin.get(plugin.id)?.length ?? 0) > 0 ||
      (showAll && isChannelVisibleInConfiguredLists(plugin.meta)),
  );
  const renderedChannelIds = new Set(renderedPlugins.map((plugin) => plugin.id));
  const catalogById = new Map(catalogEntries.map((entry) => [entry.id, entry]));
  const disabledInventory = listDisabledSavedChannelInventory({
    cfg,
    catalogById,
    manifestRecords: metadataSnapshot.plugins,
    installedChannelIds: manifestInstalledChannelIds,
  }).filter((entry) => !renderedChannelIds.has(entry.id));
  for (const entry of disabledInventory) {
    renderedChannelIds.add(entry.id);
  }
  const disabledAccountLines = opts.json
    ? []
    : disabledInventory.flatMap((entry) => formatDisabledSavedAccountLines(entry));

  for (const plugin of opts.json ? [] : renderedPlugins) {
    const accountIds = accountIdsByPlugin.get(plugin.id) ?? [];
    let snapshots: ChannelAccountSnapshot[];
    if (accountIds.length > 0) {
      const runtimeAccounts = runtimeAccountsByChannel.get(plugin.id) ?? [];
      snapshots = [];
      for (const accountId of uniqueStrings([
        ...accountIds,
        ...runtimeAccounts.map((account) => account.accountId),
      ])) {
        snapshots.push(
          runtimeAccounts.find((account) => account.accountId === accountId) ??
            (await resolveChannelAccountSnapshot({ plugin, cfg, accountId })),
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
      accountLines.push({ plugin, snapshot, installed: isInstalled(plugin.id) });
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
      origin: "configured" | "available" | "installable";
    };
    const chat: Record<string, JsonChannelEntry> = {};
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
        origin: accountIds.length > 0 ? "configured" : "available",
      };
    }
    for (const entry of disabledInventory) {
      chat[entry.id] = {
        accounts: entry.accounts.map((account) => account.accountId),
        label: entry.label,
        ...(entry.docsPath ? { docsPath: entry.docsPath } : {}),
        installed: entry.installed,
        origin: "configured",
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
  if (
    accountLines.length === 0 &&
    disabledAccountLines.length === 0 &&
    catalogOnlyLines.length === 0
  ) {
    lines.push(
      theme.muted(showAll ? "- no chat channels found" : NO_CONFIGURED_CHAT_CHANNELS_LINE),
    );
  } else {
    for (const line of accountLines) {
      lines.push(formatAccountLine(line));
    }
    for (const line of disabledAccountLines) {
      lines.push(line);
    }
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
