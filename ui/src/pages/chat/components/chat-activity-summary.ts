import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewaySessionRow } from "../../../api/types.ts";
import {
  singleActivityIssue,
  type ActivityIssue,
  type ActivityTitle,
  type GroupOperation,
  type GroupWork,
} from "../../../lib/chat/tool-call-grouping.ts";
import { resolveToolDisplayIcon } from "../../../lib/chat/tool-display-icon.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";
import { addressedSession, resolveSessionLaunchPresentation } from "../chat-spawned-subagent.ts";
import { toolCardRowIcon } from "./chat-tool-card-row-icon.ts";
import {
  type ChannelDelivery,
  isDeliveryTool,
  readConversationDelivery,
  readSessionSendAction,
} from "./chat-tool-delivery.ts";
import { catalogToolOperation, isSubagentListInput } from "./chat-tool-operation-copy.ts";

export { catalogToolOperation, defaultAutomationLabel } from "./chat-tool-operation-copy.ts";

function groupLabel(key: string, params?: Record<string, string>) {
  return t("chat.toolCards.group." + key, params);
}

function issueTitles(items: ActivityIssue[] | undefined, unconfirmed: boolean): ActivityTitle[] {
  if (!items) {
    return [];
  }
  const titles: ActivityTitle[] = [];
  for (const [family, group] of Map.groupBy(items, (item) => item.family)) {
    const first = group[0]!;
    if (group.some((item) => item.label !== first.label)) {
      const label =
        family === "file" && !unconfirmed
          ? t("chat.toolCards.activity.filesFailed")
          : t(
              unconfirmed
                ? "chat.toolCards.activity.unconfirmedCount"
                : "chat.toolCards.activity.failedCount",
              {
                count: String(group.length),
              },
            );
      titles.push({ label });
    } else {
      const label = unconfirmed
        ? t("chat.toolCards.activity.unconfirmedAction", { action: first.label })
        : [first.label, first.issue].filter(Boolean).join(" ");
      titles.push({ label, compact: first.compact });
    }
  }
  return titles;
}

function describeActivityIssue(
  { issues }: GroupWork,
  delivery?: ActivityTitle,
): ActivityTitle | undefined {
  if (!issues.length) {
    return undefined;
  }
  const first = issues[0]!;
  if (
    !delivery &&
    issues.every((item) => item.state === first.state && item.label === first.label)
  ) {
    return singleActivityIssue(first);
  }
  const { failed, unconfirmed, notice } = Object.groupBy(issues, (item) => item.state);
  const parts = [
    ...issueTitles(failed, false),
    ...issueTitles(unconfirmed, true),
    ...new Map(notice?.map((item) => [item.label, item])).values(),
  ];
  if (delivery) {
    parts.push(delivery);
  }
  return combineActivityTitles(parts);
}

function combineActivityTitles(parts: ActivityTitle[]): ActivityTitle {
  const label = parts.map((part) => part.label).join(" · ");
  const compact = parts.map((part) => part.compact ?? part.label).join(" · ");
  return { label, compact: compact !== label ? compact : undefined };
}

function title(label: string, tool?: string, compact?: string): ActivityTitle {
  if (!tool) {
    return { label, compact };
  }
  const icon = toolCardRowIcon("generic", tool) ?? resolveToolDisplayIcon(tool);
  return icon === "puzzle" ? { label, compact } : { label, compact, tool, icon };
}

function recipient({ args, card }: GroupOperation, sessions?: readonly GatewaySessionRow[]) {
  return normalizeOptionalString(args?.sessionKey)
    ? addressedSession(card, sessions)?.name
    : normalizeOptionalString(args?.label);
}

type MessageAttempt = GroupOperation & { channelDelivery?: ChannelDelivery };

