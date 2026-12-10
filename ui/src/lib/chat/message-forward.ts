/** Forwarding must fit one chat message; keep the quoted body readable. */
export const FORWARD_QUOTE_MAX_CHARS = 2000;

export type ForwardCandidate = {
  key: string;
  label: string;
  updatedAt: number | null;
};

export type ForwardSource = {
  sessionKey: string;
  sessionLabel?: string | null;
  messageId?: string | null;
  messageText: string;
  sentAt: number;
};

/** Drops the current session, blank keys, and anything without usable text. */
export function forwardCandidates(
  rows: readonly { key?: string | null; label?: string | null; updatedAt?: number | null }[],
  currentSessionKey: string,
): ForwardCandidate[] {
  const seen = new Set<string>();
  const result: ForwardCandidate[] = [];
  for (const row of rows) {
    const key = row.key?.trim();
    if (!key || key === currentSessionKey || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push({
      key,
      label: row.label?.trim() || key,
      updatedAt: typeof row.updatedAt === "number" ? row.updatedAt : null,
    });
  }
  return result;
}

/** Case-insensitive substring match over the label and the session key. */
export function filterForwardCandidates(
  candidates: readonly ForwardCandidate[],
  query: string,
): ForwardCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return [...candidates];
  }
  return candidates.filter(
    (candidate) =>
      candidate.label.toLowerCase().includes(needle) ||
      candidate.key.toLowerCase().includes(needle),
  );
}

function quoteLines(text: string): string {
  const trimmed = text.trim();
  const body =
    trimmed.length <= FORWARD_QUOTE_MAX_CHARS
      ? trimmed
      : `${trimmed.slice(0, FORWARD_QUOTE_MAX_CHARS).trimEnd()}…`;
  return body
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

/**
 * The gateway's sessions.send accepts text only, so provenance travels inside the
 * message: an attribution line the reader can act on, then the quoted original.
 */
export function buildForwardedMessage(input: { source: ForwardSource; note?: string }): string {
  const { source } = input;
  const origin = source.sessionLabel?.trim() || source.sessionKey;
  const when = Number.isFinite(source.sentAt)
    ? new Date(source.sentAt).toISOString().replace("T", " ").slice(0, 16)
    : "an earlier time";
  const messageRef = source.messageId?.trim();
  const header = `_Forwarded from ${origin} (${when}${messageRef ? `, message ${messageRef}` : ""})_`;
  const note = input.note?.trim();
  return [header, "", quoteLines(source.messageText), ...(note ? ["", note] : [])].join("\n");
}

/** Message body used for the sessions.send call; blank history is rejected. */
export function forwardableText(messageText: string): string {
  return messageText.trim();
}
