import {
  TALK_CONSULT_ALREADY_DELIVERED_MESSAGE,
  TALK_CONSULT_VOICE_REPLY_FIELD,
} from "../../shared/talk-consult-voice-reply.js";

const RETENTION_MS = 10 * 60_000;
const spokenByRun = new Map<
  string,
  { connId: string; texts: string[]; timer: ReturnType<typeof setTimeout> }
>();

export function rememberSteeredConsultSpokenText(runId: string, connId: string, text: string) {
  const entry = spokenByRun.get(runId);
  if (entry?.connId === connId) {
    entry.texts.push(text);
    return;
  }
  if (entry) {
    clearTimeout(entry.timer);
  }
  const timer = setTimeout(() => spokenByRun.delete(runId), RETENTION_MS);
  timer.unref?.();
  spokenByRun.set(runId, { connId, texts: [text], timer });
}

export function takeSteeredConsultVoiceFinal(
  runId: string,
  message: Record<string, unknown> | undefined,
): { connId: string; message: Record<string, unknown> } | undefined {
  const entry = spokenByRun.get(runId);
  const finalText = readMessageText(message);
  if (!entry || !finalText.trim()) {
    return undefined;
  }
  spokenByRun.delete(runId);
  clearTimeout(entry.timer);
  const paragraphs = (value: string) =>
    value
      .split(/\n\s*\n/)
      .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
      .filter(Boolean);
  const remaining = paragraphs(finalText);
  const before = remaining.length;
  for (const spoken of entry.texts.map(paragraphs)) {
    const start = remaining.findIndex((_, index) =>
      spoken.every((paragraph, offset) => remaining[index + offset] === paragraph),
    );
    if (spoken.length > 0 && start >= 0) {
      remaining.splice(start, spoken.length);
    }
  }
  if (!message || remaining.length === before) {
    return undefined;
  }
  const voiceText = remaining.join("\n\n");
  const text = voiceText || TALK_CONSULT_ALREADY_DELIVERED_MESSAGE;
  return {
    connId: entry.connId,
    message: {
      ...message,
      content: [{ type: "text", text }],
      text,
      ...(voiceText ? {} : { [TALK_CONSULT_VOICE_REPLY_FIELD]: true }),
    },
  };
}

function readMessageText(message: Record<string, unknown> | undefined): string {
  if (typeof message?.text === "string") {
    return message.text;
  }
  return Array.isArray(message?.content)
    ? message.content
        .map((block: unknown) =>
          block && typeof block === "object" && (block as { type?: unknown }).type === "text"
            ? String((block as { text?: unknown }).text ?? "")
            : "",
        )
        .join("\n\n")
    : "";
}
