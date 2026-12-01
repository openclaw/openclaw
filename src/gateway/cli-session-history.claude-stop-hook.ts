import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ClaudeCliProjectEntry } from "./cli-session-history.claude.js";

const MAX_STOP_HOOK_LOOKAHEAD_BYTES = 1024 * 1024;

export type ClaudeHistoryEntryVisitor = (
  entry: ClaudeCliProjectEntry,
  lineNumber: number,
  lineChars: number,
) => void;

// Claude stores one assistant message as multiple block rows. Hold only its text
// until the native Stop hook has had a chance to reject it. A failed hook by
// itself is not a rejection: the private feedback must link the reply to the summary.
export function bufferClaudeStopHookDraft(
  visit: ClaudeHistoryEntryVisitor,
  replay: (from: number, through: number) => Promise<void>,
) {
  type Row = { entry: ClaudeCliProjectEntry; lineNumber: number; lineChars: number };
  type Group = {
    from: number;
    through: number;
    bytes: number;
    rows?: Row[];
    id?: string;
    leaf?: string;
    stage: "text" | "end" | "feedback";
  };
  let group: Group | undefined;
  // Spilled groups retain neither raw entries nor slices of their input strings.
  const key = (value: unknown, compact: boolean) =>
    typeof value !== "string"
      ? undefined
      : compact
        ? createHash("sha256").update(value, "utf16le").digest("hex")
        : value;
  async function flush() {
    if (group) {
      if (group.rows) {
        for (const { entry, lineNumber, lineChars } of group.rows) {
          visit(entry, lineNumber, lineChars);
        }
      } else {
        await replay(group.from, group.through);
      }
      group = undefined;
    }
  }
  async function accept(
    entry: ClaudeCliProjectEntry,
    lineNumber: number,
    lineChars: number,
    lineBytes: number,
  ) {
    if (entry.isSidechain === true) {
      return;
    }
    const linked =
      group &&
      typeof entry.parentUuid === "string" &&
      key(entry.parentUuid, !group.rows) === group.leaf;
    const message = entry.message;
    const chainAttachment =
      linked &&
      entry.type === "attachment" &&
      entry.attachment?.type ===
        (group?.stage === "feedback" ? "hook_blocking_error" : "prompt_snapshot");
    const replyText =
      entry.type === "assistant" &&
      typeof entry.uuid === "string" &&
      message?.role === "assistant" &&
      (message.stop_reason == null || message.stop_reason === "end_turn") &&
      Array.isArray(message.content) &&
      message.content.length > 0 &&
      message.content.every((block) => isRecord(block) && block.type === "text");
    const stopFeedback =
      linked &&
      group?.stage === "end" &&
      entry.type === "user" &&
      entry.isSidechain === false &&
      entry.isMeta === true &&
      entry.rowSource === "hook" &&
      entry.hookText === true &&
      message?.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith("Stop hook feedback:\n");
    if (replyText) {
      if (
        group &&
        (group.stage === "feedback" ||
          typeof message.id !== "string" ||
          key(message.id, !group.rows) !== group.id)
      ) {
        await flush();
      }
      group ??= {
        from: lineNumber,
        through: lineNumber,
        bytes: 0,
        rows: [],
        id: key(message.id, false),
        stage: "text",
      };
    }
    if (group && (replyText || stopFeedback || chainAttachment)) {
      // Charge the complete source row, including diagnostics. On overflow keep
      // just the line range and its link evidence; reread only if it survives.
      if (group.rows && group.bytes + lineBytes > MAX_STOP_HOOK_LOOKAHEAD_BYTES) {
        group.rows = undefined;
        group.id = key(group.id, true);
      }
      if (group.rows && !chainAttachment) {
        group.rows.push({ entry, lineNumber, lineChars });
        group.bytes += lineBytes;
      }
      group.through = lineNumber;
      group.leaf = key(entry.uuid, !group.rows);
      if (!chainAttachment) {
        group.stage = stopFeedback
          ? "feedback"
          : message?.stop_reason === "end_turn"
            ? "end"
            : "text";
      }
      return;
    }
    if (
      linked &&
      group?.stage === "feedback" &&
      entry.type === "system" &&
      entry.isSidechain === false &&
      entry.subtype === "stop_hook_summary" &&
      entry.hasOutput === true &&
      Array.isArray(entry.hookErrors) &&
      entry.hookErrors.some((error) => typeof error === "string" && error.length > 0)
    ) {
      group = undefined;
    } else if (group) {
      await flush();
    }
    visit(entry, lineNumber, lineChars);
  }
  return { accept, flush };
}
