import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { readAudioTranscriptPayload } from "../../shared/audio-transcript.js";
import { stripEnvelope } from "../../shared/chat-envelope.js";
import {
  createTextPartCodeRegionResolver,
  findCodeRegions,
  isInsideCode,
  type CodeRegion,
} from "../../shared/text/code-ranges.js";
import { escapeMarkdownText } from "../../shared/text/escape-markdown.js";
import { stripInternalMetadataForDisplay } from "./display-text-sanitize.js";

const MESSAGE_ID_LINE = /^\s*\[message_id:\s*[^\]]+\]\s*$/i;
const SUBAGENT_TASK_PREFIX =
  /^\[Subagent Context\] You are running as a subagent \(depth \d+\/\d+\)\. Complete the current \[Subagent Task\]; inherited conversation is background context, not your assignment\.\n\n(?:\[Subagent Context\] This subagent session is persistent and remains available for thread follow-up messages\.\n\n)?\[Subagent Task\]\n\n/u;
const SUBAGENT_TASK_SUFFIX = "\n\nBegin. Execute the assigned task to completion.";
const AUDIO_TRANSCRIPT_LINE = /^\[Audio[^\n]*/gmu;

function readAudioTranscript(line: string): string | undefined {
  const payload = readAudioTranscriptPayload(line);
  const transcript = payload === undefined ? undefined : safeParseJson(payload);
  return typeof transcript === "string" ? transcript : undefined;
}

function maskAudioTranscriptCode(text: string): string {
  return text.replace(AUDIO_TRANSCRIPT_LINE, (line) =>
    readAudioTranscript(line) === undefined ? line : line.replaceAll("`", " "),
  );
}

function projectAudioTranscripts(text: string, readCodeRegions?: () => CodeRegion[]): string {
  let regions: CodeRegion[] | undefined;
  return text.replace(AUDIO_TRANSCRIPT_LINE, (line: string, offset: number) => {
    const transcript = readAudioTranscript(line);
    if (
      transcript === undefined ||
      isInsideCode(
        offset,
        (regions ??= readCodeRegions?.() ?? findCodeRegions(maskAudioTranscriptCode(text))),
      )
    ) {
      return line;
    }
    const quote = escapeMarkdownText(transcript)
      .split(/\r?\n/u)
      .map(
        (lineText) =>
          `> ${lineText.replace(/^[ \t]/u, (space) => (space === " " ? "&#32;" : "&#9;"))}`,
      )
      .join("\n");
    return `\n**[Transcription]**\n${quote}\n`;
  });
}

function stripUserEnvelope(text: string): string {
  let displayText = stripEnvelope(stripInternalMetadataForDisplay(text));
  if (/\[message_id:/i.test(displayText)) {
    const normalized = displayText.replace(/\r\n/g, "\n");
    const lines = normalized.split("\n");
    let offset = 0;
    let regions: CodeRegion[] | undefined;
    const filtered = lines.filter((line) => {
      const markerOffset = line.search(/\[message_id:/i);
      const shouldRemove =
        markerOffset >= 0 &&
        MESSAGE_ID_LINE.test(line) &&
        !isInsideCode(offset + markerOffset, (regions ??= findCodeRegions(normalized)));
      offset += line.length + 1;
      return !shouldRemove;
    });
    if (filtered.length !== lines.length) {
      displayText = filtered.join("\n");
    }
  }
  const prefix = displayText.match(SUBAGENT_TASK_PREFIX);
  if (!prefix) {
    return displayText;
  }
  const task = displayText.slice(prefix[0].length);
  return task.endsWith(SUBAGENT_TASK_SUFFIX) ? task.slice(0, -SUBAGENT_TASK_SUFFIX.length) : task;
}

export function stripUserEnvelopeForDisplay(text: string): string {
  return projectAudioTranscripts(stripUserEnvelope(text));
}

export function stripUserEnvelopePartsForDisplay(parts: string[]): string[] {
  const stripped = parts.map(stripUserEnvelope);
  let codeRegions: ReturnType<typeof createTextPartCodeRegionResolver> | undefined;
  return stripped.map((part, index) =>
    projectAudioTranscripts(part, () =>
      (codeRegions ??= createTextPartCodeRegionResolver(stripped.map(maskAudioTranscriptCode)))(
        index,
      ),
    ),
  );
}
