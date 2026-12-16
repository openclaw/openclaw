import { resolveFailureDisplayNames } from "../../agents/failure-display-names.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  renderProviderFailureChannelText,
  resolveProviderFailureNotice,
} from "../../shared/provider-failure-notice.js";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";

export type ProviderNoticeOptions = NonNullable<
  Parameters<typeof resolveProviderFailureNotice>[1]
> & {
  linkStyle?: "anchor" | "address";
  cfg?: OpenClawConfig;
};

/** Replace diagnostics once, retaining the destination's presentation through delivery and mirroring. */
export function prepareProviderFailurePayload(
  payload: ReplyPayload,
  options?: ProviderNoticeOptions,
): ReplyPayload {
  if (!payload.failure || getReplyPayloadMetadata(payload)?.providerNoticeRendered) {
    return payload;
  }
  const notice = resolveProviderFailureNotice(payload.failure, {
    ...options,
    names:
      options?.names ??
      resolveFailureDisplayNames({
        cfg: options?.cfg,
        provider: payload.failure.provider,
        model: payload.failure.model,
      }),
  });
  return setReplyPayloadMetadata(
    copyReplyPayloadMetadata(payload, {
      ...payload,
      text: renderProviderFailureChannelText(notice, options?.linkStyle),
    }),
    { providerNoticeRendered: true },
  );
}
