import { asFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type {
  AgentActivityItem,
  ChatHistoryActivity,
} from "../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  isToolCallContentType,
  isToolResultContentType,
  readToolErrorFlag,
  resolveToolBlockArgs,
} from "../../chat/tool-content.js";
import { truncateChatHistoryText } from "../../gateway/chat-display-projection.helpers.js";
import { createChatHistoryActivityProjection } from "../../gateway/chat-history-budget.js";
import { readChatHistoryMessageId } from "../../gateway/session-history-tail.js";
import { NESTED_TOOL_ACTIVITY_CUSTOM_TYPE } from "../../sessions/nested-tool-activity.js";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import {
  collectToolCallIds,
  isContractToolCallBlock,
  isContractToolResultBlock,
  readToolCallName,
} from "../../shared/tool-block-contract.js";
import { parsePatchText } from "../apply-patch-parse.js";
import { collectTextContentBlocks } from "../content-blocks.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { isShellToolDisplayName } from "../tool-display.js";
import { ToolInputError } from "../tool-input-error.js";

type Block = Record<string, unknown>;
type FileOperation = "read" | "edit" | "write" | "add" | "delete" | "update" | "move";
type FileTarget = { operation: FileOperation; path: string; movePath?: string };
type ActivityRow = {
  source: Block;
  truncated: boolean;
  message: {
    messageId?: string;
    resultMessageId?: string;
    toolCallId?: string;
    timestamp?: number;
    command?: string;
    host?: string;
    node?: string;
    output?: string;
    exitCode?: number;
    status?:
      | "succeeded"
      | "failed"
      | "attempted"
      | "returned"
      | "changed"
      | "unchanged"
      | "blocked"
      | "skipped"
      | "approval-pending"
      | "running"
      | "queued"
      | "completed";
    operation?: FileOperation;
    path?: string;
    movePath?: string;
  };
};

function isFileTool(name: string) {
  return name === "read" || name === "edit" || name === "write" || name === "apply_patch";
}

function toolCallKey(runId: string | undefined, toolCallId: string) {
  return JSON.stringify([runId, toolCallId]);
}

// undefined means path evidence was omitted or unusable: do not report a partial group.
function fileTargets(name: string, args: Block, maxBytes: number): FileTarget[] | undefined {
  if (name === "read" || name === "edit" || name === "write") {
    const path = args.path ?? args.file_path ?? args.filePath;
    return typeof path === "string" && path.length > 0 ? [{ operation: name, path }] : undefined;
  }
  if (typeof args.input === "string") {
    // Only the named patch tool's formal input, never a command, result, or transcript string.
    if (Buffer.byteLength(args.input) > maxBytes) {
      return undefined;
    }
    try {
      return parsePatchText(args.input).map((hunk) =>
        hunk.kind === "update" && hunk.movePath
          ? { operation: "move", path: hunk.path, movePath: hunk.movePath }
          : { operation: hunk.kind, path: hunk.path },
      );
    } catch (error) {
      if (!(error instanceof ToolInputError)) {
        throw error;
      }
      return []; // Malformed input does not describe any valid patch operations.
    }
  }
  // Native fileChange imports carry changes[].kind and path separately from their diffs.
  if (!Array.isArray(args.changes)) {
    return undefined;
  }
  const targets: FileTarget[] = [];
  for (const value of args.changes) {
    const change = asOptionalRecord(value);
    const kind = asOptionalRecord(change?.kind);
    if (!change || typeof change.path !== "string" || !change.path || !kind) {
      return undefined;
    }
    if (kind.type === "update" && kind.move_path != null) {
      if (typeof kind.move_path !== "string" || !kind.move_path) {
        return undefined;
      }
      targets.push({ operation: "move", path: change.path, movePath: kind.move_path });
    } else if (kind.type === "add" || kind.type === "update" || kind.type === "delete") {
      targets.push({ operation: kind.type, path: change.path });
    } else {
      return undefined;
    }
  }
  return targets;
}

