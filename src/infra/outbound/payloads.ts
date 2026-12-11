import {
  applyReplyPayloadTargetPolicy,
  addReplyPayloadMediaFailures,
  copyReplyPayloadMetadata,
  formatBtwTextForExternalDelivery,
  isRenderablePayload,
  shouldSuppressReasoningPayload,
} from "../../auto-reply/reply-payload.js";
import { prepareProviderFailurePayload } from "../../auto-reply/reply/provider-failure-payload.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import { stripLeadingInboundMetadata } from "../../auto-reply/reply/strip-inbound-meta.js";
import type { ReplyPayload } from "../../auto-reply/types.js";
import { formatLocationText } from "../../channels/location.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import {
  hasLegacyInteractiveReplyBlocks,
  hasMessagePresentationBlocks,
  hasReplyChannelData,
  normalizeLegacyInteractiveReply,
  normalizeMessagePresentation,
  renderMessagePresentationControlFallbackLabel,
  type LegacyInteractiveReply,
  type MessagePresentation,
  type ReplyPayloadDelivery,
} from "../../interactive/payload.js";
import {
  renderMessagePresentationChartFallbackText,
  renderMessagePresentationTableFallbackText,
} from "../../interactive/presentation-data-fallback.js";
import { indexFirstByKey } from "../../shared/dedupe-by-key.js";
import type { SilentReplyConversationType } from "../../shared/silent-reply-policy.js";
import { stripUnsupportedCitationControlMarkers } from "../../shared/text/citation-control-markers.js";
import { collectReplyMediaEntries } from "./reply-media-entries.js";
import {
  resolveSendableOutboundReplyParts,
  type OutboundPayloadPlan,
} from "./reply-payload-parts.js";

export type NormalizedOutboundPayload = {
  text: string;
  mediaUrls: string[];
  audioAsVoice?: boolean;
  presentation?: MessagePresentation;
  presentationTextMode?: ReplyPayload["presentationTextMode"];
  delivery?: ReplyPayloadDelivery;
  interactive?: LegacyInteractiveReply;
  channelData?: Record<string, unknown>;
  location?: ReplyPayload["location"];
  /** Hook-only content for audio-only TTS payloads. Never used as channel text/caption. */
  hookContent?: string;
  /** Preserves the status/answer distinction through delivery hooks. */
  isStatusNotice?: boolean;
};

export type OutboundPayloadJson = Omit<
  NormalizedOutboundPayload,
  "mediaUrls" | "hookContent" | "isStatusNotice"
> &
  Pick<ReplyPayload, "isError" | "mediaUrls"> & { mediaUrl: string | null };

type OutboundPayloadPlanContext = {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  surface?: string;
  conversationType?: SilentReplyConversationType;
  extractMarkdownImages?: boolean;
};

type OutboundPayloadMirror = {
  text: string;
  mediaUrls: string[];
};

type MirrorTextBlock =
  | MessagePresentation["blocks"][number]
  | LegacyInteractiveReply["blocks"][number];

function appendBlockMirrorText(lines: string[], blocks: readonly MirrorTextBlock[]): void {
  for (const block of blocks) {
    if ((block.type === "text" || block.type === "context") && block.text.trim()) {
      lines.push(block.text.trim());
    } else if (block.type === "buttons") {
      for (const button of block.buttons) {
        lines.push(button.label);
      }
    } else if (block.type === "chart") {
      lines.push(renderMessagePresentationChartFallbackText(block));
    } else if (block.type === "table") {
      lines.push(renderMessagePresentationTableFallbackText(block));
    } else if (block.type === "select") {
      if (block.placeholder) {
        lines.push(block.placeholder);
      }
      for (const option of block.options) {
        lines.push(option.label);
      }
    }
  }
}

