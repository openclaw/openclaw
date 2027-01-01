import type {
  MediaAttachmentDisposition,
  MediaUnderstandingCapability,
  MediaUnderstandingDecision,
  MediaUnderstandingModelDecision,
  MediaUnderstandingOutput,
} from "./types.js";

export function formatModelDecisionLabel(
  decision: Pick<MediaUnderstandingModelDecision, "provider" | "model">,
): string | undefined {
  const provider = decision.provider?.trim();
  if (!provider) {
    return undefined;
  }
  const model = decision.model?.trim();
  if (!model || model === provider) {
    return provider;
  }
  return provider.endsWith("/") || model.startsWith("/")
    ? `${provider} ${model}`
    : `${provider}/${model}`;
}

export function formatDecisionSummary(decision: MediaUnderstandingDecision): string {
  const { attachments } = decision;
  const total = attachments.length;
  const success = attachments.filter((entry) => entry.chosen?.outcome === "success").length;
  const chosen = attachments.find((entry) => entry.chosen)?.chosen;
  const modelLabel = chosen ? formatModelDecisionLabel(chosen) : undefined;
  const backendLabel = chosen?.observedBackend
    ? ` observed=${chosen.observedBackend}`
    : chosen?.requestedBackend
      ? ` requested=${chosen.requestedBackend}`
      : "";
  const failed = decision.outcome === "failed";
  const match = findDecisionReasonMatch(decision, failed ? "failed" : undefined);
  const shortReason = summarizeDecisionReason(match?.reason);
  const disposition =
    failed && match ? decision.attachmentDispositions?.[match.attachmentIndex] : undefined;
  const code = disposition?.kind === "failed" ? disposition.code : undefined;
  const countLabel = total > 0 ? ` (${success}/${total})` : "";
  const viaLabel = modelLabel ? ` via ${modelLabel}${backendLabel}` : "";
  const reasonLabel = shortReason ? ` reason=${shortReason}${code ? ` code=${code}` : ""}` : "";
  return `${decision.capability}: ${decision.outcome}${countLabel}${viaLabel}${reasonLabel}`;
}

export function findDecisionReason(
  decision: MediaUnderstandingDecision,
  outcome?: MediaUnderstandingModelDecision["outcome"],
): string | undefined {
  return findDecisionReasonMatch(decision, outcome)?.reason;
}

function findDecisionReasonMatch(
  decision: MediaUnderstandingDecision,
  outcome?: MediaUnderstandingModelDecision["outcome"],
): { reason: string; attachmentIndex: number } | undefined {
  for (const attachment of decision.attachments) {
    for (const attempt of attachment.attempts) {
      if (outcome && attempt.outcome !== outcome) {
        continue;
      }
      if (!attempt.reason?.trim()) {
        continue;
      }
      return { reason: attempt.reason, attachmentIndex: attachment.attachmentIndex };
    }
  }
  return undefined;
}

export function normalizeDecisionReason(reason?: string): string | undefined {
  const trimmed = reason?.trim();
  if (!trimmed) {
    return undefined;
  }
  const normalized = trimmed.replace(/^(?:Error|ProviderHttpError):\s*/i, "").trim();
  return normalized || undefined;
}

export function summarizeDecisionReason(reason?: string): string | undefined {
  const normalized = normalizeDecisionReason(reason);
  if (!normalized) {
    return undefined;
  }
  return normalized.split(/:|\s+\[request_id=/)[0]?.trim() || undefined;
}

const sectionByKind = {
  "audio.transcription": { title: "Audio", label: "Transcript" },
  "image.description": { title: "Image", label: "Description" },
  "video.description": { title: "Video", label: "Description" },
} satisfies Record<
  MediaUnderstandingOutput["kind"],
  { title: string; label: "Transcript" | "Description" }
>;

export function formatMediaUnderstandingBody(params: {
  body?: string;
  outputs: MediaUnderstandingOutput[];
}): string {
  const outputs = params.outputs.filter((output) => output.text.trim());
  if (outputs.length === 0) {
    return params.body ?? "";
  }

  const userText = params.body?.trim() || undefined;
  const sections: string[] = [];
  if (userText && outputs.length > 1) {
    sections.push(`User text:\n${userText}`);
  }

  const counts = new Map<MediaUnderstandingOutput["kind"], number>();
  for (const output of outputs) {
    counts.set(output.kind, (counts.get(output.kind) ?? 0) + 1);
  }
  const seen = new Map<MediaUnderstandingOutput["kind"], number>();

  for (const output of outputs) {
    const count = counts.get(output.kind) ?? 1;
    const next = (seen.get(output.kind) ?? 0) + 1;
    seen.set(output.kind, next);
    const suffix = count > 1 ? ` ${next}/${count}` : "";
    const section = sectionByKind[output.kind];
    const userSection = outputs.length === 1 && userText ? `User text:\n${userText}\n` : "";
    sections.push(`[${section.title}${suffix}]\n${userSection}${section.label}:\n${output.text}`);
  }

  return sections.join("\n\n").trim();
}

export function formatAudioTranscriptForDisplay(params: {
  caption?: string;
  transcript: string;
}): string {
  const transcript = params.transcript.trim();
  return [
    transcript ? `Transcript:\n${transcript}` : undefined,
    params.caption?.trim() ? params.caption : undefined,
  ]
    .filter((section) => section !== undefined)
    .join("\n\n");
}

export function formatAudioTranscripts(outputs: MediaUnderstandingOutput[]): string {
  return outputs
    .map((output, index) =>
      outputs.length === 1 ? output.text : `Audio ${index + 1}:\n${output.text}`,
    )
    .join("\n\n");
}

const MAX_SKIPPED_FILE_MARKERS = 5;

function renderSkippedFileOverflowSummary(count: number): string {
  return `[${count} more attachment${count === 1 ? "" : "s"} skipped]`;
}

export function renderMediaAttachmentDisposition(
  capability: MediaUnderstandingCapability,
  disposition: MediaAttachmentDisposition,
): string | null {
  const label = `${capability[0]?.toUpperCase()}${capability.slice(1)}`;
  switch (disposition.kind) {
    case "handled":
    case "handed-to-native-vision":
      return null;
    case "not-selected":
      return `[${label} attachment not processed: attachment limit reached]`;
    case "capability-disabled":
      return `[${label} attachment not analyzed: ${capability} understanding is disabled]`;
    case "no-model":
      return `[${label} attachment not analyzed: no ${capability}-understanding model is configured]`;
    case "scope-denied":
      return `[${label} attachment not analyzed in this chat]`;
    case "failed":
      return disposition.status === undefined
        ? `[${label} attachment could not be analyzed]`
        : `[${label} attachment could not be analyzed (HTTP ${disposition.status}${disposition.code ? ` code=${disposition.code}` : ""})]`;
    default:
      return disposition satisfies never;
  }
}

export type AttachmentContextBlock = { text: string; consumesMarkerBudget: boolean };

export type MediaAttachmentMarker = AttachmentContextBlock & { videoFactIndex?: number };

export function applyAttachmentMarkerBudget(blocks: AttachmentContextBlock[]): string[] {
  const rendered: string[] = [];
  let markers = 0;
  let overflow = 0;
  for (const block of blocks) {
    if (block.consumesMarkerBudget && markers >= MAX_SKIPPED_FILE_MARKERS) {
      overflow += 1;
      continue;
    }
    markers += Number(block.consumesMarkerBudget);
    rendered.push(block.text);
  }
  return overflow > 0 ? [...rendered, renderSkippedFileOverflowSummary(overflow)] : rendered;
}