function clippedAtSource(source: Block, result = false) {
  const meta = asOptionalRecord(source["__openclaw"]);
  return (
    (meta?.truncated === true && meta.truncatedField !== "details") ||
    (result && meta?.catalogTruncated === true)
  );
}

// A normal tool return (including a completed tool card) does not prove a shell process exited
// or that an optional file existed. Never use text output to fill in missing outcomes.
function resultStatus(
  name: string,
  block: Block,
  receipt: AgentActivityItem | undefined,
  exitCode: number | undefined,
): ActivityRow["message"]["status"] {
  const details = asOptionalRecord(block.details);
  if (
    receipt?.unpairedCall ||
    asOptionalRecord(asOptionalRecord(block["__openclaw"])?.toolOutput)?.outcome === "unknown"
  ) {
    return undefined;
  }
  if (
    details?.status === "approval-pending" ||
    (receipt?.status === "blocked" && receipt.approvalId)
  ) {
    return "approval-pending";
  }
  if (
    details?.approvalReviewOutcome === "denied" ||
    details?.status === "approval-unavailable" ||
    details?.status === "declined" ||
    receipt?.status === "blocked"
  ) {
    return "blocked";
  }
  if (receipt?.status === "skipped") {
    return "skipped";
  }
  const error = readToolErrorFlag(block);
  if (
    receipt?.status === "failed" ||
    details?.status === "failed" ||
    error === true ||
    block.type === "tool_result_error" ||
    details?.ok === false
  ) {
    return "failed";
  }
  if (exitCode === 0) {
    return "succeeded";
  }
  if (exitCode !== undefined) {
    // The Gateway classified the exit before stripping its reason. A requested stop
    // can be completed with a nonzero code; a lost reason can leave no status.
    if (receipt) {
      return receipt.status === "completed" ? "completed" : undefined;
    }
    return "failed";
  }
  if (details?.status === "running" || details?.status === "inProgress") {
    return "running";
  }
  if (details?.status === "queued" || details?.status === "completed") {
    return details.status;
  }
  if ((name === "edit" || name === "write") && typeof details?.changed === "boolean") {
    return details.changed ? "changed" : "unchanged";
  }
  return !isShellToolDisplayName(name) && (error === false || details?.ok === true)
    ? "returned"
    : undefined;
}

