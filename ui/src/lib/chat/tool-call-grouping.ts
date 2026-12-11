import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { summarizeAgentActivity } from "../../../../src/agents/agent-activity-presentation.js";
import { t } from "../../i18n/index.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";

export { readPreparedActivity, hasVisiblePreparedActivity } from "./prepared-activity.ts";

registerChatToolLabelsEnglish();

export type ToolGroupAction = "chatChecks" | "subagentLists" | "script" | "messages" | "memory";

type ToolGroupOptions = {
  /** Calls of launches that opened a session in its own right, not a subagent. */
  ownSessionLaunches?: ReadonlySet<string>;
  activityKeys?: ReadonlyMap<AgentActivityItem, string>;
  actions?: ReadonlyMap<string, ToolGroupAction>;
  /** Exit codes or code-mode bridge dispatch receipts prove execution, not success. */
  executedCommands?: ReadonlySet<string>;
  /** Visible operations whose enclosing execution is still producing children. */
  continuingExecutions?: ReadonlySet<string>;
  /** True only when the cancellation receipt confirms that its target was cancelled. */
  subagentCancellations?: ReadonlyMap<string, boolean>;
  /** Cancelled run context for calls that have no result of their own. */
  interruptedCalls?: ReadonlySet<string>;
};

export const MEMORY_UPDATE_TOOLS = new Set([
  "knowledge_remember",
  "knowledge_edit_body",
  "knowledge_save_page",
  "knowledge_create_claim",
]);

// Summary categories describe work across tools. Unknown names share one fallback;
// display names and identifiers belong to the expanded operation rows.
const SUMMARY_TOOL_KINDS = new Map([
  ["skills_read", "reads"],
  ["skills_search", "searches"],
  ["memory_search", "searches"],
  ["knowledge_grep", "searches"],
  ["memory_get", "memory"],
  ["knowledge_record", "memory"],
  ["knowledge_records", "memory"],
  ["knowledge_lookup", "memory"],
  ...[...MEMORY_UPDATE_TOOLS].map((name) => [name, "memory"] as const),
  ["sessions_send", "messages"],
  ["conversations_send", "messages"],
  ["agents_wait", "waits"],
  ["ask_user", "questions"],
  ["sessions_list", "chatChecks"],
]);

