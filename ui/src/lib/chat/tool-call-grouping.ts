import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import {
  resolveExecTitle,
  unwrapToolCallForDisplay,
} from "../../../../src/agents/tool-display-call.js";
import { t } from "../../i18n/index.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCard, ToolCardOutcome } from "./chat-types.ts";
import { COMMAND_TOOL_NAMES, resolveToolCallInput } from "./tool-call-input.ts";

export { readPreparedActivity, hasVisiblePreparedActivity } from "./prepared-activity.ts";

registerChatToolLabelsEnglish();

export type ActivityTitle = {
  label: string;
  compact?: string;
  issue?: string;
  tool?: string;
  icon?: string;
};

export type GroupOperation = {
  card: ToolCard;
  name: string;
  args: Record<string, unknown> | null;
  outcome: Exclude<ToolCardOutcome, "unrecorded">;
};

type ActivityIssue = ActivityTitle & {
  state: "failed" | "unconfirmed" | "notice";
  context?: string;
  family?: "command" | "file";
};
export type GroupWork = {
  label: string;
  updated: boolean;
  read: boolean;
  issues: ActivityIssue[];
};

type ToolGroupOptions = {
  activityKeys?: ReadonlyMap<AgentActivityItem, string>;
  cards?: ReadonlyMap<AgentActivityItem, ToolCard>;
  interrupted?: (card: ToolCard) => boolean;
  continuingExecutions?: ReadonlySet<string>;
  describe?: (operations: GroupOperation[], work: GroupWork) => ActivityTitle | undefined;
};

function activity(key: string, params?: Record<string, string>) {
  return t("chat.toolCards.activity." + key, params);
}

type Family = "reads" | "changes" | "searches" | "commands" | "compactions" | "other";
type Completed = Partial<Record<Family, true>>;