/** Renders user-visible payload content safely for every outbound transcript mirror. */
export function resolveOutboundPayloadMirrorText(payload: ReplyPayload): string {
  const text = payload.text?.trim()
    ? payload.text
    : payload.location && formatLocationText(payload.location);
  const presentation = normalizeMessagePresentation(payload.presentation);
  if (text?.trim()) {
    if (!presentation) {
      return text;
    }
    const lines = [text];
    appendBlockMirrorText(
      lines,
      presentation.blocks.filter((block) => block.type === "chart" || block.type === "table"),
    );
    return lines.join("\n");
  }
  const lines: string[] = [];
  const interactive = normalizeLegacyInteractiveReply(payload.interactive);
  if (presentation?.title?.trim()) {
    lines.push(presentation.title.trim());
  }
  if (presentation) {
    appendBlockMirrorText(lines, presentation.blocks);
  }
  if (interactive) {
    appendBlockMirrorText(lines, interactive.blocks);
  }
  return lines.join("\n");
}

function normalizeRawOutboundPayload(
  payload: ReplyPayload,
  context: Pick<OutboundPayloadPlanContext, "extractMarkdownImages" | "cfg" | "surface"> = {},
  admittedReasoning?: true,
): ReplyPayload | null {
  if (!admittedReasoning && shouldSuppressReasoningPayload(payload)) {
    return null;
  }
  // Classified notices carry display text, not assistant-authored reply controls.
  if (payload.failure) {
    return prepareProviderFailurePayload(payload, { cfg: context.cfg, channel: context.surface });
  }
  const parsed = parseReplyDirectives(stripLeadingInboundMetadata(payload.text ?? ""), {
    extractMarkdownImages: context.extractMarkdownImages,
  });
  const explicitMediaUrls = payload.mediaUrls ?? parsed.mediaUrls;
  const explicitMediaUrl = payload.mediaUrl ?? parsed.mediaUrls?.[0];
  const mediaUrls = [
    ...(explicitMediaUrls ?? []),
    ...(explicitMediaUrl ? [explicitMediaUrl] : []),
    ...(parsed.mediaUrls ?? []),
  ];
  const strippedText = stripUnsupportedCitationControlMarkers(parsed.text ?? "");
  const strippedParsed =
    strippedText === (parsed.text ?? "") ? parsed : parseReplyDirectives(strippedText);
  const parsedText = strippedParsed.text ?? "";
  const normalizedPayload: ReplyPayload = applyReplyPayloadTargetPolicy(
    copyReplyPayloadMetadata(payload, {
      ...payload,
      text: formatBtwTextForExternalDelivery({ ...payload, text: parsedText }) ?? "",
      mediaUrls,
      mediaUrl: explicitMediaUrl,
      ...(payload.attachments
        ? {
            attachments: collectReplyMediaEntries(
              payload.mediaUrls === undefined && payload.mediaUrl === undefined
                ? { ...payload, mediaUrls: parsed.mediaUrls }
                : payload,
              mediaUrls,
            ).map(({ attachment }) => attachment ?? {}),
          }
        : {}),
      replyToId: payload.replyToId ?? parsed.replyToId,
      replyToTag: payload.replyToTag || parsed.replyToTag,
      replyToCurrent: payload.replyToCurrent || parsed.replyToCurrent,
      audioAsVoice: Boolean(payload.audioAsVoice || parsed.audioAsVoice),
    }),
  );
  addReplyPayloadMediaFailures(normalizedPayload, [
    ...(parsed.mediaFailures ?? []),
    ...(strippedParsed === parsed ? [] : (strippedParsed.mediaFailures ?? [])),
  ]);
  return normalizedPayload;
}

