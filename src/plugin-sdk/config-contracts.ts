import { runtimeConfigPublication } from "../config/runtime-config-publication.js";
import type { ReadonlyOpenClawConfig } from "../config/types.openclaw.js";
import {
  hasPluginOwnedToolConfig,
  normalizePluginsConfig,
  resolveEffectivePluginActivationState,
  snapshotPluginConfigBlock,
} from "../plugins/config-state.js";
import { captureCurrentPluginInstanceAuthority } from "../plugins/plugin-instance-scope.js";
import { normalizePluginPolicyId } from "../plugins/plugin-policy-id.js";

export { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
export { createPluginConfigParser } from "../plugins/config-state.js";

/** Select the invoking plugin’s enabled settings from this snapshot, without startup fallback. */
export function selectCurrentPluginConfig(config: ReadonlyOpenClawConfig | undefined) {
  const authority = captureCurrentPluginInstanceAuthority();
  if (!authority || !config) {
    return undefined;
  }
  authority.assertCurrent();
  const publication = runtimeConfigPublication.current;
  const rootConfig = publication?.config === config ? (publication.captured ?? config) : config;
  const plugins = normalizePluginsConfig(rootConfig.plugins);
  const id = normalizePluginPolicyId(authority.pluginId);
  const entry = plugins.entries[id];
  if (!entry?.config) {
    return undefined;
  }
  const { origin, channelIds, contracts, configJsonSchema } = authority.record;
  const authored = rootConfig.plugins?.entries?.[id];
  return resolveEffectivePluginActivationState({
    id,
    origin,
    channelIds,
    enabledByDefault: authority.enabledByDefault,
    autoEnabledReason:
      entry.enabled === undefined &&
      contracts?.tools?.length &&
      hasPluginOwnedToolConfig(
        id,
        authored?.config === entry.config ? authored : { config: entry.config },
        configJsonSchema,
      )
        ? `${id} tool configured`
        : undefined,
    config: plugins,
    rootConfig,
  }).enabled
    ? snapshotPluginConfigBlock(entry.config)
    : undefined;
}

export type { ChannelGroupPolicy } from "../config/group-policy.js";
export type { SessionScope } from "../config/sessions/types.js";
export type { SessionResetMode } from "../config/sessions/reset.js";
export type {
  AccessGroupsConfig,
  AuthConfig,
  BlockStreamingCoalesceConfig,
  BrowserConfig,
  BrowserProfileConfig,
  ChannelBotLoopProtectionConfig,
  ContextVisibilityMode,
  DiscordAccountConfig,
  DiscordActionConfig,
  DiscordAutoPresenceConfig,
  DiscordConfig,
  DiscordExecApprovalConfig,
  DiscordGuildChannelConfig,
  DiscordGuildEntry,
  DiscordIntentsConfig,
  DiscordSlashCommandConfig,
  DmConfig,
  DmPolicy,
  GoogleChatAccountConfig,
  GoogleChatConfig,
  GroupPolicy,
  GroupToolPolicyBySenderConfig,
  GroupToolPolicyConfig,
  MarkdownConfig,
  MarkdownTableMode,
  MentionPatternsPolicyConfig,
  MSTeamsChannelConfig,
  MSTeamsCloudName,
  MSTeamsConfig,
  MSTeamsReplyStyle,
  MSTeamsTeamConfig,
  OpenClawConfig,
  ReplyToMode,
  ResolvedTtsPersona,
  SignalReactionNotificationMode,
  SlackAccountConfig,
  SlackChannelConfig,
  SlackReactionNotificationMode,
  SlackSlashCommandConfig,
  TelegramAccountConfig,
  TelegramActionConfig,
  TelegramDirectConfig,
  TelegramExecApprovalConfig,
  TelegramGroupConfig,
  TelegramInlineButtonsScope,
  TelegramNetworkConfig,
  TelegramTopicConfig,
  TtsAutoMode,
  TtsConfig,
  TtsMode,
  TtsModelOverrideConfig,
  TtsPersonaConfig,
  TtsPersonaFallbackPolicy,
  TtsProvider,
} from "../config/types.js";
