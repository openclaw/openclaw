import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import type { GatewaySessionRow } from "../../../api/types.ts";
import type {
  ActivityTitle,
  FileWork,
  GroupOperation,
} from "../../../lib/chat/tool-call-grouping.ts";
import { resolveToolDisplayIcon } from "../../../lib/chat/tool-display-icon.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";
import { addressedSession, resolveSessionLaunchPresentation } from "../chat-spawned-subagent.ts";
import { toolCardRowIcon } from "./chat-tool-card-row-icon.ts";
import { catalogToolOperation, resolveToolOperationLabel } from "./chat-tool-operation-copy.ts";
import { commonOperationLabel, readSessionSendAction } from "./chat-tool-row-presentation.ts";

export { catalogToolOperation, defaultAutomationLabel } from "./chat-tool-operation-copy.ts";

function groupLabel(key: string, params?: Record<string, string>) {
  return t("chat.toolCards.group." + key, params);
}

function title(label: string, tool?: string, compact?: string): ActivityTitle {
  if (!tool) {
    return { label, compact };
  }
  const icon = toolCardRowIcon("generic", tool) ?? resolveToolDisplayIcon(tool);
  return icon === "puzzle" ? { label, compact } : { label, compact, tool, icon };
}

type Receipt =
  | { sent: true; target?: string; issue?: string }
  | { sent?: false; issue: string; failed?: boolean; target?: string };

function messageReceipt(
  { card, name, outcome }: GroupOperation,
  sessions?: readonly GatewaySessionRow[],
): Receipt {
  const args = asNullableRecord(unwrapToolCallForDisplay(card).args);
  const target = addressedSession(card, sessions)?.name ?? normalizeOptionalString(args?.label);
  const action =
    name === "sessions_send"
      ? readSessionSendAction(card, outcome)
      : catalogToolOperation(card, outcome)?.delivery;
  switch (action) {
    case "sent":
    case "replied":
      return { sent: true, target };
    case "replyTimedOut":
    case "timeout":
      return {
        sent: true,
        target,
        issue: target ? groupLabel("timedOutNamed", { name: target }) : groupLabel("timedOut"),
      };
    case "queued":
      return {
        issue: target
          ? groupLabel("queuedNamed", { name: target })
          : t("chat.toolCards.sessionSend.queued"),
      };
    case "suppressed":
      return { issue: t("chat.toolCards.conversationDelivery.suppressed") };
    case "deferred":
    case "unconfirmed":
    case "unknown":
      return { issue: resolveToolOperationLabel(card, outcome, { name: target }) };
    default:
      if (outcome === "failed" || outcome === "succeeded") {
        return {
          failed: true,
          issue: target
            ? groupLabel("couldNotSendNamed", { name: target })
            : groupLabel("couldNotSend"),
        };
      }
      return { issue: resolveToolOperationLabel(card, outcome, { name: target }) };
  }
}

function messageTitle(
  operations: GroupOperation[],
  sessions: readonly GatewaySessionRow[] | undefined,
  changes?: ActivityTitle,
) {
  const messages = operations.map((op) => messageReceipt(op, sessions));
  const sent = messages.filter((receipt) => receipt.sent);
  const issues = messages.filter((receipt) => receipt.issue);
  const names = sent.flatMap(({ target }) => (target ? [target] : []));
  const count = String(sent.length);
  const targets =
    names.length === sent.length && names.length === 2 && names[0] !== names[1]
      ? new Intl.ListFormat(getLocale(), { type: "conjunction" }).format(names)
      : sent.length === 1
        ? names[0]
        : undefined;
  const tool =
    !changes && operations.every((op) => op.name === operations[0]?.name)
      ? operations[0]?.name
      : undefined;
  const sentCount = groupLabel("sentCount", { count });
  const delivery = targets ? groupLabel("sentTo", { name: targets }) : sentCount;
  if (issues.length) {
    const first = issues[0]!;
    const problem =
      issues.length === 1
        ? first.issue
        : issues.every((receipt) => !receipt.sent && receipt.failed)
          ? groupLabel("failedMessages", { count: String(issues.length) })
          : groupLabel("messageOutcomes");
    if (!sent.length) {
      return title([problem, changes?.label].filter(Boolean).join(" · "), tool);
    }
    const issue = messages.length === 1 && first.sent ? groupLabel("timedOut") : problem;
    const prefix = first.sent && messages.length > 1 ? sentCount : delivery;
    return { ...title(prefix, tool, prefix === sentCount ? undefined : sentCount), issue };
  }
  if (changes) {
    if (changes.compact) {
      return title(delivery + " · " + changes.label, undefined, delivery + " · " + changes.compact);
    }
    return { ...title(delivery, undefined, sentCount), issue: changes.label };
  }
  if (sent.length === 1) {
    return title(
      t("chat.toolCards.sessionSend.sent" + (targets ? "Named" : ""), { name: targets ?? "" }),
      tool,
    );
  }
  return title(targets ? delivery : groupLabel("sentMessages", { count }), tool);
}

const knowledgeIssues = {
  operationNotApplied: "knowledgeNotApplied",
  operationPendingPublication: "knowledgePending",
  operationUnknown: "knowledgeUnconfirmed",
};