function buildOutboundPayloadPlan(
  payloads: readonly ReplyPayload[],
  preparePayload?: (payload: ReplyPayload) => ReplyPayload | null,
): OutboundPayloadPlan[] {
  // Intentionally scoped to channel-agnostic normalization and projection inputs.
  // Transport concerns (queueing, hooks, retries), channel transforms, and
  // heartbeat-specific token semantics remain outside this plan boundary.
  const plan: OutboundPayloadPlan[] = [];
  for (const [sourceIndex, payload] of payloads.entries()) {
    const prepared = preparePayload ? preparePayload(payload) : payload;
    if (!prepared) {
      continue;
    }
    const mediaEntries = indexFirstByKey(collectReplyMediaEntries(prepared), ({ url }) =>
      url.trim(),
    );
    mediaEntries.delete("");
    const mediaUrls = [...mediaEntries.keys()];
    const attachments = prepared.attachments
      ? [...mediaEntries.values()].map(({ attachment }) => attachment ?? {})
      : undefined;
    const normalizedPayload = applyReplyPayloadTargetPolicy(
      copyReplyPayloadMetadata(prepared, {
        ...prepared,
        text: prepared.text ?? "",
        mediaUrls: mediaUrls.length ? mediaUrls : undefined,
        mediaUrl: mediaUrls.length > 1 ? undefined : prepared.mediaUrl,
        ...(attachments ? { attachments } : {}),
      }),
    );
    if (!isRenderablePayload(normalizedPayload)) {
      continue;
    }
    plan.push({
      sourceIndex,
      payload: normalizedPayload,
      parts: resolveSendableOutboundReplyParts(normalizedPayload),
      hasPresentation: hasMessagePresentationBlocks(normalizedPayload.presentation),
      hasInteractive: hasLegacyInteractiveReplyBlocks(normalizedPayload.interactive),
      hasChannelData: hasReplyChannelData(normalizedPayload.channelData),
    });
  }
  return plan;
}

/** Parses raw reply text before building the canonical outbound payload plan. */
export function createOutboundPayloadPlan(
  payloads: readonly ReplyPayload[],
  context: OutboundPayloadPlanContext = {},
): OutboundPayloadPlan[] {
  return buildOutboundPayloadPlan(payloads, (payload) =>
    normalizeRawOutboundPayload(payload, context),
  );
}

/** Internal lane handoff: retain admitted reasoning while parsing raw reply controls normally. */
export function createOutboundPayloadPlanWithAdmittedReasoning(
  payloads: readonly ReplyPayload[],
  context: OutboundPayloadPlanContext = {},
): OutboundPayloadPlan[] {
  return buildOutboundPayloadPlan(payloads, (payload) =>
    normalizeRawOutboundPayload(payload, context, true),
  );
}

/** Plans admitted payload fields without reapplying lane policy or interpreting text directives. */
export function createStructuredOutboundPayloadPlan(
  payloads: readonly ReplyPayload[],
): OutboundPayloadPlan[] {
  return buildOutboundPayloadPlan(payloads);
}

export function projectOutboundPayloadPlanForDelivery(
  plan: readonly OutboundPayloadPlan[],
): ReplyPayload[] {
  return plan.map((entry) => entry.payload);
}

export function projectOutboundPayloadPlanForOutbound(
  plan: readonly OutboundPayloadPlan[],
): NormalizedOutboundPayload[] {
  const normalizedPayloads: NormalizedOutboundPayload[] = [];
  for (const entry of plan) {
    const payload = entry.payload;
    const text = entry.parts.text;
    // Command delivery consumes this fresh plan synchronously, before further modifiers.
    if (
      !entry.parts.hasContent &&
      !entry.hasPresentation &&
      !entry.hasInteractive &&
      !entry.hasChannelData &&
      payload.location == null
    ) {
      continue;
    }
    normalizedPayloads.push({
      text,
      mediaUrls: entry.parts.mediaUrls,
      audioAsVoice: payload.audioAsVoice === true ? true : undefined,
      ...(entry.hasPresentation ? { presentation: payload.presentation } : {}),
      ...(entry.hasPresentation && payload.presentationTextMode
        ? { presentationTextMode: payload.presentationTextMode }
        : {}),
      ...(payload.delivery ? { delivery: payload.delivery } : {}),
      ...(entry.hasInteractive ? { interactive: payload.interactive } : {}),
      ...(entry.hasChannelData ? { channelData: payload.channelData } : {}),
      ...(payload.location ? { location: payload.location } : {}),
      ...(payload.isStatusNotice === true ? { isStatusNotice: true } : {}),
    });
  }
  return normalizedPayloads;
}

