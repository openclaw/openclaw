import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  copyReplyPayloadMetadata,
  getReplyPayloadMetadata,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import type { NormalizeReplyOutcome } from "../../auto-reply/reply/normalize-reply.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";
import { findCodeRegions, isInsideCode } from "../../shared/text/code-ranges.js";
import { matchDeliveryAudioDirectiveEnd } from "../../utils/directive-tags.js";
import { createInlineReplyTagReader } from "../../utils/inline-reply-tags.js";

type CronChannelTransform = {
  apply: (payload: ReplyPayload) => ReplyPayload | null;
};

function shouldAttachDirectCronFallbackText(payload: ReplyPayload): boolean {
  return (
    Boolean(payload.channelData) &&
    !hasReplyPayloadContent(payload, { trimText: true, hasChannelData: false })
  );
}

export function normalizeDirectCronDeliveryPayloads(params: {
  deliveryPayloads: ReplyPayload[];
  outputText?: string;
  summary?: string;
  synthesizedText?: string;
  channelTransform?: CronChannelTransform;
}): NormalizeReplyOutcome<ReplyPayload[]> {
  const fallbackText =
    normalizeOptionalString(params.outputText) ??
    normalizeOptionalString(params.summary) ??
    normalizeOptionalString(params.synthesizedText);
  const hasContent = (payload: ReplyPayload) => {
    if (getReplyPayloadMetadata(payload)?.tts?.text?.trim()) {
      return true;
    }
    const parsed = payload.text ? parseReplyDirectives(payload.text) : undefined;
    return hasReplyPayloadContent(
      {
        ...payload,
        text: parsed ? parsed.text : payload.text,
        mediaUrls: [...(payload.mediaUrls ?? []), ...(parsed?.mediaUrls ?? [])],
      },
      { trimText: true },
    );
  };
  const candidates = params.deliveryPayloads.filter(hasContent);
  if (candidates.length === 0 && fallbackText && hasContent({ text: fallbackText })) {
    candidates.push({ text: fallbackText });
  }
  const fallbackIndex = fallbackText
    ? candidates.findLastIndex((payload) => normalizeOptionalString(payload.text) === fallbackText)
    : -1;
  let fallbackSourceIndex = fallbackIndex >= 0 ? fallbackIndex : undefined;
  if (
    fallbackText &&
    fallbackSourceIndex === undefined &&
    candidates.some(shouldAttachDirectCronFallbackText)
  ) {
    candidates.unshift({ text: fallbackText });
    fallbackSourceIndex = 0;
  }
  const prepared = candidates.map((payload) =>
    shouldAttachDirectCronFallbackText(payload) && fallbackText && fallbackSourceIndex !== undefined
      ? copyReplyPayloadMetadata(
          payload,
          Object.assign({}, payload, {
            fallbackText: { text: fallbackText, replacesPayloadIndex: fallbackSourceIndex },
          }),
        )
      : payload,
  );
  const accepted: Array<{ payload: ReplyPayload; sourceIndex: number }> = [];
  let channelSuppressed = false;
  for (const [index, candidate] of prepared.entries()) {
    const transformed = params.channelTransform
      ? params.channelTransform.apply(candidate)
      : candidate;
    if (transformed === null) {
      channelSuppressed = true;
    } else {
      accepted.push({ payload: transformed, sourceIndex: index });
    }
  }
  if (accepted.length === 0) {
    return {
      kind: "suppress",
      reason: channelSuppressed ? "channel_transform" : "empty",
    };
  }

  const acceptedFallbackIndex = accepted.findIndex(
    ({ sourceIndex }) => sourceIndex === fallbackSourceIndex,
  );
  const payloads = accepted.map(({ payload }) => {
    const fallbackMeta = payload.fallbackText;
    if (!fallbackMeta || fallbackMeta.replacesPayloadIndex !== fallbackSourceIndex) {
      return payload;
    }
    return copyReplyPayloadMetadata(
      payload,
      Object.assign({}, payload, {
        fallbackText:
          acceptedFallbackIndex < 0
            ? undefined
            : { ...fallbackMeta, replacesPayloadIndex: acceptedFallbackIndex },
      }),
    );
  });

  return { kind: "deliver", payload: payloads };
}

/** Heads the first text payload with `[job name]` when `cron.labelResults` is on. */
export function labelCronDeliveryPayloads(
  payloads: ReplyPayload[],
  job: { id: string; name?: string },
  cfg: Pick<OpenClawConfig, "cron"> | undefined,
): ReplyPayload[] {
  if (cfg?.cron?.labelResults !== true) {
    return payloads;
  }
  const index = payloads.findIndex(
    (payload) =>
      (!payload.isStatusNotice || payload.isError) &&
      Boolean(payload.text && parseReplyDirectives(payload.text).text.trim()) &&
      hasReplyPayloadContent(payload, { trimText: true }),
  );
  if (index < 0) {
    return payloads;
  }
  const payload = payloads[index]!;
  const source = payload.text ?? "";
  const codeRegions = findCodeRegions(source);
  const readReply = createInlineReplyTagReader(source);
  let offset = 0;
  while (offset < source.length) {
    const start = offset + (source.slice(offset).match(/^\s*/)?.[0].length ?? 0);
    if (isInsideCode(start, codeRegions) || !source.startsWith("[[", start)) {
      break;
    }
    const end = matchDeliveryAudioDirectiveEnd(source, start) ?? readReply(start)?.end;
    if (end === undefined) {
      break;
    }
    offset = end;
  }
  const rest = source.slice(offset);
  const restTrimmed = rest.trimStart();
  const contentStart = offset + (rest.length - restTrimmed.length);
  const leadingCode = codeRegions.find(
    (region) => region.block && region.start <= contentStart && contentStart < region.end,
  );
  const body = leadingCode ? source.slice(Math.max(offset, leadingCode.start)) : restTrimmed;
  const separator = leadingCode && /^[\t ]/.test(body) ? "\n\n" : "\n";
  const text = `${source.slice(0, offset)}[${normalizeOptionalString(job.name) ?? job.id}]${separator}${body}`;
  const labeled = copyReplyPayloadMetadata(payload, { ...payload, text });
  return payloads.map((entry, at) => {
    if (at === index) {
      return labeled;
    }
    if (entry.fallbackText?.replacesPayloadIndex !== index) {
      return entry;
    }
    return copyReplyPayloadMetadata(entry, {
      ...entry,
      fallbackText: { ...entry.fallbackText, text },
    });
  });
}

export function appendCronRunInspectionLink(
  payloads: ReplyPayload[],
  inspectionUrl: string | undefined,
  channel: string,
): ReplyPayload[] {
  const index = payloads.findLastIndex((payload) => payload.text?.trim());
  if (!inspectionUrl || index < 0) {
    return payloads;
  }
  const payload = payloads[index]!;
  const link =
    channel === "telegram" || channel === "discord"
      ? `[Inspect run](${inspectionUrl.replace(/[()]/g, (char) => (char === "(" ? "%28" : "%29"))})`
      : `Inspect: ${inspectionUrl}`;
  const linked = copyReplyPayloadMetadata(payload, {
    ...payload,
    text: `${payload.text}\n${link}`,
  });
  return payloads.map((entry, at) => (at === index ? linked : entry));
}
