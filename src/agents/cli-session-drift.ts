import { readInterSessionPromptEnvelope } from "../sessions/input-provenance.js";

type CliSessionContentDriftReason = "system-prompt" | "prompt-tools";

const CLI_SESSION_DRIFT_NOTE_PREFIX =
  "OpenClaw resumed this CLI session after prompt content changed.";

export function buildCliSessionDriftNote(reasons: readonly CliSessionContentDriftReason[]): string {
  return `${CLI_SESSION_DRIFT_NOTE_PREFIX} Follow the current turn's instructions; changed=${reasons.join(",")}.`;
}

const CLI_SESSION_DRIFT_NOTES = [
  buildCliSessionDriftNote(["system-prompt"]),
  buildCliSessionDriftNote(["prompt-tools"]),
  buildCliSessionDriftNote(["system-prompt", "prompt-tools"]),
];

export function stripCliSessionDriftNote(text: string): string {
  const envelopeLength = readInterSessionPromptEnvelope(text)?.length ?? 0;
  const separator = envelopeLength > 0 ? "\n" : "\n\n";
  for (const note of CLI_SESSION_DRIFT_NOTES) {
    const prefix = `${note}${separator}`;
    if (text.startsWith(prefix, envelopeLength)) {
      return text.slice(0, envelopeLength) + text.slice(envelopeLength + prefix.length);
    }
  }
  return text;
}
