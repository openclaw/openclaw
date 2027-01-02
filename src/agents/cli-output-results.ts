import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { splitMediaFromOutput } from "../media/parse.js";
import type { PluginTextReplacement } from "../plugins/cli-backend.types.js";
import type { CliOutput } from "./cli-output-contracts.js";
import { applyPluginTextReplacements } from "./plugin-text-transforms.js";

function mapPreToolText(
  observations: NonNullable<CliOutput["preToolText"]>,
  replacements: PluginTextReplacement[],
) {
  let sourceOffset = 0;
  let outputOffset = 0;
  let index = 0;
  const mapped: NonNullable<CliOutput["preToolText"]> = [];
  const transformPart = (part: string) => {
    const ranges = [];
    const sourceEnd = sourceOffset + part.length;
    while (index < observations.length && observations[index]!.offset < sourceEnd) {
      const entry = observations[index++]!;
      const start = entry.offset - sourceOffset;
      ranges.push({ start, end: start + entry.text.length, entry });
    }
    const rendered = applyPluginTextReplacements(part, replacements, ranges);
    for (const { start, end, entry } of ranges) {
      mapped.push({
        ...entry,
        sourceText: entry.text,
        offset: outputOffset + start,
        text: rendered.slice(start, end),
      });
    }
    sourceOffset = sourceEnd + 2;
    outputOffset += rendered.length + 2;
    return rendered;
  };
  return { mapped, transformPart };
}

export function transformCliResultText(
  output: CliOutput,
  replacements?: PluginTextReplacement[],
): CliOutput {
  const mapping =
    output.preToolText?.length && replacements?.length
      ? mapPreToolText(output.preToolText, replacements)
      : undefined;
  const transformPart = (part: string) => applyPluginTextReplacements(part, replacements);
  const streamedTextParts = output.streamedTextParts?.map(mapping?.transformPart ?? transformPart);
  const textParts = output.textParts?.map(
    (!streamedTextParts && mapping?.transformPart) || transformPart,
  );
  const text =
    mapping && !textParts && !streamedTextParts
      ? mapping.transformPart(output.text)
      : applyPluginTextReplacements(output.text, replacements);
  return {
    ...output,
    ...(mapping && { preToolText: mapping.mapped }),
    rawText: output.text,
    ...(output.pendingNativeText
      ? { pendingNativeText: applyPluginTextReplacements(output.pendingNativeText, replacements) }
      : {}),
    text,
    ...(textParts && { textParts }),
    ...(streamedTextParts && { streamedTextParts }),
  };
}

export function withCliRawFinalText(output: CliOutput, finalMessageText: string): CliOutput {
  if (finalMessageText !== output.text.trim()) {
    return { ...output, rawFinalText: finalMessageText };
  }
  const { rawFinalText: _staleFinalText, ...current } = output;
  return current;
}

function resultTextParts(output: CliOutput | null): string[] {
  const text = output?.text.trim();
  return output?.textParts ?? (text ? [text] : []);
}

export function appendCliResultText(
  previous: CliOutput | null,
  nextText: string,
  streamedText = nextText,
) {
  const previousParts = resultTextParts(previous);
  const previousStreamedParts = previous?.streamedTextParts ?? previousParts;
  const completed = Boolean(nextText) && streamedText !== previousStreamedParts.at(-1);
  const completedText = completed ? nextText : "";
  const textParts = completed ? [...previousParts, nextText] : previousParts;
  const previousText = previous?.text.trim() ?? "";
  return {
    text:
      completed && previousText ? `${previousText}\n${nextText}` : completedText || previousText,
    textParts,
    completedText,
    streamedTextParts: completed ? [...previousStreamedParts, streamedText] : previousStreamedParts,
  };
}

export type CliMediaDirectives = { mediaUrls: string[]; audioAsVoice: boolean };

export function extractCliMediaDirectives(text: string): CliMediaDirectives & { text: string } {
  const split = splitMediaFromOutput(text);
  return {
    text: split.text.trim(),
    mediaUrls: split.mediaUrls ?? [],
    audioAsVoice: Boolean(split.audioAsVoice),
  };
}

function serializeCliMediaDirective(url: string): string {
  const trailing = url.at(-1) ?? "";
  const needsQuote = /[\s"'`]/u.test(url) || [",", "\\", ")", "]", "}", "`"].includes(trailing);
  if (!needsQuote) {
    return `MEDIA:${url}`;
  }
  const quote = ['"', "'", "`"].find((candidate) => !url.includes(candidate)) ?? "'";
  return `MEDIA:${quote}${url}${quote}`;
}

export function prependCliMediaDirectives(directives: CliMediaDirectives, answer: string): string {
  const answerMedia = new Set(splitMediaFromOutput(answer).mediaUrls);
  const mediaUrls = [...new Set(directives.mediaUrls)].filter((url) => !answerMedia.has(url));
  if (!mediaUrls.length && !(directives.audioAsVoice && answerMedia.size)) {
    return answer;
  }
  const lines = [
    ...(directives.audioAsVoice ? ["[[audio_as_voice]]"] : []),
    ...mediaUrls.map(serializeCliMediaDirective),
  ];
  return answer ? [...lines, answer].join("\n") : lines.join("\n");
}

export function omitCliPreToolText(streamedText: string, answer: string): string {
  const notes = extractCliMediaDirectives(
    streamedText.slice(0, streamedText.length - answer.length),
  );
  return prependCliMediaDirectives(notes, answer);
}

export function recordItemText(
  parsed: Record<string, unknown>,
  texts: string[],
  finalItemText: string | undefined,
): string | undefined {
  const item = isRecord(parsed.item) ? parsed.item : null;
  if (!item) {
    return finalItemText;
  }
  const type = normalizeLowercaseStringOrEmpty(item.type);
  if (!type || type.includes("message")) {
    if (typeof item.text !== "string") {
      return finalItemText;
    }
    texts.push(item.text);
    return item.text;
  }
  return type.includes("reasoning") ? finalItemText : undefined;
}
