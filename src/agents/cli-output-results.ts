import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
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
  const textParts = output.textParts?.map(
    mapping?.transformPart ?? ((part) => applyPluginTextReplacements(part, replacements)),
  );
  const text =
    mapping && !textParts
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
  };
}

export function withCliRawFinalText(output: CliOutput, finalMessageText: string): CliOutput {
  if (finalMessageText !== output.text.trim()) {
    return { ...output, rawFinalText: finalMessageText };
  }
  const { rawFinalText: _staleFinalText, ...current } = output;
  return current;
}

export function appendCliResultPart(previousParts: string[], nextText: string) {
  const completedText = nextText === previousParts.at(-1) ? "" : nextText;
  const textParts = completedText ? [...previousParts, completedText] : previousParts;
  return { textParts, completedText };
}

export function appendCliResultText(previous: CliOutput | null, nextText: string) {
  const previousText = previous?.text.trim() ?? "";
  const previousParts = previous?.textParts ?? (previousText ? [previousText] : []);
  const { textParts, completedText } = appendCliResultPart(previousParts, nextText);
  const text = completedText
    ? previousText
      ? `${previousText}\n${completedText}`
      : completedText
    : previousText;
  return { text, textParts, completedText };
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
