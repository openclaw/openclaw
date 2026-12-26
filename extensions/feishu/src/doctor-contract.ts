import type {
  ChannelDoctorConfigMutation,
  ChannelDoctorLegacyConfigRule,
} from "openclaw/plugin-sdk/channel-contract";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  asObjectRecord,
  createLegacyWebhookListenerDoctorContract,
  defineChannelAliasMigration,
  defineKeyMoveMigration,
  defineStrayPluginEntryConfigMigration,
  hasLegacyAccountStreamingAliases,
  normalizeChannelConfigEntries,
} from "openclaw/plugin-sdk/runtime-doctor-migrations";
import { listFeishuAccountIds, mergeFeishuAccountConfig } from "./accounts.js";
import { FeishuConfigSchema } from "./config-validator.js";
import { DEFAULT_FEISHU_WEBHOOK_PATH, normalizeFeishuWebhookPath } from "./webhook-path.js";

const webhookListenerMigration = createLegacyWebhookListenerDoctorContract({
  channelKey: "feishu",
  defaultPort: 3000,
  defaultHost: "127.0.0.1",
});
export const { historicalWebhookListener } = webhookListenerMigration;

const streamingAliasMigration = defineChannelAliasMigration({
  channelId: "feishu",
  streaming: { defaultMode: "partial" },
  accountStreamingReplacesRoot: true,
});

const LEGACY_COALESCE_FIELDS = ["enabled", "minDelayMs", "maxDelayMs"] as const;
const LEGACY_HEARTBEAT_FIELDS = ["visibility", "intervalMs"] as const;
const LEGACY_MARKDOWN_FIELDS = ["mode", "tableMode"] as const;
const toolsBaseMigration = defineKeyMoveMigration({
  from: ["tools", "base"],
  to: ["tools", "bitable"],
  match: (value) => typeof value === "boolean",
  sourceOwn: false,
});

function hasLegacyWebhookPath(value: unknown): boolean {
  const path = asObjectRecord(value)?.webhookPath;
  return typeof path === "string" && normalizeFeishuWebhookPath(path) !== path;
}

function hasLegacyMarkdownFields(value: unknown): boolean {
  const markdown = asObjectRecord(asObjectRecord(value)?.markdown);
  return (
    markdown !== null && LEGACY_MARKDOWN_FIELDS.some((field) => Object.hasOwn(markdown, field))
  );
}

function normalizeFeishuLegacyConfigEntries(
  cfg: OpenClawConfig,
  changes: string[],
): OpenClawConfig {
  return normalizeChannelConfigEntries({
    cfg,
    channelId: "feishu",
    changes,
    normalizeEntry: (params) => {
      const tools = toolsBaseMigration.normalize(params);
      let { entry, changed } = tools;
      const streaming = asObjectRecord(entry.streaming);
      const block = asObjectRecord(streaming?.block);
      const coalesce = asObjectRecord(block?.coalesce);
      if (streaming && block && coalesce) {
        const removed = LEGACY_COALESCE_FIELDS.filter((field) => coalesce[field] !== undefined);
        if (removed.length > 0) {
          const nextCoalesce = { ...coalesce };
          for (const field of removed) {
            delete nextCoalesce[field];
          }
          params.changes.push(
            `Removed ${params.pathPrefix}.streaming.block.coalesce.{${removed.join(",")}} (legacy Feishu-only fields; block delivery reads minChars/maxChars/idleMs).`,
          );
          entry = {
            ...entry,
            streaming: { ...streaming, block: { ...block, coalesce: nextCoalesce } },
          };
          changed = true;
        }
      }

      const heartbeat = asObjectRecord(entry.heartbeat);
      if (
        heartbeat &&
        (Object.keys(heartbeat).length === 0 ||
          LEGACY_HEARTBEAT_FIELDS.some((field) => Object.hasOwn(heartbeat, field)))
      ) {
        const next = { ...entry };
        delete next.heartbeat;
        params.changes.push(
          `Removed ${params.pathPrefix}.heartbeat (legacy Feishu fields were never read by runtime).`,
        );
        entry = next;
        changed = true;
      }

      const markdownResult = stripLegacyMarkdownFields(entry);
      if (markdownResult.removed.length > 0) {
        params.changes.push(
          `Removed ${params.pathPrefix}.markdown.{${markdownResult.removed.join(",")}} (legacy Feishu fields were never read by runtime).`,
        );
        entry = markdownResult.entry;
        changed = true;
      }

      const path = entry.webhookPath;
      if (typeof path === "string") {
        const normalized = normalizeFeishuWebhookPath(path);
        const canonical = normalized ?? DEFAULT_FEISHU_WEBHOOK_PATH;
        if (canonical !== path) {
          params.changes.push(
            normalized === null
              ? `Reset invalid ${params.pathPrefix}.webhookPath to ${DEFAULT_FEISHU_WEBHOOK_PATH}.`
              : `Normalized ${params.pathPrefix}.webhookPath to its HTTP request path.`,
          );
          entry = { ...entry, webhookPath: canonical };
          changed = true;
        }
      }
      return { entry, changed };
    },
  }).config;
}

