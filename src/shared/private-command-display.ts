import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { SessionProjectionEntry } from "../../packages/gateway-client/src/session-projection.js";

export const PRIVATE_COMMAND_DISPLAY_FIELD = "openclawPrivateCommand";

/** The private event carries its canonical, non-secret display for cache/connection retirement. */
export function readPrivateCommandDisplay(
  message: unknown,
): { content: unknown[]; text: string } | undefined {
  const display = asOptionalRecord(asOptionalRecord(message)?.[PRIVATE_COMMAND_DISPLAY_FIELD]);
  return display && Array.isArray(display.content) && typeof display.text === "string"
    ? { content: display.content, text: display.text }
    : undefined;
}

export function removePrivateCommandDisplay(message: unknown): unknown {
  const display = readPrivateCommandDisplay(message);
  const record = asOptionalRecord(message);
  if (!record || !display) {
    return message;
  }
  const {
    [PRIVATE_COMMAND_DISPLAY_FIELD]: _private,
    openclawDisplayContent: _display,
    ...rest
  } = record;
  return { ...rest, content: display.content, text: display.text };
}

/** Canonical history can refresh a row without taking away its connection-owned display. */
export function retainPrivateCommandEntries(
  previous: readonly SessionProjectionEntry[],
  incoming: readonly SessionProjectionEntry[],
  canonicalize: (message: unknown) => unknown = removePrivateCommandDisplay,
): readonly SessionProjectionEntry[] {
  const privateById = new Map<string, Record<string, unknown>>();
  for (const { identity, message } of previous) {
    const record = asOptionalRecord(message);
    if (
      identity?.role === "assistant" &&
      !identity.isImported &&
      identity.id &&
      record &&
      readPrivateCommandDisplay(record)
    ) {
      privateById.set(identity.id, record);
    }
  }
  if (!privateById.size) {
    return incoming;
  }
  return incoming.map((entry) => {
    const { identity } = entry;
    const previousMessage =
      identity?.role === "assistant" && !identity.isImported && identity.id
        ? privateById.get(identity.id)
        : undefined;
    const canonical = asOptionalRecord(canonicalize(entry.message));
    if (
      !previousMessage ||
      !Array.isArray(canonical?.content) ||
      readPrivateCommandDisplay(entry.message)
    ) {
      return entry;
    }
    return {
      ...entry,
      message: {
        ...canonical,
        content: previousMessage.content,
        ...(typeof previousMessage.text === "string" ? { text: previousMessage.text } : {}),
        [PRIVATE_COMMAND_DISPLAY_FIELD]: {
          content: canonical.content,
          text:
            typeof canonical.text === "string"
              ? canonical.text
              : canonical.content
                  .flatMap((block) => {
                    const text = asOptionalRecord(block)?.text;
                    return typeof text === "string" ? [text] : [];
                  })
                  .join("\n"),
        },
      },
    };
  });
}