function unique(choices: Map<string, ActivityTitle>) {
  return choices.size === 1 ? choices.values().next().value : undefined;
}

export function summarizeOperations(
  operations: GroupOperation[],
  files: FileWork,
  sessions?: readonly GatewaySessionRow[],
): ActivityTitle | undefined {
  const messages: GroupOperation[] = [];
  const results = new Map<string, ActivityTitle>();
  const checks = new Map<string, ActivityTitle>();
  const requests = new Map<string, ActivityTitle>();
  const issues = new Map<string, ActivityTitle>();
  let tooling: ActivityTitle | undefined;
  let incomplete: ActivityTitle | undefined;
  let chats = false;
  let subagents = false;
  let images = 0;
  let pages = 0;
  let memory = false;
  let unchanged = false;
  for (const op of operations) {
    const { card, name, outcome } = op;
    if (
      name === "sessions_send" ||
      name === "conversations_send" ||
      name === "conversations_turn"
    ) {
      messages.push(op);
      continue;
    }
    if (name === "sessions_spawn") {
      const launch = resolveSessionLaunchPresentation(card, outcome);
      if (launch?.phase === "succeeded" && launch.kind === "chat" && !files.label) {
        results.set(name, title(t("chat.toolCards.launch.chat.succeeded"), name));
      }
      continue;
    }
    const args = asNullableRecord(unwrapToolCallForDisplay(card).args);
    const action = catalogToolOperation(card, outcome);
    const label = action?.label ?? commonOperationLabel(name, args, outcome);
    if (!label) {
      continue;
    }
    const current = title(label, name);
    const id =
      action?.operation && action.operation !== "default" ? name + "." + action.operation : name;
    if (
      name === "toolsearch" ||
      name === "tool_search" ||
      name === "tool_describe" ||
      name === "wait" ||
      (name === "process" && args?.action === "poll")
    ) {
      tooling = current;
      continue;
    }
    if (
      outcome === "succeeded" &&
      name === "session_status" &&
      normalizeOptionalString(args?.model)
    ) {
      results.set(id, current);
    } else if (action?.publication === "unchanged") {
      unchanged = true;
    } else if (action?.publication && action.publication !== "published") {
      issues.set(action.publication, title(groupLabel(knowledgeIssues[action.publication]), name));
    } else if (outcome === "failed" && action?.attemptedChange) {
      issues.set(id, title(label + " · " + t("chat.toolCards.failed"), name));
    } else if (outcome !== "succeeded") {
      incomplete = current;
    } else if (action?.requested) {
      requests.set(id, current);
    } else if (action?.changed || name === "ask_user") {
      if (name === "knowledge_save_page") {
        pages++;
      }
      if (name === "memory_store" || name === "knowledge_remember") {
        memory = true;
      }
      results.set(id, current);
    } else {
      if (name === "view_image") {
        images++;
      }
      if (
        name === "sessions_list" ||
        name === "session_status" ||
        name === "sessions_history" ||
        name === "sessions_search"
      ) {
        chats = true;
      }
      if (name === "subagents" && !action) {
        subagents = true;
      }
      checks.set(id, current);
    }
  }
  let changes = unique(results);
  if (files.updated && pages === 1 && results.size === 1 && files.singleFile) {
    changes = title(groupLabel("savedPageAndFile"), undefined, groupLabel("savedChanges"));
  } else if ((files.updated && results.size) || results.size > 1) {
    changes = title(groupLabel("changes"));
  } else if (files.updated) {
    changes = title(files.label);
  } else if (changes && (pages || memory) && checks.has("memory_get")) {
    changes = title(groupLabel("updatedMemory"), "memory_get");
  }
  const issue = unique(issues) ?? (issues.size ? title(groupLabel("multipleIssues")) : undefined);
  if (messages.length) {
    return messageTitle(messages, sessions, issue ?? changes);
  }
  if (issue) {
    return changes ? title(issue.label + " · " + changes.label) : issue;
  }
  if (changes) {
    return changes;
  }
  if (requests.size) {
    return unique(requests) ?? title(groupLabel("requests"));
  }
  if (unchanged) {
    return title(groupLabel("knowledgeUnchanged"), "knowledge_remember");
  }
  if (images && files.label && checks.size === 1) {
    return undefined;
  }
  if (images > 1 && checks.size === 1) {
    return title(groupLabel("viewedImages"), "view_image");
  }
  if (chats && subagents) {
    return title(groupLabel("checkedChatsAndSubagents"));
  }
  if (
    chats &&
    checks.size > 1 &&
    [...checks.keys()].every((key) => key.startsWith("sessions_") || key === "session_status")
  ) {
    return title(groupLabel("checkedChats"));
  }
  if (checks.has("web_fetch")) {
    if (checks.has("web_search")) {
      return title(groupLabel("exploredWeb"));
    }
    if (files.read) {
      return title(groupLabel("readAndFetched"));
    }
  }
  return (
    unique(checks) ??
    (checks.size
      ? title(groupLabel("checkedActivity"))
      : (incomplete ?? (files.label ? undefined : tooling)))
  );
}
