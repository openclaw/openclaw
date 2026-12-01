import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isClaudeCompletedReplyStopReason } from "../agents/cli-output-records.js";
import { isThinkingLikeBlock } from "../agents/thinking-block.js";
import type { ClaudeCliProjectEntry } from "./cli-session-history.claude.js";

const MAX_STOP_HOOK_LOOKAHEAD_BYTES = 1024 * 1024;

export type ClaudeHistoryEntryVisitor = (
  entry: ClaudeCliProjectEntry,
  lineNumber: number,
  lineChars: number,
) => void;

// Claude stores one assistant message as multiple block rows. Hold its text and reasoning
// until the native Stop hook has had a chance to reject it. A failed hook by
// itself is not a rejection: private feedback must belong to this reply's chain.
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
    stage: "partial" | "end" | "feedback";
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
    // Claude interleaves bookkeeping with the linked conversation rows. It has
    // no place in chat history and must not settle the pending assistant reply.
    if (
      entry.isSidechain === true ||
      (entry.uuid === undefined &&
        entry.parentUuid === undefined &&
        entry.message === undefined &&
        entry.type !== "system" &&
        entry.type !== "summary")
    ) {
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
      (entry.attachment?.type === "prompt_snapshot" || entry.attachment?.hookEvent === "Stop");
    const completedReply = isClaudeCompletedReplyStopReason(message?.stop_reason);
    const replyRow =
      entry.type === "assistant" &&
      typeof entry.uuid === "string" &&
      message?.role === "assistant" &&
      (message.stop_reason == null || completedReply) &&
      Array.isArray(message.content) &&
      message.content.length > 0 &&
      message.content.every(
        (block) => (isRecord(block) && block.type === "text") || isThinkingLikeBlock(block),
      );
    const stopFeedback =
      linked &&
      group?.stage !== "partial" &&
      entry.type === "user" &&
      entry.isSidechain === false &&
      entry.isMeta === true &&
      entry.rowSource === "hook" &&
      entry.hookText === true &&
      message?.role === "user" &&
      typeof message.content === "string" &&
      message.content.startsWith("Stop hook feedback:\n");
    // An interrupted chain can resume without a summary. The next linked turn
    // continues from the hook's private feedback, not from the refused answer.
    if (
      linked &&
      group?.stage === "feedback" &&
      (replyRow || (entry.type === "user" && !stopFeedback))
    ) {
      group = undefined;
    }
    if (replyRow) {
      if (
        group &&
        (group.stage === "feedback" ||
          (typeof entry.parentUuid === "string" && !linked) ||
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
        stage: "partial",
      };
    }
    if (group && (replyRow || stopFeedback || chainAttachment)) {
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
        group.stage = stopFeedback ? "feedback" : completedReply ? "end" : "partial";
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
  return {
    accept,
    flush,
    async finish() {
      // Stop can close Claude while another hook is still running. At the live
      // file's end the linked feedback is the tip; no summary need ever arrive.
      if (group?.stage !== "feedback") {
        await flush();
      }
    },
  };
}
