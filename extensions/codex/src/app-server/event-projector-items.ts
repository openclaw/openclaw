import { splitShellArgs } from "openclaw/plugin-sdk/process-runtime";
import { readStringField as readItemString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { CodexThreadItem } from "./protocol.js";

export type AssistantCompletion = Pick<CodexThreadItem, "type" | "id" | "text"> & {
  phase?: unknown;
  delivery?: unknown;
};

export type CodexNativeToolAuditStatus = ReturnType<typeof itemStatus> | "cancelled" | "unknown";
export type CodexNativeToolUnfinishedStatus = Extract<
  CodexNativeToolAuditStatus,
  "failed" | "unknown"
>;

type CodexItemMetadata = {
  toolName?: string;
  auditName?: string;
  projectedTool?: true;
  clearsTerminal?: true;
} & (
  | { kind: "tool" | "command" | "patch" | "search" | "analysis"; title: string }
  | { kind?: never; title?: never }
);

type CodexItemStatus = "completed" | "failed" | "running" | "blocked";

const itemStatuses = new Map<string, CodexItemStatus>([
  ["completed", "completed"],
  ["failed", "failed"],
  ["error", "failed"],
  ["interrupted", "failed"],
  ["declined", "blocked"],
  ["inProgress", "running"],
  ["in_progress", "running"],
  ["running", "running"],
]);

const itemMetadata = new Map<string, CodexItemMetadata>([
  ["dynamicToolCall", { kind: "tool", title: "Tool" }],
  ["mcpToolCall", { kind: "tool", title: "MCP tool", projectedTool: true }],
  [
    "commandExecution",
    { kind: "command", title: "Command", toolName: "bash", projectedTool: true },
  ],
  [
    "fileChange",
    { kind: "patch", title: "File change", toolName: "apply_patch", projectedTool: true },
  ],
  [
    "webSearch",
    { kind: "search", title: "Web search", toolName: "web_search", projectedTool: true },
  ],
  ["contextCompaction", { kind: "analysis", title: "Context compaction" }],
  ["reasoning", { kind: "analysis", title: "Reasoning" }],
  ["collabAgentToolCall", { clearsTerminal: true }],
  ["imageGeneration", { auditName: "image_generation", clearsTerminal: true }],
  ["imageView", { auditName: "image_view", clearsTerminal: true }],
  ["sleep", { auditName: "sleep" }],
]);

export function matchesCodexSnapshotTurn(item: CodexThreadItem, turnId: string): boolean {
  const itemTurnId = readItemString(item, "turnId");
  return itemTurnId === undefined || itemTurnId === turnId;
}

export function itemKind(item: CodexThreadItem): CodexItemMetadata["kind"] | undefined {
  return itemMetadata.get(item.type)?.kind;
}

export function itemTitle(item: CodexThreadItem): string {
  return itemMetadata.get(item.type)?.title ?? item.type;
}

export function itemStatus(item: CodexThreadItem): CodexItemStatus {
  return itemStatuses.get(readItemString(item, "status") ?? "") ?? "completed";
}

export function unknownItemStatus(item: CodexThreadItem): string | undefined {
  const status = readItemString(item, "status");
  return status === undefined || itemStatuses.has(status) ? undefined : status;
}

function executableName(token: string): string {
  return token.slice(token.lastIndexOf("/") + 1);
}

function isRelativePathExecutable(token: string): boolean {
  return token.includes("/") && !token.startsWith("/");
}

function isPlainSearchArgv(argv: string[] | null): boolean {
  if (!argv || argv.length < 2) {
    return false;
  }
  const rawExecutable = argv[0] ?? "";
  if (isRelativePathExecutable(rawExecutable)) {
    return false;
  }
  const executable = executableName(rawExecutable);
  return executable === "rg" || executable === "grep";
}

function isPlainSearchCommand(command: string): boolean {
  const outer = splitShellArgs(command);
  if (!outer || outer.length === 0) {
    return false;
  }
  const rawExecutable = outer[0] ?? "";
  if (isRelativePathExecutable(rawExecutable)) {
    return false;
  }
  const executable = executableName(rawExecutable);
  if (
    (executable === "bash" || executable === "sh" || executable === "zsh") &&
    (outer[1] === "-lc" || outer[1] === "-c")
  ) {
    if (outer.length !== 3) {
      return false;
    }
    return isPlainSearchArgv(splitShellArgs(outer[2] ?? "", { rejectShellSyntax: true }));
  }
  return isPlainSearchArgv(splitShellArgs(command, { rejectShellSyntax: true }));
}

function hasReportedOutput(output: unknown): boolean {
  return typeof output === "string" && output.length > 0;
}

function reportsNoCommandOutput(
  item: CodexThreadItem,
  streamedOutput: string | undefined,
): boolean {
  return !hasReportedOutput(item.aggregatedOutput) && !hasReportedOutput(streamedOutput);
}

export function isConfirmedNoMatchSearchItem(
  item: CodexThreadItem,
  streamedOutput?: string,
): boolean {
  return (
    item.type === "commandExecution" &&
    itemStatus(item) === "failed" &&
    item.exitCode === 1 &&
    typeof item.command === "string" &&
    isPlainSearchCommand(item.command) &&
    reportsNoCommandOutput(item, streamedOutput)
  );
}

export function itemTerminalStatus(
  item: CodexThreadItem,
  streamedOutput?: string,
): CodexItemStatus {
  const status = itemStatus(item);
  return status === "failed" && isConfirmedNoMatchSearchItem(item, streamedOutput)
    ? "completed"
    : status;
}

export function auditNativeToolTerminalStatus(
  item: CodexThreadItem,
  streamedOutput?: string,
): CodexNativeToolAuditStatus {
  if (item.type === "imageView" || item.type === "sleep") {
    return "completed";
  }
  const status = itemStatuses.get(readItemString(item, "status") ?? "");
  return status === undefined || status === "running"
    ? "unknown"
    : itemTerminalStatus(item, streamedOutput);
}

export function auditNativeToolUnfinishedStatus(
  item: CodexThreadItem,
): CodexNativeToolUnfinishedStatus {
  return item.type === "webSearch" || item.type === "imageGeneration" ? "unknown" : "failed";
}

export function isNonSuccessItemStatus(status: ReturnType<typeof itemStatus>): boolean {
  return status === "failed" || status === "blocked";
}

export function itemName(item: CodexThreadItem): string | undefined {
  if (item.type === "dynamicToolCall" && typeof item.tool === "string") {
    return item.tool;
  }
  if (item.type === "mcpToolCall" && typeof item.tool === "string") {
    const server = typeof item.server === "string" ? item.server : undefined;
    return server ? `${server}.${item.tool}` : item.tool;
  }
  return itemMetadata.get(item.type)?.toolName;
}

export function auditNativeToolName(item: CodexThreadItem): string | undefined {
  if (item.type === "dynamicToolCall") {
    return undefined;
  }
  const progressName = itemName(item);
  if (progressName) {
    return progressName;
  }
  if (item.type === "collabAgentToolCall") {
    return typeof item.tool === "string" && item.tool.trim()
      ? `collab.${item.tool.trim()}`
      : "collab_agent";
  }
  return itemMetadata.get(item.type)?.auditName;
}

export function isSideEffectingNativeToolItem(item: CodexThreadItem): boolean {
  return (
    itemStatus(item) !== "blocked" &&
    (isMutatingNativeToolItem(item) || item.type === "mcpToolCall")
  );
}

export function isProjectedNativeToolItem(item: CodexThreadItem): boolean {
  return itemMetadata.get(item.type)?.projectedTool === true;
}

export function isMutatingNativeToolItem(item: CodexThreadItem): boolean {
  if (item.type === "commandExecution") {
    return true;
  }
  return (
    item.type === "fileChange" ||
    item.type === "collabAgentToolCall" ||
    item.type === "imageGeneration"
  );
}

export function shouldClearTerminalPresentationForNativeItem(item: CodexThreadItem): boolean {
  const metadata = itemMetadata.get(item.type);
  return metadata?.projectedTool === true || metadata?.clearsTerminal === true;
}

export function shouldAdvancePersistableAssistantBarrier(item: CodexThreadItem): boolean {
  return (
    shouldClearTerminalPresentationForNativeItem(item) ||
    item.type === "dynamicToolCall" ||
    item.type === "sleep"
  );
}

export function createAssistantItemSuppression(hasDeliveredFinal: () => boolean | undefined) {
  const suppressedIds = new Set<string>();
  return (itemId: string | undefined): boolean => {
    if (hasDeliveredFinal()) {
      if (itemId) {
        suppressedIds.add(itemId);
      }
      return true;
    }
    return itemId !== undefined && suppressedIds.has(itemId);
  };
}