function deliveryState({ card, name, outcome, channelDelivery }: MessageAttempt) {
  if (channelDelivery) {
    return channelDelivery;
  }
  if (outcome !== "succeeded" && outcome !== "failed" && outcome !== "unknown") {
    return outcome;
  }
  const state =
    name === "sessions_send"
      ? readSessionSendAction(card, outcome)
      : readConversationDelivery(card, name, outcome);
  switch (state) {
    case "sending":
      return "running";
    case "send":
    case undefined:
    case "unconfirmed":
      return "unknown";
    case "replyTimedOut":
      return "timeout";
    case "replied":
      return "sent";
    default:
      return state;
  }
}

type DeliveryIssue = Exclude<ReturnType<typeof deliveryState>, "sent">;

function deliveryProblem(status: DeliveryIssue, count: number, target?: string): ActivityTitle {
  const total = { count: String(count) };
  switch (status) {
    case "failed":
      if (target) {
        const name = { name: target };
        return {
          label: groupLabel("couldNotSendNamed", name),
          compact: groupLabel("notSentNamed", name),
        };
      }
      return { label: groupLabel(count > 1 ? "failedMessages" : "couldNotSend", total) };
    case "queued":
      if (target) {
        return {
          label: groupLabel("queuedNamed", { name: target }),
          compact: groupLabel("queueTarget", { name: target }),
        };
      }
      return {
        label:
          count > 1
            ? groupLabel("queuedCount", total)
            : t("chat.toolCards.conversationDelivery.queued"),
      };
    case "unknown":
      return {
        label:
          count > 1
            ? groupLabel("deliveryCount", total)
            : target
              ? t("chat.toolCards.sessionSend.unconfirmedNamed", { name: target })
              : t("chat.toolCards.sessionSend.unconfirmed"),
      };
    case "timeout":
      return {
        label: target ? groupLabel("timedOutNamed", { name: target }) : groupLabel("timedOut"),
      };
    case "replyUnavailable":
      return {
        label: target
          ? groupLabel("replyUnavailableNamed", { name: target })
          : groupLabel("replyUnavailable"),
      };
    case "partial":
    case "suppressed":
      return { label: t(`chat.toolCards.conversationDelivery.${status}`) };
    case "deferred":
      return {
        label: target
          ? t("chat.toolCards.sessionSend.deferredNamed", { name: target })
          : t("chat.toolCards.sessionSend.deferred"),
      };
    case "running":
      return { label: t("chat.toolCards.sessionSend.sending") };
    default:
      return {
        label: t("chat.toolCards.sessionSend.send") + " · " + t("chat.toolCards." + status),
      };
  }
}

function messageTitle(
  messages: MessageAttempt[],
  sessions: readonly GatewaySessionRow[] | undefined,
  work: GroupWork,
  notices: ReadonlySet<string>,
  result?: ActivityTitle,
): ActivityTitle {
  const first = messages[0]?.name ?? "message";
  const tool = messages.every((message) => message.name === first) ? first : undefined;
  const groups = Object.groupBy(messages, deliveryState);
  const sent = (groups.sent ?? []).concat(groups.timeout ?? [], groups.replyUnavailable ?? []);
  const target = sent.length === 1 ? recipient(sent[0]!, sessions) : undefined;
  const count = { count: String(sent.length) };
  const issues: ActivityTitle[] = Array.from(notices, (label) => ({ label }));
  let countedAttempts = false;
  for (const status of [
    "failed",
    "partial",
    "unknown",
    "suppressed",
    "timeout",
    "replyUnavailable",
    "deferred",
    "queued",
    "skipped",
    "running",
    "blocked",
  ] as const) {
    const group = groups[status];
    if (!group) {
      continue;
    }
    const reply = status === "timeout" || status === "replyUnavailable";
    const name =
      group.length === 1 && (messages.length > 1 || !reply)
        ? recipient(group[0]!, sessions)
        : undefined;
    if (
      status === "failed" &&
      sent.length &&
      (group.length > 1 || (name && sent.some((op) => recipient(op, sessions) === name)))
    ) {
      const label = groupLabel("partialSend", {
        sent: String(sent.length),
        total: String(messages.length),
      });
      countedAttempts = true;
      issues.push({ label });
      continue;
    }
    issues.push(
      status === "failed" && group.length === 1 && group[0]?.channelDelivery
        ? { label: t("chat.toolCards.conversationDelivery.failed") }
        : deliveryProblem(status, group.length, name),
    );
  }
  if (issues.length) {
    if (issues.length > 1 || countedAttempts || work.issues.length) {
      if (sent.length && !countedAttempts) {
        issues.unshift({ label: groupLabel("sentCount", count) });
      }
      const issue = combineActivityTitles(issues);
      return describeActivityIssue(work, issue) ?? title(issue.label, tool, issue.compact);
    }
    const issue = issues[0]!;
    if (!sent.length) {
      return result ? { label: result.label, issue: issue.label } : title(issue.label, tool);
    }
    if (!target && sent.length === 1 && groups.replyUnavailable) {
      return title(t("chat.toolCards.conversationDelivery.replyUnavailable"), tool);
    }
    const compact = groupLabel("sentCount", count);
    const summary = target
      ? title(groupLabel("sentTo", { name: target }), tool, compact)
      : title(compact, tool);
    return { ...summary, issue: issue.label };
  }
  const primary = describeActivityIssue(work) ?? result;
  if (primary) {
    return primary;
  }
  if (messages.length === 2) {
    const left = recipient(messages[0]!, sessions);
    const right = recipient(messages[1]!, sessions);
    if (left && right && left !== right) {
      const name = new Intl.ListFormat(getLocale(), { type: "conjunction" }).format([left, right]);
      return title(groupLabel("sentTo", { name }), tool);
    }
  }
  if (target) {
    return title(groupLabel("sentTo", { name: target }), tool);
  }
  return title(
    sent.length === 1 ? t("chat.toolCards.sessionSend.sent") : groupLabel("sentMessages", count),
    tool,
  );
}

