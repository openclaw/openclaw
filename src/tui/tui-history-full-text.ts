import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

const TUI_FULL_MESSAGE_READ_CONCURRENCY = 4;

const DISPLAY_CAP_MARKER = "\n...(truncated)...";
const RETRY_MARKER =
  "\n...(truncated; couldn't load the full reply. Reopen the session to try again)...";
const TOO_LARGE_MARKER = "\n...(truncated; the full reply is too large to show here)...";

export type TuiFullMessageReader = (messageId: string, preview: unknown) => Promise<unknown>;

function displayCappedAssistantId(message: unknown): string | undefined {
  const row = asOptionalRecord(message);
  const meta = asOptionalRecord(row?.["__openclaw"]);
  if (row?.role !== "assistant" || meta?.truncated !== true || meta.reason !== "display-cap") {
    return undefined;
  }
  return typeof meta.id === "string" && meta.id ? meta.id : undefined;
}

function replaceMarker(text: string, marker: string): string | undefined {
  return text.endsWith(DISPLAY_CAP_MARKER)
    ? `${text.slice(0, -DISPLAY_CAP_MARKER.length)}${marker}`
    : undefined;
}

function markUnavailable(message: unknown, marker: string): unknown {
  const row = asOptionalRecord(message);
  if (!row) {
    return message;
  }
  if (typeof row.content === "string") {
    const content = replaceMarker(row.content, marker);
    return content === undefined ? message : { ...row, content };
  }
  if (!Array.isArray(row.content)) {
    return message;
  }
  let changed = false;
  const content = row.content.map((value: unknown) => {
    const block = asOptionalRecord(value);
    const text = typeof block?.text === "string" ? replaceMarker(block.text, marker) : undefined;
    if (!block || text === undefined) {
      return value;
    }
    changed = true;
    return { ...block, text };
  });
  return changed ? { ...row, content } : message;
}

async function readFullMessage(
  message: unknown,
  messageId: string,
  read: TuiFullMessageReader,
  signal: AbortSignal | undefined,
): Promise<unknown> {
  signal?.throwIfAborted();
  try {
    const result = asOptionalRecord(await read(messageId, message));
    const full = result?.ok === true ? asOptionalRecord(result.message) : undefined;
    const tooLarge = result?.unavailableReason === "oversized";
    return full ?? markUnavailable(message, tooLarge ? TOO_LARGE_MARKER : RETRY_MARKER);
  } catch (err) {
    if (signal?.aborted) {
      throw err;
    }
    return markUnavailable(message, RETRY_MARKER);
  }
}

export async function loadFullTextForCappedHistory(
  history: unknown,
  read: TuiFullMessageReader,
  signal?: AbortSignal,
): Promise<unknown> {
  const record = asOptionalRecord(history);
  const messages = record?.messages;
  if (!record || !Array.isArray(messages)) {
    return history;
  }
  const next = await loadFullTextForCappedMessages(messages, read, signal);
  return next === messages ? history : { ...record, messages: next };
}

export async function loadFullTextForCappedMessages(
  messages: readonly unknown[],
  read: TuiFullMessageReader,
  signal?: AbortSignal,
): Promise<readonly unknown[]> {
  const targets: Array<{ index: number; messageId: string }> = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const messageId = displayCappedAssistantId(messages[index]);
    if (messageId) {
      targets.push({ index, messageId });
    }
  }
  if (targets.length === 0) {
    return messages;
  }
  const next = [...messages];
  let cursor = 0;
  const worker = async () => {
    for (let target = targets[cursor++]; target; target = targets[cursor++]) {
      next[target.index] = await readFullMessage(
        messages[target.index],
        target.messageId,
        read,
        signal,
      );
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(TUI_FULL_MESSAGE_READ_CONCURRENCY, targets.length) }, worker),
  );
  return next;
}
