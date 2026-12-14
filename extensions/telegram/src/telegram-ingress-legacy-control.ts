const LEGACY_PLAIN_ABORT_TEXTS = new Set([
  "stop",
  "esc",
  "abort",
  "exit",
  "interrupt",
  "detente",
  "deten",
  "detén",
  "arrete",
  "arrête",
  "停止",
  "停下来",
  "暂停",
  "やめて",
  "止めて",
  "रुको",
  "توقف",
  "стоп",
  "остановись",
  "останови",
  "остановить",
  "прекрати",
  "halt",
  "anhalten",
  "aufhören",
  "hoer auf",
  "stopp",
  "pare",
  "stop openclaw",
  "openclaw stop",
  "stop action",
  "stop current action",
  "stop run",
  "stop current run",
  "stop agent",
  "stop the agent",
  "stop don't do anything",
  "stop dont do anything",
  "stop do not do anything",
  "stop doing anything",
  "do not do that",
  "please stop",
  "stop please",
]);
const LEGACY_ABORT_PUNCTUATION = String.raw`[.!?！？…,，。;；:：'"’”)\]}]`;
const LEGACY_ABORT_TRAILING_PUNCTUATION = new RegExp(
  `(?<!${LEGACY_ABORT_PUNCTUATION})${LEGACY_ABORT_PUNCTUATION}+$`,
  "u",
);

export function isTelegramIngressLegacyControlText(text: unknown): boolean {
  return (
    typeof text === "string" &&
    LEGACY_PLAIN_ABORT_TEXTS.has(
      text
        .trim()
        .toLowerCase()
        .replace(/[’`]/g, "'")
        .replace(/\s+/g, " ")
        .replace(LEGACY_ABORT_TRAILING_PUNCTUATION, "")
        .trim(),
    )
  );
}
