import {
  asObjectRecord,
  hasLegacyAccountStreamingAliases,
  hasLegacyStreamingAliases,
  normalizeLegacyChannelAliases,
  resolveLegacyAliasStreamingMode,
  type CompatMutationResult,
  type LegacyStreamingAliasOptions,
  type NormalizeLegacyChannelAccountParams,
} from "./channel-compat-normalization.js";
import { materializeInheritedAccountStreaming } from "./channel-doctor-helpers.js";
import type { LegacyConfigRule } from "./legacy.shared.js";
import type { OpenClawConfig } from "./types.openclaw.js";

export type StreamingAliasMode = "off" | "partial" | "block" | "progress";

type StreamingAliasSpec<TMode extends string = StreamingAliasMode> = {
  defaultMode: StreamingAliasMode;
  resolveMode?: (entry: Record<string, unknown>) => TMode;
  absentObjectDefault?: StreamingAliasMode;
  includePreviewChunk?: boolean;
  resolveNativeTransport?: (entry: Record<string, unknown>) => unknown;
  deliveryOnly?: boolean;
};

export type ChannelAliasMigrationSpec<TMode extends string = StreamingAliasMode> = {
  channelId: string;
  streaming: StreamingAliasSpec<TMode>;
  accountStreamingReplacesRoot?: boolean;
  accountStreamingInheritsDefaultAccount?: boolean;
  dm?: {
    root?: boolean;
    accounts?: boolean;
    rootPromoteAllowFrom?: boolean;
  };
  normalizeAccountExtra?: (params: NormalizeLegacyChannelAccountParams) => CompatMutationResult;
};

function buildAliasRuleMessage(params: {
  streaming: StreamingAliasSpec<string>;
  prefix: string;
  root: boolean;
}): string {
  const { streaming, prefix } = params;
  const native = streaming.resolveNativeTransport !== undefined;
  const flat = [
    ...(streaming.deliveryOnly ? [] : ["streamMode", "streaming (scalar)"]),
    "chunkMode",
    "blockStreaming",
    ...(streaming.includePreviewChunk ? ["draftChunk"] : []),
    "blockStreamingCoalesce",
    ...(native ? ["nativeStreaming"] : []),
  ];
  const nested = [
    ...(streaming.deliveryOnly ? [] : ["mode"]),
    "chunkMode",
    ...(streaming.includePreviewChunk ? ["preview.chunk"] : []),
    "block.enabled",
    "block.coalesce",
    ...(native ? ["nativeTransport"] : []),
  ];
  const prefixedCount = params.root && !streaming.deliveryOnly ? 2 : 1;
  const keys = flat.map((key, index) => (index < prefixedCount ? `${prefix}.${key}` : key));
  const keyList = `${keys.slice(0, -1).join(", ")}, and ${keys.at(-1)}`;
  return `${keyList} are legacy; use ${prefix}.streaming.{${nested.join(",")}}. Run "openclaw doctor --fix".`;
}

function hasLegacyDmAliases(value: unknown): boolean {
  const dm = asObjectRecord(asObjectRecord(value)?.dm);
  return dm !== null && (Object.hasOwn(dm, "policy") || Object.hasOwn(dm, "allowFrom"));
}