/** Join only the visible source window, never pending inputs, files, or JS. */
export function projectActivityHistory(
  messages: unknown[],
  {
    view,
    includeTools,
    failuresOnly,
    maxChars,
    outputMaxChars,
    maxBytes,
    activity,
    unresolvedFailures,
    retainedSources,
  }: {
    view: "exec" | "files";
    includeTools: boolean;
    failuresOnly: boolean;
    maxChars: number;
    outputMaxChars: number;
    maxBytes: number;
    activity?: ChatHistoryActivity[];
    unresolvedFailures?: Set<string>;
    retainedSources?: unknown[];
  },
) {
  const rows: ActivityRow[] = [];
  let incomplete = false;
  type Result = {
    source: Block;
    block: Block;
    toolCallId: string;
    key: string;
    name?: string;
    uniqueId: boolean;
  };
  type Group = { rows: ActivityRow[]; name: string; result?: Result | null };
  // A reused ID or an unprojected call must never own another tool's result.
  const calls = new Map<string, Group | null>();
  const results: Result[] = [];
  const receipts = createChatHistoryActivityProjection(messages, activity);

  function resultReceipt({ source, toolCallId }: Result, name?: string) {
    return receipts
      .get(source)
      ?.items.find(
        (item) =>
          item.phase === "end" &&
          item.kind === "tool" &&
          item.toolCallId === toolCallId &&
          (!name || (item.name && stripOpenClawMcpToolPrefix(item.name) === name)),
      );
  }

  function visit(source: Block, block: Block, kind: "call" | "result") {
    // A result's own item ID is not a reference to a tool call.
    const ids = collectToolCallIds(kind === "call" ? block : { ...block, id: undefined });
    const [toolCallId] = ids;
    const rawName = readToolCallName(block);
    const name = rawName && stripOpenClawMcpToolPrefix(rawName);
    const displayName = name?.toLowerCase();
    const runId =
      normalizeOptionalString(block.runId) ??
      readSessionTranscriptRunId(source) ??
      normalizeOptionalString(source.runId);
    if (kind === "result") {
      for (const id of ids) {
        results.push({
          source,
          block,
          toolCallId: id,
          key: toolCallKey(runId, id),
          name,
          uniqueId: ids.length === 1,
        });
      }
      return;
    }
    const args = asOptionalRecord(resolveToolBlockArgs(block));
    const first = rows.length;
    const anchor = {
      toolCallId,
      messageId: readChatHistoryMessageId(source),
      timestamp: asFiniteNumber(block.timestamp) ?? asFiniteNumber(source.timestamp),
    };
    if (
      view === "exec" &&
      isShellToolDisplayName(name) &&
      args &&
      typeof args.command === "string" &&
      !("code" in args)
    ) {
      let truncated = clippedAtSource(source);
      const preview = (value: unknown) => {
        if (typeof value !== "string") {
          return undefined;
        }
        const field = truncateChatHistoryText(value, maxChars);
        truncated ||= field.truncated;
        return field.text;
      };
      rows.push({
        source,
        message: {
          ...anchor,
          command: preview(args.command),
          host: preview(args.host),
          node: preview(args.node),
        },
        truncated,
      });
    } else if (view === "files" && displayName && isFileTool(displayName)) {
      const targets = args && fileTargets(displayName, args, maxBytes);
      if (
        !targets ||
        targets.some(
          ({ path, movePath }) =>
            path.length > maxChars ||
            (movePath?.length ?? 0) > maxChars ||
            /[\r\n]/u.test(path) ||
            (movePath && /[\r\n]/u.test(movePath)),
        )
      ) {
        incomplete = true;
        rows.push({ source, message: anchor, truncated: true });
      } else {
        for (const target of targets) {
          rows.push({
            source,
            message: { ...anchor, ...target, status: "attempted" },
            truncated: clippedAtSource(source),
          });
        }
      }
    }
    const group: Group | null =
      name && ids.length === 1 && first < rows.length ? { name, rows: rows.slice(first) } : null;
    for (const id of ids) {
      const callKey = toolCallKey(runId, id);
      calls.set(callKey, calls.has(callKey) ? null : group);
    }
  }

  for (const message of messages) {
    const source = asOptionalRecord(message);
    if (!source) {
      continue;
    }
    const { role, content } = source;
    const meta = asOptionalRecord(source["__openclaw"]);
    if (
      meta?.truncated === true &&
      meta.reason === "oversized" &&
      (role === "assistant" ||
        (role === "custom" &&
          (!source.customType || source.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE)))
    ) {
      // The Gateway replaced the whole source; even the presence of a call is unknown.
      retainedSources?.push(source);
      incomplete = true;
      const messageId = readChatHistoryMessageId(source);
      if (messageId) {
        rows.push({
          source,
          message: { messageId, timestamp: asFiniteNumber(source.timestamp) },
          truncated: true,
        });
      }
      continue;
    }
    if (isToolResultContentType(role) || role === "tool" || role === "function") {
      retainedSources?.push(source);
      visit(source, source, "result");
      continue;
    }
    // Only this custom row carries the Gateway's validated, display-projected nested activity.
    const nested =
      role === "custom" &&
      source.customType === NESTED_TOOL_ACTIVITY_CUSTOM_TYPE &&
      source.display === true;
    if (!(role === "assistant" || role === "user" || nested) || !Array.isArray(content)) {
      continue;
    }
    let hasActivity = false;
    for (const item of content) {
      const block = asOptionalRecord(item);
      if (!block) {
        continue;
      }
      if (
        (role === "assistant" || nested) &&
        (isToolCallContentType(block.type) || isContractToolCallBlock(block))
      ) {
        visit(source, block, "call");
      } else if (isToolResultContentType(block.type) || isContractToolResultBlock(block)) {
        visit(source, block, "result");
      } else {
        continue;
      }
      hasActivity = true;
    }
    if (hasActivity) {
      retainedSources?.push(source);
    }
  }

  for (const result of results) {
    const { source, toolCallId, name, uniqueId } = result;
    const group = calls.get(result.key);
    const messageId = readChatHistoryMessageId(source);
    // A seek boundary can separate a failed result from the identifying call.
    // Offer an anchored reread, never a fabricated command or path.
    if (
      unresolvedFailures &&
      group === undefined &&
      messageId &&
      (!name || (view === "exec" ? isShellToolDisplayName(name) : isFileTool(name.toLowerCase())))
    ) {
      const receipt = resultReceipt(result, name);
      const status = resultStatus(
        name ?? "exec",
        result.block,
        receipt,
        view === "exec"
          ? asFiniteNumber(asOptionalRecord(result.block.details)?.exitCode)
          : undefined,
      );
      if (status === "failed" || status === "blocked") {
        unresolvedFailures.add(messageId);
      }
    }
    if (
      group === undefined &&
      view === "exec" &&
      includeTools &&
      !failuresOnly &&
      uniqueId &&
      isShellToolDisplayName(name)
    ) {
      // Code Mode and shell exec share a name. An orphan is an anchor, not proof of shell output.
      rows.push({
        source,
        message: { toolCallId, messageId, timestamp: asFiniteNumber(source.timestamp) },
        truncated: clippedAtSource(source, true),
      });
    } else if (group) {
      // Count all results, including incompatible names or conflicting result references.
      const compatible = !name || name === group.name;
      group.result = uniqueId && compatible && group.result === undefined ? result : null;
    }
  }
  for (const group of calls.values()) {
    const result = group?.result;
    if (!group || !result) {
      continue;
    }
    const { source, block, toolCallId } = result;
    const messageId = readChatHistoryMessageId(source);
    const oversized = asOptionalRecord(source["__openclaw"])?.reason === "oversized";
    incomplete ||= oversized;
    const receipt = resultReceipt(result, group.name);
    const exitCode =
      view === "exec" ? asFiniteNumber(asOptionalRecord(block.details)?.exitCode) : undefined;
    const status = resultStatus(group.name.toLowerCase(), block, receipt, exitCode);
    for (const row of group.rows) {
      if (messageId !== row.message.messageId) {
        row.message.resultMessageId = messageId;
      }
      row.truncated ||=
        oversized || (view === "exec" && includeTools && clippedAtSource(source, true));
      if (oversized || (row.message.command === undefined && !row.message.operation)) {
        continue;
      }
      if (exitCode !== undefined) {
        row.message.exitCode = exitCode;
      }
      if (status) {
        row.message.status = status;
      }
    }
    if (
      oversized ||
      view !== "exec" ||
      !includeTools ||
      (failuresOnly && status !== "failed" && status !== "blocked")
    ) {
      continue;
    }
    const row = group.rows[0]!;
    let content =
      block.content ?? (block.type === "function_call_output" ? block.output : block.text);
    // A native envelope can mirror its own typed result instead of carrying direct text.
    if (source === block && Array.isArray(content) && content.length === 1) {
      const mirror = asOptionalRecord(content[0]);
      if (
        mirror &&
        isToolResultContentType(mirror.type) &&
        mirror.toolCallId === toolCallId &&
        readToolCallName(mirror) === readToolCallName(block) &&
        (mirror.runId === undefined ||
          (typeof mirror.runId === "string" &&
            toolCallKey(mirror.runId, toolCallId) === result.key))
      ) {
        content = mirror.content;
      }
    }
    const text =
      typeof content === "string" ? content : collectTextContentBlocks(content).join("\n");
    if (text) {
      const output = truncateChatHistoryText(text, Math.min(maxChars, outputMaxChars));
      row.message.output = output.text;
      row.truncated ||= output.truncated;
    }
  }
  return {
    rows: failuresOnly
      ? rows.filter(({ message }) => message.status === "failed" || message.status === "blocked")
      : rows,
    incomplete,
  };
}
