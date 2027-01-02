import path from "node:path";
import { basenameFromAnyPath } from "@openclaw/media-core/file-name";
import { isAudioFileName } from "@openclaw/media-core/mime";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { normalizeMediaFacts, type MediaFact } from "../media/media-facts.js";
import { getMediaDir } from "../media/store-path.js";
import type { RuntimeMsgContext as MsgContext } from "./templating.js";

function stripDarwinPrivatePrefix(value: string): string {
  return value.startsWith("/private/var/") ? value.slice("/private".length) : value;
}

export function normalizeManagedInboundMediaRef(value: string): string {
  if (!path.isAbsolute(value)) {
    return value;
  }
  const mediaDir = stripDarwinPrivatePrefix(path.resolve(getMediaDir()));
  const candidate = stripDarwinPrivatePrefix(path.resolve(value));
  const inboundDir = path.join(mediaDir, "inbound");
  const relativeToInbound = path.relative(inboundDir, candidate);
  if (
    !relativeToInbound ||
    relativeToInbound.startsWith("..") ||
    path.isAbsolute(relativeToInbound)
  ) {
    return value;
  }
  return `media://inbound/${path.basename(candidate)}`;
}

function sanitizeInlineMediaNoteValue(value: string | undefined): string {
  const trimmed = value?.trim();
  if (!trimmed) {
    return "";
  }
  return normalizeManagedInboundMediaRef(trimmed)
    .replace(/[\p{Cc}\]]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatMediaAttachedLine(fact: MediaFact, index: number, total: number): string {
  const prefix = total > 1 ? `[media attached ${index}/${total}: ` : "[media attached: ";
  const pathValue = sanitizeInlineMediaNoteValue(fact.path);
  const typeRaw = sanitizeInlineMediaNoteValue(fact.contentType ?? fact.kind);
  const typePart = typeRaw ? ` (${typeRaw})` : "";
  const urlRaw = sanitizeInlineMediaNoteValue(fact.url);
  const urlPart = urlRaw && urlRaw !== pathValue ? ` | ${urlRaw}` : "";
  const fileName = truncateUtf16Safe(
    sanitizeInlineMediaNoteValue(basenameFromAnyPath(fact.fileName ?? "")),
    256,
  );
  const fileNamePart = fileName ? ` ${JSON.stringify(fileName)}` : "";
  return `${prefix}${pathValue}${typePart}${urlPart}${fileNamePart}]`;
}

const AUDIO_EXTENSIONS_WITHOUT_CANONICAL_MIME = [".webm", ".wma", ".alac"] as const;

function isAudioPath(pathLocal: string | undefined): boolean {
  if (!pathLocal) {
    return false;
  }
  if (isAudioFileName(pathLocal)) {
    return true;
  }
  const lower = normalizeLowercaseStringOrEmpty(pathLocal);
  return AUDIO_EXTENSIONS_WITHOUT_CANONICAL_MIME.some((extension) => lower.endsWith(extension));
}

function isValidAttachmentIndex(index: number, attachmentCount: number): boolean {
  return Number.isSafeInteger(index) && index >= 0 && index < attachmentCount;
}

function collectTranscribedAudioAttachmentIndices(
  ctx: MsgContext,
  attachmentCount: number,
): Set<number> {
  const transcribedAudioIndices = new Set<number>();
  for (const output of ctx.MediaUnderstanding ?? []) {
    if (
      output.kind === "audio.transcription" &&
      isValidAttachmentIndex(output.attachmentIndex, attachmentCount)
    ) {
      transcribedAudioIndices.add(output.attachmentIndex);
    }
  }
  for (const decision of ctx.MediaUnderstandingDecisions ?? []) {
    if (decision.capability !== "audio" || decision.outcome !== "success") {
      continue;
    }
    for (const attachment of decision.attachments) {
      if (
        attachment.chosen?.outcome === "success" &&
        isValidAttachmentIndex(attachment.attachmentIndex, attachmentCount)
      ) {
        transcribedAudioIndices.add(attachment.attachmentIndex);
      }
    }
  }
  return transcribedAudioIndices;
}

type InboundMediaNoteProjection = {
  text?: string;
  media: MediaFact[];
  mediaIndexes: number[];
};

export function buildInboundMediaNoteProjection(
  ctx: MsgContext,
  omitIndexes?: ReadonlySet<number>,
): InboundMediaNoteProjection {
  const facts = normalizeMediaFacts(ctx.media);
  const entries = facts.flatMap((fact, index) =>
    (fact.path || fact.url) && !omitIndexes?.has(index) ? [{ fact, index }] : [],
  );
  if (entries.length === 0) {
    return { media: [], mediaIndexes: [] };
  }

  const transcribedAudioIndices = collectTranscribedAudioAttachmentIndices(ctx, facts.length);
  const canStripSingleAttachmentByTranscript =
    Boolean(ctx.Transcript?.trim()) && facts.length === 1;

  const visibleEntries = entries.filter((entry) => {
    if (entry.fact.nativeAudio) {
      return true;
    }
    const normalizedType = normalizeLowercaseStringOrEmpty(
      entry.fact.contentType ?? entry.fact.kind,
    );
    const isAudioByMime = normalizedType === "audio" || normalizedType.startsWith("audio/");
    const isAudioEntry =
      entry.fact.kind === "audio" || isAudioPath(entry.fact.path) || isAudioByMime;
    return (
      !isAudioEntry ||
      !(
        entry.fact.transcribed === true ||
        transcribedAudioIndices.has(entry.index) ||
        (canStripSingleAttachmentByTranscript && entry.index === 0)
      )
    );
  });
  if (visibleEntries.length === 0) {
    return { media: [], mediaIndexes: [] };
  }
  const describedImageIndices = new Set(
    ctx.MediaUnderstanding?.flatMap((output) =>
      output.kind === "image.description" ? [output.attachmentIndex] : [],
    ) ?? [],
  );
  const media = visibleEntries.map((entry) =>
    describedImageIndices.has(entry.index)
      ? { ...entry.fact, hydrationSuppressed: true }
      : entry.fact,
  );
  const mediaIndexes = visibleEntries.map((entry) => entry.index);
  const described = visibleEntries.filter((entry) => !entry.fact.nativeAudio);
  const count = described.length;
  const lines = described.map((entry, index) =>
    formatMediaAttachedLine(entry.fact, index + 1, count),
  );
  if (count > 1) {
    lines.unshift(`[media attached: ${count} files]`);
  }
  return { text: lines.join("\n") || undefined, media, mediaIndexes };
}
