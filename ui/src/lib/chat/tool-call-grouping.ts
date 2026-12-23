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

export type ActivityIssue = ActivityTitle & {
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
  describe: (operations: GroupOperation[], work: GroupWork) => ActivityTitle | undefined;
};

function activity(key: string, params?: Record<string, string>) {
  return t("chat.toolCards.activity." + key, params);
}

type Family = "reads" | "changes" | "searches" | "commands" | "compactions" | "other";
type Completed = Partial<Record<Family, true>>;

type ProjectCheck = "tests" | "build" | "projectChecks";

export function hasRecordedResult(item: AgentActivityItem) {
  return (
    item.status === "completed" || item.status === "failed" || (!item.status && !item.unpairedCall)
  );
}

function simpleCommand(raw: unknown) {
  return typeof raw === "string" && !/[;&|<>$\n`]/u.test(raw) ? raw.trim() : undefined;
}

const QUOTED = /"[^"]*"|'[^']*'/gu;

// A check can be retried. A compound command like "pnpm test && git push"
// could fail on the push, so only summarize standalone checks this way.
export function projectCheck(call: { name?: string; args?: unknown }): ProjectCheck | undefined {
  if (!COMMAND_TOOL_NAMES.has(call.name?.trim().toLowerCase() ?? "")) {
    return undefined;
  }
  const command = simpleCommand(asNullableRecord(call.args)?.command);
  if (!command) {
    return undefined;
  }
  if (/^(?:vitest|jest|pytest|(?:go|cargo)\s+test|python3?\s+-m\s+pytest)(?:\s|$)/u.test(command)) {
    return "tests";
  }
  if (!/^(?:npm|pnpm|yarn|bun)\s/u.test(command)) {
    return undefined;
  }
  if (/["'\\(){}]|(?:^|\s)[#~]/u.test(command.replace(QUOTED, ""))) {
    return undefined;
  }
  const words = command.match(/(?:"[^"]*"|'[^']*'|[^\s"'])+/gu) ?? [];
  const word = (at: number) => words[at]?.replace(QUOTED, (text) => text.slice(1, -1));
  let index = 1;
  for (let option = word(index); option?.startsWith("-"); option = word(index)) {
    index++;
    if (/^(?:--filter|--dir|--prefix|--cwd|-F|-C)$/u.test(option)) {
      index++;
    } else if (!/^(?:--(?:filter|dir|prefix|cwd)=.+|--silent|--recursive|-r|-s)$/u.test(option)) {
      return undefined;
    }
  }
  const sub = word(index);
  const taskIndex = sub === "run" || sub === "exec" ? index + 1 : index;
  const task = word(taskIndex);
  // A glob can expand into extra arguments before the task, but a test file
  // pattern after the runner cannot change which task was requested.
  if (
    !task ||
    words.slice(0, taskIndex + 1).some((item) => /[*?[]/u.test(item.replace(QUOTED, "")))
  ) {
    return undefined;
  }
  if (/^(?:vitest|jest|pytest)$/u.test(task)) {
    return "tests";
  }
  if (sub === "exec") {
    return undefined;
  }
  if (/^test(?::|$)/u.test(task)) {
    return "tests";
  }
  if (task === "build" || task === "ui:build") {
    return "build";
  }
  return /^(?:lint|typecheck|check|tsgo)(?::|$)/u.test(task) ? "projectChecks" : undefined;
}

function commandName(raw?: string) {
  const [program, action] = simpleCommand(raw)?.split(/\s+/u, 2) ?? [];
  if (
    program === "git" &&
    action &&
    /^(?:status|diff|log|show|branch|commit|push|fetch|pull|checkout|switch|add|merge|rebase)$/u.test(
      action,
    )
  ) {
    return program + " " + action;
  }
  return program &&
    /^(?:git|gh|go|cargo|openclaw|npm|pnpm|yarn|bun|python3?|node|deno|make|tsc|docker|curl|rg|grep|ls|find|cat|echo|printf)$/u.test(
      program,
    )
    ? program
    : undefined;
}

type Commands = {
  count: number;
  name?: string;
  check?: ProjectCheck;
  ranCheck?: boolean;
  git: boolean;
};

function recordCommand(commands: Commands, name?: string) {
  if (commands.count++ === 0) {
    commands.name = name;
  } else if (commands.name !== name) {
    commands.name = undefined;
  }
  commands.git &&= name === "git status" || name === "git diff";
}

function describeCommands(commands: Commands, files: string, updated: boolean) {
  if (updated) {
    return files;
  }
  if (commands.check) {
    return activity(commands.ranCheck ? commands.check : commands.check + "Attempt");
  }
  if (!commands.count) {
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

export function singleActivityIssue(first: ActivityIssue): ActivityTitle {
  const { context, label, tool, icon } = first;
  const issue = first.state === "unconfirmed" ? activity("unconfirmed") : first.issue;
  return context ? { label: context, issue: label } : { label, tool, icon, issue };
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
  options: ToolGroupOptions,
): ActivityTitle {
  const calls = new Map<string, AgentActivityItem>();
  for (const item of items) {
    if (!item.suppressChannelProgress && item.kind !== "status") {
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
      const check = projectCheck(call);
      if (check && state !== "running" && hasRecordedResult(item)) {
        commands.check = !commands.check || commands.check === check ? check : "projectChecks";
        commands.ranCheck ||= state === "completed";
        continue;
      }
      command = script
        ? activity("script")
        : check
          ? activity(check + "Attempt")
          : commandName(raw);
      if (state === "failed") {
        const rejected = script && card?.scriptInputRejected;
        const label = rejected
          ? activity("scriptRejected")
          : activity("commandFailed", { command: command ?? activity("command") });
        const scriptTitle = script && !rejected && resolveExecTitle(args);
        issues.push({
          state: "failed",
          label: scriptTitle ? label + " · " + scriptTitle : label,
          family: "command",
          compact: rejected ? activity("scriptNotRun") : undefined,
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
      family === "other"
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
        options.describe([operation], {
          label: "",
          updated: false,
          read: false,
          issues: [],
        });
      if (state === "blocked") {
        const label = current ?? {
          label: command ?? activity(family === "commands" ? "command" : family + "Pending"),
        };
        return { ...label, issue: activity("blockedSummary") };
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
      issues.push({
        state: "unconfirmed",
        label,
        family: family === "commands" ? "command" : "file",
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
    !commands.check &&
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
    operations.length || issues.length > 1
      ? options.describe(operations, work)
      : issues[0] && singleActivityIssue(issues[0]);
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