export function defineChannelAliasMigration<TMode extends string = StreamingAliasMode>(
  spec: ChannelAliasMigrationSpec<TMode>,
): {
  legacyConfigRules: LegacyConfigRule[];
  hasLegacyAliases: (value: unknown) => boolean;
  normalizeChannelConfig: (params: { cfg: OpenClawConfig; changes?: string[] }) => {
    config: OpenClawConfig;
    changes: string[];
  };
} {
  const { streaming } = spec;
  const pathPrefix = `channels.${spec.channelId}`;

  const hasLegacyAliases = (value: unknown): boolean => {
    if (streaming.deliveryOnly === true) {
      const entry = asObjectRecord(value);
      return (
        entry !== null &&
        (entry.chunkMode !== undefined ||
          entry.blockStreaming !== undefined ||
          entry.blockStreamingCoalesce !== undefined)
      );
    }
    return hasLegacyStreamingAliases(value, {
      includePreviewChunk: streaming.includePreviewChunk,
      includeNativeTransport: streaming.resolveNativeTransport !== undefined,
    });
  };

  const resolveStreamingOptions = (
    entry: Record<string, unknown>,
  ): LegacyStreamingAliasOptions => ({
    resolvedMode:
      streaming.resolveMode?.(entry) ??
      resolveLegacyAliasStreamingMode(entry, streaming.defaultMode),
    aliasOnlyMode: streaming.absentObjectDefault,
    includePreviewChunk: streaming.includePreviewChunk,
    resolvedNativeTransport: streaming.resolveNativeTransport?.(entry),
  });

  const normalizeChannelConfig = (params: { cfg: OpenClawConfig; changes?: string[] }) => {
    const changes = params.changes ?? [];
    const channels = params.cfg.channels as Record<string, unknown> | undefined;
    const entry = asObjectRecord(channels?.[spec.channelId]);
    if (!entry) {
      return { config: params.cfg, changes };
    }
    const accountsBefore = spec.accountStreamingInheritsDefaultAccount
      ? asObjectRecord(entry.accounts)
      : null;
    if (
      streaming.deliveryOnly === true &&
      !hasLegacyAliases(entry) &&
      !hasLegacyAccountStreamingAliases(entry.accounts, hasLegacyAliases) &&
      !(spec.dm?.root && hasLegacyDmAliases(entry)) &&
      !(spec.dm?.accounts && hasLegacyAccountStreamingAliases(entry.accounts, hasLegacyDmAliases))
    ) {
      return { config: params.cfg, changes };
    }
    const result = normalizeLegacyChannelAliases({
      entry,
      pathPrefix,
      changes,
      normalizeDm: spec.dm?.root,
      rootDmPromoteAllowFrom: spec.dm?.rootPromoteAllowFrom,
      normalizeAccountDm: spec.dm?.accounts,
      seedAccountStreamingFromRoot: spec.accountStreamingReplacesRoot,
      resolveStreamingOptions,
      normalizeAccountExtra: spec.normalizeAccountExtra,
    });
    if (!result.changed) {
      return { config: params.cfg, changes };
    }
    const config = {
      ...params.cfg,
      channels: { ...channels, [spec.channelId]: result.entry },
    } as OpenClawConfig;
    return {
      config: spec.accountStreamingInheritsDefaultAccount
        ? materializeInheritedAccountStreaming({
            cfg: config,
            channelId: spec.channelId,
            accountsBefore,
            changes,
          })
        : config,
      changes,
    };
  };

  const legacyConfigRules: LegacyConfigRule[] = [
    {
      path: ["channels", spec.channelId],
      message: buildAliasRuleMessage({ streaming, prefix: pathPrefix, root: true }),
      match: hasLegacyAliases,
    },
    {
      path: ["channels", spec.channelId, "accounts"],
      message: buildAliasRuleMessage({
        streaming,
        prefix: `${pathPrefix}.accounts.<id>`,
        root: false,
      }),
      match: (value) => hasLegacyAccountStreamingAliases(value, hasLegacyAliases),
    },
  ];
  if (spec.dm?.root) {
    legacyConfigRules.push({
      path: ["channels", spec.channelId],
      message: `${pathPrefix}.dm.policy and ${pathPrefix}.dm.allowFrom are legacy; use ${pathPrefix}.dmPolicy and ${pathPrefix}.allowFrom. Run "openclaw doctor --fix".`,
      match: hasLegacyDmAliases,
    });
  }
  if (spec.dm?.accounts) {
    legacyConfigRules.push({
      path: ["channels", spec.channelId, "accounts"],
      message: `${pathPrefix}.accounts.<id>.dm.policy and dm.allowFrom are legacy; use ${pathPrefix}.accounts.<id>.dmPolicy and allowFrom. Run "openclaw doctor --fix".`,
      match: (value) => hasLegacyAccountStreamingAliases(value, hasLegacyDmAliases),
    });
  }

  return {
    legacyConfigRules,
    hasLegacyAliases,
    normalizeChannelConfig,
  };
}