function stripLegacyMarkdownFields(entry: Record<string, unknown>): {
  entry: Record<string, unknown>;
  removed: string[];
} {
  const markdown = asObjectRecord(entry.markdown);
  if (!markdown) {
    return { entry, removed: [] };
  }
  const removed = LEGACY_MARKDOWN_FIELDS.filter((field) => Object.hasOwn(markdown, field));
  if (removed.length === 0) {
    return { entry, removed: [] };
  }
  const nextMarkdown = { ...markdown };
  for (const field of removed) {
    delete nextMarkdown[field];
  }
  const next = { ...entry };
  if (Object.keys(nextMarkdown).length > 0) {
    next.markdown = nextMarkdown;
  } else {
    delete next.markdown;
  }
  return { entry: next, removed };
}

const feishuStrayEntryConfigMigration = defineStrayPluginEntryConfigMigration({
  pluginId: "feishu",
  channelId: "feishu",
  validateMergedChannelConfig: (merged) => {
    const stripped = stripLegacyMarkdownFields(merged);
    return FeishuConfigSchema.safeParse(stripped.entry).success;
  },
});

export const legacyConfigRules: ChannelDoctorLegacyConfigRule[] = [
  ...streamingAliasMigration.legacyConfigRules,
  ...webhookListenerMigration.legacyConfigRules,
  feishuStrayEntryConfigMigration.legacyConfigRule,
  {
    path: ["channels", "feishu"],
    message:
      'channels.feishu[.accounts.<id>].webhookPath must be a normalized HTTP request path; run "openclaw doctor --fix".',
    match: (value) => {
      const entry = asObjectRecord(value);
      return (
        hasLegacyWebhookPath(entry) ||
        hasLegacyAccountStreamingAliases(entry?.accounts, hasLegacyWebhookPath)
      );
    },
  },
  {
    path: ["channels", "feishu"],
    message:
      'channels.feishu[.accounts.<id>].tools.base is legacy; use tools.bitable. Run "openclaw doctor --fix".',
    match: (value) => {
      const entry = asObjectRecord(value);
      return (
        toolsBaseMigration.hasLegacy(entry) ||
        hasLegacyAccountStreamingAliases(entry?.accounts, toolsBaseMigration.hasLegacy)
      );
    },
  },
  {
    path: ["channels", "feishu"],
    message:
      'channels.feishu[.accounts.<id>].markdown mode/tableMode are legacy; use markdown.tables. Run "openclaw doctor --fix".',
    match: (value) => {
      const entry = asObjectRecord(value);
      return (
        hasLegacyMarkdownFields(entry) ||
        hasLegacyAccountStreamingAliases(entry?.accounts, hasLegacyMarkdownFields)
      );
    },
  },
];

function resolveHistoricalWebhookAccountIds(cfg: OpenClawConfig): string[] {
  return cfg.channels?.feishu?.enabled === false
    ? []
    : listFeishuAccountIds(cfg).filter((accountId) => {
        const account = mergeFeishuAccountConfig(cfg, accountId);
        return account.enabled !== false && account.connectionMode === "webhook";
      });
}

export function normalizeHistoricalWebhookConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const listener = webhookListenerMigration.normalizeCompatibilityConfig({ cfg });
  return {
    ...listener,
    historicalWebhookAccountIds: resolveHistoricalWebhookAccountIds(listener.config),
  };
}

export function normalizeCompatibilityConfig({
  cfg,
}: {
  cfg: OpenClawConfig;
}): ChannelDoctorConfigMutation {
  const aliases = streamingAliasMigration.normalizeChannelConfig({ cfg });
  const listener = webhookListenerMigration.normalizeCompatibilityConfig({ cfg: aliases.config });
  const changes = [...aliases.changes, ...listener.changes];
  const entries = normalizeFeishuLegacyConfigEntries(listener.config, changes);
  const stray = feishuStrayEntryConfigMigration.normalizeConfig({ cfg: entries });
  const finalEntries = normalizeFeishuLegacyConfigEntries(stray.config, changes);
  return {
    config: finalEntries,
    changes: [...changes, ...stray.changes],
    historicalWebhookAccountIds: resolveHistoricalWebhookAccountIds(finalEntries),
  };
}
