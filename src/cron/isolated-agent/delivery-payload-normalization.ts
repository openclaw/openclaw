// Normalizes cron result and notification payloads before custody, TTS, or transport.
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { copyReplyPayloadMetadata, type ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { NormalizeReplyOutcome } from "../../auto-reply/reply/normalize-reply.js";
import { parseReplyDirectives } from "../../auto-reply/reply/reply-directives.js";
import { hasReplyPayloadContent } from "../../interactive/payload.js";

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

/**
 * Heads the first text payload with the job's name (id when unnamed) so an announced
 * result says which automation produced it. A payload without text stays unlabeled:
 * a label alone must never count as the delivered report.
 */
export function labelCronDeliveryPayloads(
  payloads: ReplyPayload[],
  job: { id: string; name?: string },
): ReplyPayload[] {
  const index = payloads.findIndex(
    (payload) =>
      Boolean(payload.text && parseReplyDirectives(payload.text).text.trim()) &&
      hasReplyPayloadContent(payload, { trimText: true }),
  );
  if (index < 0) {
    return payloads;
  }
  const payload = payloads[index]!;
  const directives = /^(?:\s*\[\[[^\]]*\]\])*/.exec(payload.text ?? "")?.[0] ?? "";
  const body = (payload.text ?? "").slice(directives.length).trimStart();
  const text = `${directives}[${normalizeOptionalString(job.name) ?? job.id}]\n${body}`;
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

/**
 * Appends the Control UI run-inspection link to the last visible payload.
 * Callers invoke this only after silent-reply suppression so a link cannot turn
 * a silent or empty run into a visible announcement; the payload is replaced
 * rather than mutated because payload objects can be aliased by the caller.
 */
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
  // These channels render Markdown links natively without replacing the reply
  // with a card or competing with its existing interactive controls. Encode
  // Markdown URL delimiters so configured origins/base paths stay one link.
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