export function describeToolGroup(
  items: readonly AgentActivityItem[],
  options: ToolGroupOptions = {},
) {
  const scoped = options.activityKeys
    ? items.map((item) => {
        const key = options.activityKeys!.get(item);
        return key ? { ...item, itemId: key, toolCallId: key } : item;
      })
    : items;
  const all = [
    ...new Map(
      scoped
        .filter((item) => !item.suppressChannelProgress)
        .map((item) => [item.toolCallId ?? item.itemId, item]),
    ).values(),
  ];
  if (all.length && all.every((item) => item.kind === "subagent-delivery")) {
    return {
      total: all.length,
      label: t(
        all.length === 1
          ? "chat.toolCards.subagentResultDeliveryFailed"
          : "chat.toolCards.subagentResultsDeliveryFailed",
      ),
      outcomes: [],
    };
  }
  const summary = summarizeAgentActivity(all, options);
  const groups = new Map<string, AgentActivityItem[]>(
    [
      "reads",
      "changes",
      "chatChecks",
      "subagentLists",
      "commands",
      "searches",
      "fetches",
      "memory",
      "messages",
      "waits",
      "questions",
      "cancellations",
      "compactions",
      "other",
      "subagents",
      "interrupted",
    ].map((kind) => [kind, []]),
  );
  for (const item of all) {
    const key = item.toolCallId ?? item.itemId;
    if (options.interruptedCalls?.has(key)) {
      groups.get("interrupted")!.push(item);
      continue;
    }
    if (item.hideFromChannelProgress) {
      continue;
    }
    if (item.kind === "compaction") {
      groups.get("compactions")!.push(item);
      continue;
    }
    const name = item.name?.trim().toLowerCase() ?? "";
    const action = options.actions?.get(key);
    const kind = options.subagentCancellations?.has(key)
      ? "cancellations"
      : action === "script" || item.commandBearing
        ? "commands"
        : (action ??
          SUMMARY_TOOL_KINDS.get(name) ??
          Object.entries(summarizeAgentActivity([item], options).counts).find(
            ([, count]) => count > 0,
          )![0]);
    const group =
      kind === "edits" || kind === "writes"
        ? "changes"
        : kind === "messages" && item.status === "completed" && action !== "messages"
          ? "other"
          : kind;
    groups.get(group)!.push(item);
  }
  const isRunning = (item: AgentActivityItem) =>
    item.status === "running" || options.continuingExecutions?.has(item.toolCallId ?? item.itemId);
  const isCompleted = (item: AgentActivityItem) =>
    item.status === "completed" ||
    (item.status !== "blocked" &&
      item.status !== "skipped" &&
      options.executedCommands?.has(item.toolCallId ?? item.itemId));
  const phaseOf = (actions: AgentActivityItem[]) =>
    actions.some(isRunning) ? "Running" : actions.some(isCompleted) ? "Summary" : "Pending";
  const isPublishedMemory = (item: AgentActivityItem) =>
    isCompleted(item) && options.actions?.get(item.toolCallId ?? item.itemId) === "memory";
  const fileReads = groups.get("reads")!;
  const fileChanges = groups.get("changes")!;
  if (
    fileReads.length > 0 &&
    fileChanges.length > 0 &&
    phaseOf(fileReads) === phaseOf(fileChanges)
  ) {
    groups.set("readChanges", [...fileReads, ...fileChanges]);
    groups.delete("reads");
    groups.delete("changes");
  }
  const chats = groups.get("chatChecks")!;
  const subagents = groups.get("subagentLists")!;
  if (chats.length > 0 && subagents.length > 0 && phaseOf(chats) === phaseOf(subagents)) {
    groups.set("chatAndSubagentChecks", [...chats, ...subagents]);
    groups.delete("chatChecks");
    groups.delete("subagentLists");
  }
  const candidates = [...groups].filter(
    ([kind, actions]) => actions.length > 0 && kind !== "other" && kind !== "interrupted",
  );
  const specific = candidates.filter(
    ([kind, actions]) =>
      kind !== "commands" ||
      actions.some((item) => options.actions?.get(item.toolCallId ?? item.itemId) !== "script"),
  );
  const results = candidates.filter(([kind, actions]) => {
    if (kind === "memory") {
      return actions.some(isPublishedMemory);
    }
    if (kind === "cancellations") {
      return actions.some((item) =>
        options.subagentCancellations?.get(item.toolCallId ?? item.itemId),
      );
    }
    return (
      ["changes", "readChanges", "messages", "questions", "subagents"].includes(kind) &&
      actions.some(isCompleted)
    );
  });
  const relevant = results.length ? results : specific.length ? specific : candidates;
  const primary = relevant.length === 1 ? relevant[0] : undefined;
  let label = summary.total
    ? t(`chat.toolCards.activity.${summary.total === 1 ? "actionOne" : "actionMany"}`, {
        count: String(summary.total),
      })
    : "";
  if (primary) {
    const [kind, actions] = primary;
    let labelKey = kind + phaseOf(actions);
    if (kind === "cancellations") {
      labelKey =
        kind +
        (actions.some(isRunning) ? "Running" : results.includes(primary) ? "Summary" : "Pending");
    } else if (kind === "memory") {
      const updates = actions.filter((item) =>
        MEMORY_UPDATE_TOOLS.has(item.name?.trim().toLowerCase() ?? ""),
      );
      const reads = actions.filter(
        (item) => !MEMORY_UPDATE_TOOLS.has(item.name?.trim().toLowerCase() ?? ""),
      );
      labelKey = updates.some(isRunning)
        ? "memoryUpdatesRunning"
        : reads.some(isRunning)
          ? "memoryReadsRunning"
          : updates.some(isPublishedMemory)
            ? reads.some(isCompleted)
              ? "memoryReadUpdatesSummary"
              : "memoryUpdatesSummary"
            : reads.some(isCompleted)
              ? "memoryReadsSummary"
              : "memoryPending";
    } else if (kind === "subagents") {
      labelKey = kind + (actions.some(isCompleted) ? "Summary" : "Pending");
    }
    label = t(`chat.toolCards.activity.${labelKey}`);
    const remaining = summary.total - actions.length;
    if (remaining > 0) {
      label = t("chat.toolCards.activity.withOtherActions", {
        summary: label,
        count: String(remaining),
      });
    }
  }
  const outcomes = Object.entries(summary.outcomes)
    .filter(([kind, count]) => count > 0 && kind !== "failed" && kind !== "skipped")
    .map(([kind]) => ({ kind, label: t(`chat.toolCards.activity.${kind}Summary`) }));
  if (groups.get("interrupted")!.length) {
    outcomes.push({ kind: "interrupted", label: t("chat.toolCards.activity.interrupted") });
  }
  return { total: summary.total, label, outcomes };
}

export function summarizeToolGroup(
  items: readonly AgentActivityItem[],
  options: ToolGroupOptions = {},
): string {
  const summary = describeToolGroup(items, options);
  return [summary.label, ...summary.outcomes.map(({ label }) => label)].filter(Boolean).join(" · ");
}