function commandName(raw?: string) {
  if (!raw || /[;&|<>$\n`]/u.test(raw)) {
    return undefined;
  }
  const [program, action, task] = raw.split(/\s+/u, 3);
  if (
    program === "git" &&
    action &&
    /^(?:status|diff|log|show|branch|commit|push|fetch|pull|checkout|switch|add|merge|rebase)$/u.test(
      action,
    )
  ) {
    return program + " " + action;
  }
  if (program && /^(?:npm|pnpm|yarn|bun)$/u.test(program)) {
    const script = action === "run" ? task : action;
    return script && /^(?:test|lint|typecheck|build|check|ui:build|tsgo:ui)$/u.test(script)
      ? program + (action === "run" ? " run " : " ") + script
      : program;
  }
  return program &&
    /^(?:git|gh|go|cargo|openclaw|vitest|jest|pytest|python3?|node|deno|make|tsc|docker|curl|rg|grep|ls|find|cat|echo|printf)$/u.test(
      program,
    )
    ? program
    : undefined;
}

type Commands = {
  count: number;
  name?: string;
  checks?: string;
  git: boolean;
};

function commandTask(name: string) {
  return /^(?:npm|pnpm|yarn|bun) (?:run )?(\S+)$/u.exec(name)?.[1];
}

function recordCommand(commands: Commands, name?: string) {
  if (name && commandTask(name)) {
    commands.checks = commands.checks === undefined || commands.checks === name ? name : "";
  }
  if (commands.count++ === 0) {
    commands.name = name;
  } else if (commands.name !== name) {
    commands.name = undefined;
  }
  commands.git &&= name === "git status" || name === "git diff";
}

function describeCommands(commands: Commands, files: string, updated: boolean) {
  if (commands.checks !== undefined) {
    const check = commands.checks
      ? t("chat.toolCards.ranCommand", { command: commands.checks })
      : activity("projectChecks");
    return updated ? files + " · " + check : check;
  }
  if (!commands.count || updated) {
    return files;
  }
  if (commands.name) {
    return t("chat.toolCards.ranCommand", { command: commands.name });
  }
  if (commands.git) {
    return activity("gitChecks");
  }
  return (
    files ||
    activity(commands.count === 1 ? "commandsOne" : "commandsMany", {
      count: String(commands.count),
    })
  );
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
          ? activity("filesFailed")
          : activity(unconfirmed ? "unconfirmedCount" : "failedCount", {
              count: String(group.length),
            });
      titles.push({ label });
    } else {
      const label = unconfirmed
        ? activity("unconfirmedAction", { action: first.label })
        : [first.label, first.issue].filter(Boolean).join(" ");
      titles.push({ label, compact: first.compact });
    }
  }
  return titles;
}

export function describeActivityIssue(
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
    const { context, label, tool, icon } = first;
    const issue = first.state === "unconfirmed" ? activity("unconfirmed") : first.issue;
    return context ? { label: context, issue: label } : { label, tool, icon, issue };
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

export function combineActivityTitles(parts: ActivityTitle[]): ActivityTitle {
  const label = parts.map((part) => part.label).join(" · ");
  const compact = parts.map((part) => part.compact ?? part.label).join(" · ");
  return { label, compact: compact !== label ? compact : undefined };
}

function describeFiles({ reads, changes, searches }: Completed, mixedSearch: boolean) {
  if (changes) {
    return activity("changesSummary");
  }
  if (searches && (mixedSearch || reads)) {
    return activity("explorationSummary");
  }
  if (reads) {
    return activity("readsSummary");
  }
  return searches ? activity("searchesSummary") : "";
}

export function summarizeToolGroup(
  items: readonly AgentActivityItem[],
  options: ToolGroupOptions = {},
): ActivityTitle {
  const calls = new Map<string, AgentActivityItem>();
  for (const item of items) {
    if (!item.suppressChannelProgress) {
      calls.set(options.activityKeys?.get(item) ?? item.toolCallId ?? item.itemId, item);
    }
  }
  const operations: GroupOperation[] = [];
  const commands: Commands = { count: 0, git: true };
  const completed: Completed = {};
  let fallback: Family | undefined;
  let unpaired: Family | undefined;
  let fileSearch: GroupOperation | undefined;
  let mixedSearch = false;
  let launches = 0;
  let deliveries = 0;
  let scripts = 0;
  let active: ActivityTitle | undefined;
  const issues: ActivityIssue[] = [];
  let interrupted = false;
  const failedFiles = new Set<"reads" | "changes" | "searches">();
  for (const [id, item] of calls) {
    if (item.hideFromChannelProgress) {
      continue;
    }
    const card = options.cards?.get(item);
    if (card && options.interrupted?.(card)) {
      interrupted = true;
      continue;
    }
    let state = item.status;
    if (item.kind === "subagent-delivery") {
      deliveries++;
      continue;
    }
    const call = unwrapToolCallForDisplay(card ?? { name: item.name });
    const name = call.name?.trim().toLowerCase() ?? "";
    const args = asNullableRecord(call.args);
    const { kind } = resolveToolCallInput(name, args);
    let family: Family;
    let command: string | undefined;
    if (item.kind === "compaction") {
      family = "compactions";
    } else if (!card && name === "sessions_spawn" && state === "completed") {
      launches++;
      continue;
    } else if (kind === "edit" || kind === "write") {
      family = "changes";
    } else if (kind === "read") {
      family = "reads";
    } else if (kind === "search") {
      family = "searches";
      if (state === "completed") {
        mixedSearch ||= Boolean(fileSearch && fileSearch.name !== name);
        fileSearch ??= { name, card: card ?? { id, name }, args, outcome: "succeeded" };
      }
    } else if (
      COMMAND_TOOL_NAMES.has(name) ||
      (!args?.action && (kind === "command" || item.commandBearing))
    ) {
      family = "commands";
      if (state === "completed" && options.continuingExecutions?.has(id)) {
        state = "running";
      }
      const raw = normalizeOptionalString(args?.command);
      const script =
        name === "exec" &&
        !raw &&
        Boolean(normalizeOptionalString(args?.code) ?? normalizeOptionalString(args?.input));
      if (script && state === "completed") {
        scripts++;
        continue;
      }
      command = script ? activity("script") : commandName(raw);
      if (state === "failed") {
        const rejected = script && card?.scriptInputRejected;
        const label = rejected
          ? activity("scriptRejected")
          : activity("commandFailed", { command: command ?? activity("command") });
        const scriptTitle = script && !rejected && resolveExecTitle(args);
        const task = command && commandTask(command);
        issues.push({
          state: "failed",
          label: scriptTitle ? label + " · " + scriptTitle : label,
          family: "command",
          compact: task
            ? activity("commandFailed", { command: task })
            : rejected
              ? activity("scriptNotRun")
              : undefined,
        });
        continue;
      }
      if (state === "completed") {
        if (command && raw && /^(?:ls|(?:ls|rg|grep|cat) [^\s-]\S*(?: [^\s-]\S*)?)$/u.test(raw)) {
          family = "searches";
          mixedSearch = true;
        } else {
          recordCommand(commands, command);
        }
      }
    } else {
      family = "other";
    }
    if (!state && item.unpairedCall) {
      unpaired = family;
      continue;
    }
    if (state === "skipped" && name !== "sessions_spawn") {
      fallback ??= family;
      continue;
    }
    const operation: GroupOperation | undefined =
      family === "other" && options.describe
        ? {
            name,
            card: card ?? { id, name },
            args,
            outcome: state === "completed" ? "succeeded" : (state ?? "unknown"),
          }
        : undefined;
    if (state === "blocked" || state === "running") {
      const current =
        operation &&
        options.describe?.([operation], {
          label: "",
          updated: false,
          read: false,
          issues: [],
        });
      if (state === "blocked") {
        const label = current ?? {
          label: command ?? activity(family === "commands" ? "command" : family + "Pending"),
        };
        return { ...label, issue: t("chat.toolCards.blocked") };
      }
      active = current ?? { label: activity(family + "Running") };
      continue;
    }
    if (state === "completed") {
      completed[family] = true;
    } else {
      fallback ??= family;
    }
    if (operation) {
      operations.push(operation);
    } else if (!state) {
      const label = command ?? activity(family === "commands" ? "command" : family + "Pending");
      const task = command && commandTask(command);
      issues.push({
        state: "unconfirmed",
        label,
        family: family === "commands" ? "command" : "file",
        compact: task ? activity("unconfirmedAction", { action: task }) : undefined,
      });
    } else if (
      state === "failed" &&
      (family === "changes" || family === "reads" || family === "searches")
    ) {
      failedFiles.add(family);
    }
  }
  if (active) {
    return active;
  }
  if (deliveries) {
    issues.push({
      state: "notice",
      label: t(
        deliveries === 1
          ? "chat.toolCards.subagentResultDeliveryFailed"
          : "chat.toolCards.subagentResultsDeliveryFailed",
      ),
    });
  }
  const files = describeFiles(completed, mixedSearch);
  const updated = Boolean(completed.changes);
  if (files && issues[0]?.state === "failed") {
    issues[0].context = files;
  }
  for (const family of failedFiles) {
    issues.push({
      state: "failed",
      family: "file",
      label: activity(family + (completed[family] ? "Partial" : "Failed")),
      context: family !== "changes" && updated ? files : undefined,
    });
  }
  if (
    !updated &&
    !completed.reads &&
    !commands.count &&
    !operations.length &&
    !mixedSearch &&
    fileSearch
  ) {
    operations.push(fileSearch);
  }

  let label = describeCommands(commands, files, updated);
  if (!label && completed.compactions) {
    label = activity("compactionsSummary");
  }
  if (!label && unpaired && !issues.length && !scripts) {
    label = activity(unpaired + "Pending");
  }
  if (launches) {
    label = t(launches === 1 ? "chat.toolCards.launchedAgent" : "chat.toolCards.launchedAgents", {
      count: String(launches),
    });
  }
  if (interrupted) {
    issues.push({ state: "notice", label: activity("interrupted"), context: label });
  }
  const work = { label, read: Boolean(completed.reads), updated, issues };
  const description =
    operations.length && options.describe
      ? options.describe(operations, work)
      : describeActivityIssue(work);
  if (!description && !label && scripts) {
    label =
      scripts === 1
        ? t("chat.toolCards.executedCode")
        : activity("scripts", { count: String(scripts) });
  }
  if (!description && !label && (completed.other || fallback)) {
    label = activity(completed.other ? "otherSummary" : fallback + "Pending");
  }
  return description ?? { label };
}
