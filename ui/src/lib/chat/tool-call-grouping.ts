import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AgentActivityItem } from "../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { unwrapToolCallForDisplay } from "../../../../src/agents/tool-display-call.js";
import { t } from "../../i18n/index.ts";
import { registerChatToolLabelsEnglish } from "../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCard, ToolCardOutcome } from "./chat-types.ts";
import { resolveToolCallInput } from "./tool-call-input.ts";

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
  outcome: ToolCardOutcome;
};

export type FileWork = {
  updated: boolean;
  read: boolean;
  singleFile: boolean;
  label: string;
};

type ToolGroupOptions = {
  activityKeys?: ReadonlyMap<AgentActivityItem, string>;
  cards?: ReadonlyMap<AgentActivityItem, ToolCard>;
  interruptedCalls?: ReadonlySet<string>;
  continuingExecutions?: ReadonlySet<string>;
  describe?: (operations: GroupOperation[], files: FileWork) => ActivityTitle | undefined;
};

type Phase = "Running" | "Summary" | "Pending";

function groupPhase(previous: Phase | undefined, running: boolean, completed: boolean): Phase {
  if (running || previous === "Running") {
    return "Running";
  }
  return completed || previous === "Summary" ? "Summary" : "Pending";
}

function activityLabel(key: string) {
  return t(`chat.toolCards.activity.${key}`);
}

export function summarizeToolGroup(
  items: readonly AgentActivityItem[],
  options: ToolGroupOptions = {},
): ActivityTitle & { outcomes: string[] } {
  const calls = new Map<string, AgentActivityItem>();
  for (const item of items) {
    if (!item.suppressChannelProgress) {
      calls.set(options.activityKeys?.get(item) ?? item.toolCallId ?? item.itemId, item);
    }
  }
  const other: GroupOperation[] = [];
  const outcomes = new Set<string>();
  let reads: Phase | undefined;
  let changes: Phase | undefined;
  let searches: Phase | undefined;
  let fileSearch: GroupOperation | undefined;
  let mixedSearch = false;
  let commands: Phase | undefined;
  let compactions: Phase | undefined;
  let fallback: Phase | undefined;
  let launches = 0;
  let scripts = 0;
  let filesChanged = 0;
  let singleFile = false;
  let tests = false;
  let deliveries = 0;
  for (const [id, item] of calls) {
    if (item.hideFromChannelProgress) {
      continue;
    }
    if (options.interruptedCalls?.has(id)) {
      outcomes.add(activityLabel("interrupted"));
      continue;
    }
    if (item.status === "blocked") {
      outcomes.add(t("chat.toolCards.blocked"));
    } else if (!item.status && !item.unpairedCall) {
      outcomes.add(t("chat.toolCards.outcomeUnknown"));
    }
    const running = item.status === "running" || Boolean(options.continuingExecutions?.has(id));
    const completed = item.status === "completed";
    if (item.kind === "subagent-delivery") {
      deliveries++;
      continue;
    }
    if (item.kind === "compaction") {
      compactions = groupPhase(compactions, running, completed);
      continue;
    }
    const card = options.cards?.get(item);
    const call = unwrapToolCallForDisplay(card ?? { name: item.name });
    const name = call.name?.trim().toLowerCase() ?? "";
    const args = asNullableRecord(call.args);
    const { kind, path } = resolveToolCallInput(name, args);
    if (!card && name === "sessions_spawn" && completed) {
      launches++;
    } else if (kind === "command" || item.commandBearing) {
      const command = normalizeOptionalString(args?.command);
      const isScript =
        name === "exec" &&
        !command &&
        Boolean(normalizeOptionalString(args?.input) ?? normalizeOptionalString(args?.code));
      const executed =
        completed ||
        (item.status === "failed" &&
          (card?.exitCode !== undefined || (isScript && card?.bridgeDispatchStarted === true)));
      if (isScript && completed && !running) {
        scripts++;
      } else {
        commands = groupPhase(commands, running, executed);
        if (
          executed &&
          card?.exitCode !== 126 &&
          card?.exitCode !== 127 &&
          command &&
          /^(?:(?:pnpm|npm|yarn|bun) (?:run )?test|(?:pnpm exec )?vitest run|jest|pytest|(?:go|cargo) test)(?: [\w./][\w./@-]*)*$/u.test(
            command,
          )
        ) {
          tests = true;
        }
      }
    } else if (kind === "edit" || kind === "write") {
      changes = groupPhase(changes, running, completed);
      if (completed) {
        filesChanged++;
        singleFile = Boolean(path) && filesChanged === 1;
      }
    } else if (kind === "read") {
      reads = groupPhase(reads, running, completed);
    } else if (kind === "search") {
      searches = groupPhase(searches, running, completed);
      if (completed) {
        mixedSearch ||= Boolean(fileSearch && fileSearch.name !== name);
        fileSearch = { name, card: card ?? { id, name }, outcome: "succeeded" };
      }
    } else {
      fallback = groupPhase(fallback, running, completed);
      if (name && options.describe) {
        other.push({
          card: card ?? { id, name },
          name,
          outcome:
            item.status === "completed"
              ? "succeeded"
              : (item.status ?? (item.unpairedCall ? "unrecorded" : "unknown")),
        });
      }
    }
  }
  if (
    !changes &&
    !reads &&
    !commands &&
    !other.length &&
    searches === "Summary" &&
    !mixedSearch &&
    fileSearch
  ) {
    other.push(fileSearch);
  }
  const files = changes
    ? activityLabel("changes" + changes)
    : searches && (mixedSearch || reads === searches)
      ? activityLabel("exploration" + searches)
      : reads
        ? activityLabel("reads" + reads)
        : searches
          ? activityLabel("searches" + searches)
          : "";
  let label = files;
  if (commands && (!changes || commands === "Running" || tests)) {
    const key = tests && commands === "Summary" ? "testsSummary" : "commands" + commands;
    label = files ? [files, activityLabel(key + "Continuation")].join(", ") : activityLabel(key);
  }
  if (!label && compactions) {
    label = activityLabel("compactions" + compactions);
  }
  if (!label && deliveries) {
    label = t(
      deliveries === 1
        ? "chat.toolCards.subagentResultDeliveryFailed"
        : "chat.toolCards.subagentResultsDeliveryFailed",
    );
  }
  if (launches) {
    label = t(launches === 1 ? "chat.toolCards.launchedAgent" : "chat.toolCards.launchedAgents", {
      count: String(launches),
    });
  }
  const work = label;
  if (!label && scripts) {
    label = scripts === 1 ? t("chat.toolCards.executedCode") : activityLabel("commandsSummary");
  }
  const description = other.length
    ? options.describe?.(other, {
        updated: changes === "Summary",
        read: reads === "Summary",
        singleFile,
        label: work,
      })
    : undefined;
  const caption = description ?? {
    label: label || (fallback ? activityLabel("other" + fallback) : ""),
  };
  const states = [...outcomes];
  return caption.label
    ? { ...caption, outcomes: states }
    : { label: states.join(" · "), outcomes: [] };
}