export function projectOutboundPayloadPlanForJson(
  plan: readonly OutboundPayloadPlan[],
): OutboundPayloadJson[] {
  return plan.map((entry) => {
    const payload = entry.payload;
    // In-process callers (Talk consults) still read private payload metadata; it never serializes.
    return copyReplyPayloadMetadata(payload, {
      text: entry.parts.text,
      isError: payload.isError,
      mediaUrl: payload.mediaUrl ?? null,
      mediaUrls: entry.parts.mediaUrls.length ? entry.parts.mediaUrls : undefined,
      audioAsVoice: payload.audioAsVoice === true ? true : undefined,
      presentation: payload.presentation,
      ...(payload.presentationTextMode
        ? { presentationTextMode: payload.presentationTextMode }
        : {}),
      delivery: payload.delivery,
      interactive: payload.interactive,
      channelData: payload.channelData,
      ...(payload.location ? { location: payload.location } : {}),
    });
  });
}

export function projectOutboundPayloadPlanForMirror(
  plan: readonly OutboundPayloadPlan[],
): OutboundPayloadMirror {
  return {
    text: plan
      .map(({ payload }) => resolveOutboundPayloadMirrorText(payload))
      .filter((text): text is string => Boolean(text))
      .join("\n"),
    mediaUrls: plan.flatMap((entry) => entry.parts.mediaUrls),
  };
}

export function summarizeOutboundPayloadForTransport(
  payload: ReplyPayload,
): NormalizedOutboundPayload {
  const parts = resolveSendableOutboundReplyParts(payload);
  const text = stripUnsupportedCitationControlMarkers(parts.text);
  const strippedSpokenText =
    typeof payload.spokenText === "string"
      ? stripUnsupportedCitationControlMarkers(payload.spokenText)
      : undefined;
  const spokenText = strippedSpokenText?.trim() ? strippedSpokenText : undefined;
  return {
    text,
    mediaUrls: parts.mediaUrls,
    audioAsVoice: payload.audioAsVoice === true ? true : undefined,
    presentation: payload.presentation,
    ...(payload.presentationTextMode ? { presentationTextMode: payload.presentationTextMode } : {}),
    delivery: payload.delivery,
    interactive: payload.interactive,
    channelData: payload.channelData,
    ...(payload.location ? { location: payload.location } : {}),
    ...(text || !spokenText ? {} : { hookContent: spokenText }),
    ...(payload.isStatusNotice === true ? { isStatusNotice: true } : {}),
  };
}

export function normalizeReplyPayloadsForDelivery(
  payloads: readonly ReplyPayload[],
): ReplyPayload[] {
  return projectOutboundPayloadPlanForDelivery(createOutboundPayloadPlan(payloads));
}

export function formatOutboundPayloadLog(
  payload: Pick<NormalizedOutboundPayload, "text" | "channelData" | "presentation"> & {
    mediaUrls: readonly string[];
  },
): string {
  const lines = payload.text ? [payload.text.trimEnd()] : [];
  for (const url of payload.mediaUrls) {
    lines.push(`Attachment: ${url}`);
  }
  // A terminal has no buttons; link buttons (for example a sign-in) print as "<label>: <url>".
  for (const block of payload.presentation?.blocks ?? []) {
    if (block.type === "buttons") {
      for (const button of block.buttons) {
        if (button.action?.type === "url") {
          lines.push(renderMessagePresentationControlFallbackLabel(button));
        }
      }
    }
  }
  return lines.join("\n");
}
