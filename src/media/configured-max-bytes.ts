import { maxBytesForKind, type MediaKind } from "@openclaw/media-core/constants";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import { getLoadedChannelPluginForRead } from "../channels/plugins/registry-loaded.js";
import { createRuntimeConfigReader } from "../config/runtime-snapshot.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveChatAttachmentMaxBytes } from "../gateway/chat-attachment-policy.js";
import { normalizeAccountId } from "../routing/account-id.js";
import { resolveChannelAccountKey } from "../routing/account-lookup.js";
import { formatConcreteConfigPath } from "../shared/dot-path.js";
import { STAGED_INPUT_MAX_BYTES } from "./staged-inputs.js";
import { MEDIA_MAX_BYTES } from "./store.js";
import { formatExactMediaSize } from "./store.shared.js";

const MB = 1024 * 1024;
/** Native local audio/video displayed by webchat is streamed, independently of channel caps. */
export const WEBCHAT_LOCAL_MEDIA_MAX_BYTES = 4 * 1024 * MB;
const TELEGRAM_DEFAULT_MEDIA_MAX_MB = 100;
/**
 * Holds the largest raw image a supported model returns: Gemini "4K" at 5632x3072 is 51.9 MB as
 * uncompressed RGB, which bounds an opaque PNG; transparent gpt-image output tops out at 3840x2160
 * RGBA (33.2 MB). Measured Gemini 4K photo PNGs were 27-29 MiB.
 */
const GENERATED_IMAGE_DOWNLOAD_MAX_BYTES = 64 * MB;

/** Returns the configured media cap, falling back to the media-core per-kind default. */
export function resolveGeneratedMediaMaxBytes(
  cfg: OpenClawConfig | undefined,
  kind: Extract<MediaKind, "audio" | "image" | "video">,
) {
  const configured = cfg?.agents?.defaults?.mediaMaxMb;
  return typeof configured === "number" && Number.isFinite(configured) && configured > 0
    ? Math.floor(configured * MB)
    : maxBytesForKind(kind);
}

/**
 * Bounds a provider's download of generated images. Persistence re-encodes oversized images to
 * the media cap, so this guards memory only and never drops below the configured cap.
 */
export function resolveGeneratedImageDownloadMaxBytes(cfg: OpenClawConfig | undefined) {
  return Math.max(resolveGeneratedMediaMaxBytes(cfg, "image"), GENERATED_IMAGE_DOWNLOAD_MAX_BYTES);
}

function readConfiguredChannelMediaMaxMb(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
}): { mb: number; source: "account" | "channel"; configKey: string } | undefined {
  const channelId = params.channel?.trim();
  if (!channelId) {
    return undefined;
  }
  const accountId = params.accountId?.trim();
  const channelObj = asOptionalObjectRecord(params.cfg.channels?.[channelId]);
  const accounts = asOptionalObjectRecord(channelObj?.accounts);
  const accountKey = accountId
    ? resolveChannelAccountKey(accounts, accountId, channelId, normalizeAccountId)
    : undefined;
  const accountCfg =
    accountKey === undefined ? undefined : asOptionalObjectRecord(accounts?.[accountKey]);
  if (accountKey !== undefined && typeof accountCfg?.mediaMaxMb === "number") {
    return {
      mb: accountCfg.mediaMaxMb,
      source: "account",
      configKey: formatConcreteConfigPath([
        "channels",
        channelId,
        "accounts",
        accountKey,
        "mediaMaxMb",
      ]),
    };
  }
  return typeof channelObj?.mediaMaxMb === "number"
    ? {
        mb: channelObj.mediaMaxMb,
        source: "channel",
        configKey: `channels.${channelId}.mediaMaxMb`,
      }
    : undefined;
}

/** Reads channel/account media caps from raw channel config without requiring typed account schemas. */
export function resolveChannelAccountMediaMaxMb(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
}): number | undefined {
  return readConfiguredChannelMediaMaxMb(params)?.mb;
}

function mbToBytes(mb: number | undefined): number | undefined {
  return typeof mb === "number" && Number.isFinite(mb) && mb > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(mb * MB))
    : undefined;
}

