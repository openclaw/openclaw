import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { summarizeAgentActivity } from "../../../../src/agents/agent-activity-presentation.js";
import { t } from "../../i18n/index.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";

export { readPreparedActivity, hasVisiblePreparedActivity } from "./prepared-activity.ts";

registerChatToolLabelsEnglish();

export type ToolGroupAction = "chatChecks" | "subagentLists" | "script" | "messages";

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

const MEMORY_UPDATE_TOOLS = new Set([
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

const RESULT_GROUPS = new Set(["changes", "messages", "cancellations", "subagents"]);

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
  const visible = all.filter((item) => !item.hideFromChannelProgress);
  const blocked = visible.findLast((item) => item.status === "blocked");
  const running = blocked ? undefined : visible.findLast(isRunning);
  const unknown =
    blocked || running ? undefined : visible.findLast((item) => !item.status && !item.unpairedCall);
  const focus = blocked ?? running ?? unknown;
  const fileReads = groups.get("reads")!;
  const fileChanges = groups.get("changes")!;
  const hasFileWork = fileReads.length > 0 || fileChanges.length > 0;
  // Combine the same kind of work only when both verbs describe the recorded state.
  const combineFiles =
    !focus &&
    fileReads.length > 0 &&
    fileChanges.length > 0 &&
    phaseOf(fileReads) === phaseOf(fileChanges);
  const meaningfulWork = [...groups].some(([kind, actions]) => kind !== "other" && actions.length);
  const inspectedChats = ["chatChecks", "subagentLists"].some((kind) =>
    groups.get(kind)!.some(isCompleted),
  );
  const candidates = [...groups]
    .filter(([kind, actions]) => actions.length > 0 && !(combineFiles && kind === "changes"))
    .filter(([kind, actions]) => {
      if (focus && actions.includes(focus)) {
        return true;
      }
      if (kind === "other") {
        return !meaningfulWork;
      }
      // Completed discovery supports file work; active, uncertain and write operations
      // retain their own labels. Every operation remains in the expanded group.
      if (!actions.every((item) => isCompleted(item) && !isRunning(item))) {
        return true;
      }
      if (
        kind === "commands" &&
        inspectedChats &&
        actions.every((item) => options.actions?.get(item.toolCallId ?? item.itemId) === "script")
      ) {
        return false;
      }
      return (
        !hasFileWork ||
        (kind !== "searches" &&
          (kind !== "memory" ||
            actions.some((item) => MEMORY_UPDATE_TOOLS.has(item.name?.trim().toLowerCase() ?? ""))))
      );
    });
  const focusedGroup = focus && candidates.find(([, actions]) => actions.includes(focus));
  let selected = candidates;
  if (focus && focusedGroup) {
    selected = [[focusedGroup[0], [focus]]];
  } else if (candidates.length > 2) {
    const reportsResult = ([kind, actions]: (typeof candidates)[number]) =>
      (kind === "reads" && combineFiles && phaseOf(fileChanges) === "Summary") ||
      (RESULT_GROUPS.has(kind) && actions.some(isCompleted)) ||
      (kind === "memory" &&
        actions.some(
          (item) =>
            isCompleted(item) && MEMORY_UPDATE_TOOLS.has(item.name?.trim().toLowerCase() ?? ""),
        ));
    const priority = (group: (typeof candidates)[number]) =>
      group[0] === "interrupted" ? 0 : reportsResult(group) ? 1 : 2;
    const chosen = new Set(
      candidates.toSorted((left, right) => priority(left) - priority(right)).slice(0, 2),
    );
    selected = candidates.filter((group) => chosen.has(group));
  }
  if (
    !focus &&
    selected.length === 2 &&
    selected[0]?.[0] === "chatChecks" &&
    selected[1]?.[0] === "subagentLists" &&
    selected.every(([, actions]) => phaseOf(actions) === "Summary")
  ) {
    return {
      total: summary.total,
      label: t("chat.toolCards.activity.checkedChatsAndListedSubagents"),
      outcomes: [],
    };
  }
  const label = selected
    .map(([kind, actions], index) => {
      const continuation = index > 0 ? "Continuation" : "";
      if (kind === "interrupted") {
        return t("chat.toolCards.activity.interrupted" + continuation);
      }
      if (kind === "cancellations") {
        const phase = actions.some(isRunning)
          ? "Running"
          : actions.some((item) =>
                options.subagentCancellations?.get(item.toolCallId ?? item.itemId),
              )
            ? "Summary"
            : "Pending";
        return t("chat.toolCards.activity.cancellations" + phase + continuation);
      }
      if (kind === "memory") {
        const reads = actions.filter(
          (item) => !MEMORY_UPDATE_TOOLS.has(item.name?.trim().toLowerCase() ?? ""),
        );
        const updates = actions.filter((item) =>
          MEMORY_UPDATE_TOOLS.has(item.name?.trim().toLowerCase() ?? ""),
        );
        const key = updates.some(isRunning)
          ? "memoryUpdatesRunning"
          : reads.some(isRunning)
            ? "memoryReadsRunning"
            : updates.some(isCompleted)
              ? reads.some(isCompleted)
                ? "memoryReadUpdatesSummary"
                : "memoryUpdatesSummary"
              : reads.some(isCompleted)
                ? "memoryReadsSummary"
                : "memoryPending";
        return t(`chat.toolCards.activity.${key}${continuation}`);
      }
      const phase =
        kind === "subagents"
          ? actions.some(isCompleted)
            ? "Summary"
            : "Pending"
          : phaseOf(actions);
      const labelKind = combineFiles && kind === "reads" ? "readChanges" : kind;
      return t(`chat.toolCards.activity.${labelKind}${phase}${continuation}`);
    })
    .join(", ");
  const outcome = blocked ? "blocked" : unknown ? "unknown" : undefined;
  const outcomes = outcome
    ? [{ kind: outcome, label: t(`chat.toolCards.activity.${outcome}Summary`) }]
    : [];
  return { total: summary.total, label, outcomes };
}

/** The compact summary names the work and keeps non-success visible without counters. */
export function summarizeToolGroup(
  items: readonly AgentActivityItem[],
  options: ToolGroupOptions = {},
): string {
  const summary = describeToolGroup(items, options);
  return [summary.label, ...summary.outcomes.map(({ label }) => label)].filter(Boolean).join(" · ");
}
