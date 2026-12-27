import type { AdmittedRunOperatorAuthority } from "../../agents/admitted-run-operator-authority.types.js";
import { resolveFailureDisplayNames } from "../../agents/failure-display-names.js";
import { resolveControlUiLinkLocation } from "../../config/control-ui-link-base.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isBlockedHostnameOrIp } from "../../infra/net/ssrf.js";
import { findControlUiSetting } from "../../shared/control-ui-settings/index.js";
import { resolveMessageLocale, type MessageLocale } from "../../shared/message-locale.js";
import { operatorScopeSatisfied } from "../../shared/operator-scope-compat.js";
import {
  renderProviderFailureChannelText,
  resolveProviderFailureNotice,
} from "../../shared/provider-failure-notice.js";
import { normalizeMessageChannel } from "../../utils/message-channel.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";

export type ProviderNoticeOptions = NonNullable<
  Parameters<typeof resolveProviderFailureNotice>[1]
> & {
  channel?: string;
  linkStyle?: "anchor" | "address";
  cfg?: OpenClawConfig;
  askGatewayOwnerOnAuth?: true;
  canViewLogs?: boolean;
  /** The reply owner knows both the editable fallback policy and the recipient's access. */
  fallbackSetting?: { agentId?: string };
  /** Early queue filtering needs safe text, but the provider may still choose a different sink. */
  preview?: true;
};

export function canOfferLogs(
  authority: AdmittedRunOperatorAuthority | undefined,
  chatType: string | undefined,
): boolean {
  return (
    chatType === "direct" &&
    authority?.channelRecoverySource !== undefined &&
    authority.canonicalIdentity !== null &&
    !authority.participationCeiling &&
    operatorScopeSatisfied("operator.read", authority.scopes)
  );
}

function resolveExternalUrl(cfg: OpenClawConfig, path: string, hash = "") {
  const location = resolveControlUiLinkLocation(cfg);
  if (location?.origin.startsWith("https://")) {
    const external = new URL(location.origin);
    // Trust the operator's configured public origin, not the bind/remote host.
    // A single-label intranet host or a private address isn't an external launcher.
    if (/[.:]/u.test(external.hostname) && !isBlockedHostnameOrIp(external.hostname)) {
      external.pathname = location.basePath + path;
      external.hash = hash;
      return external.href;
    }
  }
  return undefined;
}

function resolveFallbackSetting(
  cfg: OpenClawConfig,
  agentId: string | undefined,
  messageLocale: MessageLocale,
) {
  if (cfg.gateway?.controlUi?.enabled === false) {
    return undefined;
  }
  const target = findControlUiSetting(
    agentId ? "agent.model.fallbacks" : "agents.defaults.model.fallbacks",
  );
  if (!target) {
    return undefined;
  }
  const { page, entry, id } = target;
  const disclosure = entry.within && findControlUiSetting(entry.within)?.entry.label;
  const pagePlace = agentId ? page.title.replace(" > ", " → " + agentId + " → ") : page.title;
  const place = ["Settings", pagePlace, disclosure, entry.label].filter(Boolean).join(" → ");
  const url = resolveExternalUrl(
    cfg,
    page.path + (agentId ? "/" + encodeURIComponent(agentId) : ""),
    id,
  );
  return {
    label: messageLocale === "de" ? "richte ein Ersatzmodell ein" : "set up a fallback model",
    place,
    url,
  };
}

export function prepareProviderFailurePayload(
  payload: ReplyPayload,
  options?: ProviderNoticeOptions,
): ReplyPayload {
  const metadata = getReplyPayloadMetadata(payload);
  if (metadata?.providerNoticeRendered || (!payload.failure && !metadata?.genericRunFailure)) {
    return payload;
  }
  const { cfg, preview } = options ?? {};
  const messageLocale = resolveMessageLocale(options?.messageLocale, cfg?.messages?.locale);
  const channel = normalizeMessageChannel(options?.channel);
  const linkStyle =
    options?.linkStyle ??
    (channel === "telegram" || channel === "slack" || channel === "discord" ? "anchor" : "address");
  if (!payload.failure) {
    if (preview || !options?.canViewLogs || !cfg || !payload.text) {
      return payload;
    }
    const url = resolveExternalUrl(cfg, "/logs");
    if (!url) {
      return payload;
    }
    const action = linkStyle === "anchor" ? `[View logs](<${url}>)` : `View logs: ${url}`;
    return setReplyPayloadMetadata(
      copyReplyPayloadMetadata(payload, {
        ...payload,
        text: `${payload.text} ${action}`,
      }),
      { providerNoticeRendered: true },
    );
  }
  const reason = payload.failure.failoverReason;
  const notice = resolveProviderFailureNotice(payload.failure, {
    ...(!preview ? options : undefined),
    messageLocale,
    locale: options?.locale ?? cfg?.ui?.prefs?.locale,
    timeZone: options?.timeZone ?? cfg?.agents?.defaults?.userTimezone,
    setting: preview
      ? undefined
      : (options?.setting ??
        ((reason === "rate_limit" || reason === "billing") && cfg && options?.fallbackSetting
          ? resolveFallbackSetting(cfg, options.fallbackSetting.agentId, messageLocale)
          : undefined)),
    names:
      options?.names ??
      resolveFailureDisplayNames({
        cfg: options?.cfg,
        provider: payload.failure.provider,
        model: payload.failure.model,
      }),
  });
  const prepared = copyReplyPayloadMetadata(payload, {
    ...payload,
    text: renderProviderFailureChannelText(
      !preview && reason === "auth" && options?.askGatewayOwnerOnAuth && !notice.recovery
        ? {
            ...notice,
            sentence:
              notice.sentence +
              (messageLocale === "de"
                ? " Bitte den Gateway-Betreiber, die Verbindung zum Modellanbieter zu prüfen."
                : " Ask the Gateway owner to check the model provider connection."),
          }
        : notice,
      preview ? "address" : linkStyle,
      messageLocale,
    ),
  });
  return preview ? prepared : setReplyPayloadMetadata(prepared, { providerNoticeRendered: true });
}