export type ChannelMediaLimit = {
  maxBytes: number;
  /** Which setting decided the cap; `platform` is the channel's declared platform limit. */
  source: "account" | "channel" | "agent" | "platform" | "default";
  /** The config key an operator sets to change this cap. */
  configKey: string;
  channel: string;
  accountId?: string;
};

/**
 * Owns the byte cap for media a channel account downloads. Order: account `mediaMaxMb`, channel
 * `mediaMaxMb`, `agents.defaults.mediaMaxMb`, the channel's declared platform limit, then the core
 * default. Reads the current runtime config on each call so a config change applies to the next
 * download without a channel restart.
 */
export function resolveChannelMediaLimit(params: {
  cfg: OpenClawConfig;
  channel: string;
  accountId?: string | null;
}): ChannelMediaLimit {
  const cfg = createRuntimeConfigReader(params.cfg)();
  const channel = params.channel.trim();
  const accountId = params.accountId?.trim() || undefined;
  const base = { channel, ...(accountId ? { accountId } : {}) };
  const configured = readConfiguredChannelMediaMaxMb({ cfg, channel, accountId });
  const configuredBytes = mbToBytes(configured?.mb);
  if (configured && configuredBytes !== undefined) {
    return {
      ...base,
      maxBytes: configuredBytes,
      source: configured.source,
      configKey: configured.configKey,
    };
  }
  const agentBytes = mbToBytes(cfg.agents?.defaults?.mediaMaxMb);
  if (agentBytes !== undefined) {
    return {
      ...base,
      maxBytes: agentBytes,
      source: "agent",
      configKey: "agents.defaults.mediaMaxMb",
    };
  }
  const channelKey = `channels.${channel}.mediaMaxMb`;
  const platformBytes = mbToBytes(
    getLoadedChannelPluginForRead(channel)?.capabilities.mediaMaxMb?.inbound,
  );
  if (platformBytes !== undefined) {
    return { ...base, maxBytes: platformBytes, source: "platform", configKey: channelKey };
  }
  return { ...base, maxBytes: MEDIA_MAX_BYTES, source: "default", configKey: channelKey };
}

/**
 * Explains a file over the cap: the sender's remedy first, then the operator setting, or that the
 * platform itself refuses larger files.
 */
export function formatChannelMediaLimitExceeded(limit: ChannelMediaLimit): string {
  const size = formatExactMediaSize(limit.maxBytes);
  if (limit.source === "platform") {
    return `larger than the ${size} file limit of ${limit.channel}; send a smaller file or share it another way`;
  }
  return `larger than the ${size} limit; send a smaller file or share it another way, or an operator can raise ${limit.configKey}`;
}

/**
 * Staging follows explicit admission limits without lowering the existing floor. Reads the current
 * runtime config so a limit raised during a turn applies to its next staged file.
 */
export function resolveStagedInputMaxBytes(
  inputCfg: OpenClawConfig,
  channel?: string,
  accountId?: string,
): number {
  const cfg = createRuntimeConfigReader(inputCfg)();
  const channelMb = resolveChannelAccountMediaMaxMb({ cfg, channel, accountId });
  const channelBytes =
    typeof channelMb === "number" && Number.isFinite(channelMb) && channelMb > 0
      ? Math.floor(channelMb * 1024 * 1024)
      : 0;
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    Math.max(STAGED_INPUT_MAX_BYTES, resolveChatAttachmentMaxBytes(cfg), channelBytes),
  );
}

/** Resolves the byte cap for staging an outbound reply's media from its configured channel/account, agent, or Telegram default. */
export function resolveOutboundMediaMaxBytes(params: {
  cfg: OpenClawConfig;
  channel?: string | null;
  accountId?: string | null;
}): number {
  const limitMb =
    resolveChannelAccountMediaMaxMb(params) ??
    params.cfg.agents?.defaults?.mediaMaxMb ??
    (params.channel?.trim().toLowerCase() === "telegram"
      ? TELEGRAM_DEFAULT_MEDIA_MAX_MB
      : undefined);
  return typeof limitMb === "number" && Number.isFinite(limitMb) && limitMb > 0
    ? Math.floor(limitMb * MB)
    : MEDIA_MAX_BYTES;
}