const knowledgeIssues = {
  operationNotApplied: "knowledgeNotApplied",
  operationPendingPublication: "knowledgePending",
  operationUnknown: "knowledgeUnconfirmed",
  unchanged: "knowledgeUnchanged",
};

const chatChecks = new Set([
  "sessions_list",
  "sessions_history",
  "sessions_search",
  "session_status",
]);
const helpers = new Set(["toolsearch", "tool_search", "tool_describe", "wait"]);

function operationTitle({ name, card, outcome }: GroupOperation) {
  const label = catalogToolOperation(card, outcome)?.label;
  return label ? title(label, name) : undefined;
}

export function summarizeOperations(
  operations: GroupOperation[],
  work: GroupWork,
  sessions?: readonly GatewaySessionRow[],
): ActivityTitle | undefined {
  if (!operations.length) {
    return describeActivityIssue(work);
  }
  const messages: MessageAttempt[] = [];
  const notices = new Set<string>();
  const checks = new Set<string>();
  let result: ActivityTitle | undefined;
  let request: ActivityTitle | undefined;
  const { issues } = work;
  let observation: ActivityTitle | GroupOperation | undefined;
  let helper: GroupOperation | undefined;
  let published = false;
  let images = 0;
  let chatCount = 0;
  for (const op of operations) {
    const { card, name, args, outcome } = op;
    if (outcome === "blocked") {
      if (
        name === "sessions_spawn" &&
        resolveSessionLaunchPresentation(card, outcome)?.kind === "chat"
      ) {
        return title(t("chat.toolCards.openChildChat"), name);
      }
      return name === "sessions_send"
        ? title(t("chat.toolCards.sessionSend.send"), name)
        : operationTitle(op);
    }
    if (isDeliveryTool(name)) {
      messages.push(op);
      continue;
    }
    if (name === "sessions_spawn") {
      const launch = resolveSessionLaunchPresentation(card, outcome);
      if (launch?.kind === "chat") {
        const launchTitle = title(t("chat.toolCards.launch.chat." + launch.phase), name);
        if (launch.phase === "running") {
          return launchTitle;
        }
        if (launch.phase !== "succeeded") {
          issues.push({ ...launchTitle, state: launch.phase === "failed" ? "failed" : "notice" });
        } else if (!work.label) {
          observation = launchTitle;
        }
      }
      continue;
    }
    if (outcome === "running") {
      return operationTitle(op);
    }
    if (outcome === "skipped") {
      continue;
    }
    if (outcome === "failed" && (name === "view_image" || name === "web_search")) {
      const issue = groupLabel(name === "view_image" ? "imageFailed" : "webSearchFailed");
      issues.push({
        ...title(issue, name, name === "web_search" ? groupLabel("searchFailed") : undefined),
        state: "failed",
        context: work.label,
      });
      continue;
    }
    if (outcome === "succeeded") {
      if (helpers.has(name) || (name === "process" && args?.action === "poll")) {
        helper = op;
        continue;
      }
      if (name === "view_image") {
        images++;
        continue;
      }
      if (
        (chatChecks.has(name) &&
          !(name === "session_status" && normalizeOptionalString(args?.model))) ||
        (name === "subagents" && isSubagentListInput(args)) ||
        name === "memory_get" ||
        name === "web_search" ||
        name === "web_fetch"
      ) {
        if (chatChecks.has(name) && !checks.has(name)) {
          chatCount++;
        }
        checks.add(name);
        observation = op;
        continue;
      }
    }
    const action = catalogToolOperation(card, outcome);
    const label = action?.label;
    if (action?.publication && action.publication !== "published") {
      const note = title(
        groupLabel(knowledgeIssues[action.publication]),
        name,
        action.publication === "operationPendingPublication"
          ? groupLabel("pendingPublication")
          : undefined,
      );
      if (action.publication === "unchanged") {
        observation = note;
      } else {
        issues.push({
          ...note,
          state: action.publication === "operationNotApplied" ? "failed" : "notice",
        });
      }
    } else if (action?.channelDelivery) {
      if (args?.action === "broadcast") {
        if (action.channelDelivery === "sent") {
          result ??= title(action.label, name);
        } else {
          notices.add(action.label);
        }
      } else {
        messages.push({ ...op, channelDelivery: action.channelDelivery });
      }
    } else if (outcome === "unknown") {
      issues.push({
        ...title(label ?? t("chat.toolCards.activity.otherPending"), name),
        state: "unconfirmed",
      });
    } else if (outcome === "failed") {
      issues.push({
        ...title(label ?? t("chat.toolCards.activity.otherPending"), name),
        state: "failed",
        issue: t("chat.toolCards.failed"),
      });
    } else if (action?.role === "request") {
      request =
        request && request.label !== label
          ? title(groupLabel("requests"))
          : title(action.label, name);
    } else if (label && (action?.role === "result" || name === "ask_user")) {
      published ||= action?.publication === "published";
      result = title(label, name);
    } else if (label) {
      observation = title(label, name);
    }
  }
  if (work.updated) {
    result = { label: published ? groupLabel("filesAndKnowledge") : work.label };
  } else if (
    checks.has("memory_get") &&
    (result?.tool === "memory_store" || result?.tool === "knowledge_remember")
  ) {
    result = title(groupLabel("updatedMemory"), result.tool);
  }
  if (messages.length || notices.size) {
    return messageTitle(messages, sessions, work, notices, result);
  }
  if (issues.length) {
    return describeActivityIssue(work);
  }
  if (result || request) {
    return result ?? request;
  }
  if (checks.has("subagents") && chatCount) {
    return title(groupLabel("checkedChatsAndSubagents"));
  }
  if (checks.has("web_fetch")) {
    if (checks.has("web_search")) {
      return title(groupLabel("exploredWeb"));
    }
    if (work.read) {
      return title(groupLabel("readAndFetched"));
    }
  }
  if (observation) {
    if ("label" in observation) {
      return observation;
    }
    if (chatCount > 1 && chatCount === checks.size) {
      return title(groupLabel("checkedChats"));
    }
    return operationTitle(observation);
  }
  if (work.label) {
    return undefined;
  }
  if (images) {
    return title(
      images === 1 ? t("chat.toolCards.viewedImage") : groupLabel("viewedImages"),
      "view_image",
    );
  }
  return helper && operationTitle(helper);
}
