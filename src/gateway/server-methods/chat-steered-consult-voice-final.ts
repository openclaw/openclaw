import { ASSISTANT_DISPLAY_CONTENT_FIELD } from "../../shared/assistant-display-content.js";
import { TALK_CONSULT_ALREADY_DELIVERED_MESSAGE } from "../../shared/talk-consult-voice-reply.js";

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
): { connId: string; message: Record<string, unknown>; projected: true } | undefined {
  const entry = spokenByRun.get(runId);
  const finalText = readMessageText(message);
  if (!message || !entry || !finalText.trim()) {
    return undefined;
  }
  spokenByRun.delete(runId);
  clearTimeout(entry.timer);
  const normalize = (paragraph: string) => paragraph.replace(/\s+/g, " ").trim();
  const split = (value: string) => value.split(/\n\s*\n/).filter((part) => normalize(part));
  const remaining = split(finalText);
  const before = remaining.length;
  for (const spoken of entry.texts.map((text) => split(text).map(normalize))) {
    const start = remaining.findIndex((_, index) =>
      spoken.every((paragraph, offset) => normalize(remaining[index + offset] ?? "") === paragraph),
    );
    if (spoken.length > 0 && start >= 0) {
      remaining.splice(start, spoken.length);
    }
  }
  if (remaining.length === before) {
    return undefined;
  }
  const text = remaining.join("\n\n") || TALK_CONSULT_ALREADY_DELIVERED_MESSAGE;
  const { text: _fullText, [ASSISTANT_DISPLAY_CONTENT_FIELD]: display, ...rest } = message;
  return {
    connId: entry.connId,
    projected: true,
    message: {
      ...rest,
      content: [{ type: "text", text }],
      [ASSISTANT_DISPLAY_CONTENT_FIELD]: Array.isArray(display) ? display : message.content,
    },
  };
}

function readMessageText(message: Record<string, unknown> | undefined): string {
  const text = Array.isArray(message?.content)
    ? message.content
        .map((block: unknown) =>
          block && typeof block === "object" && (block as { type?: unknown }).type === "text"
            ? String((block as { text?: unknown }).text ?? "")
            : "",
        )
        .filter(Boolean)
        .join("\n\n")
    : "";
  return text || (typeof message?.text === "string" ? message.text : "");
}
