import { asOptionalObjectRecord as asRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  prepareDispatchArguments,
  readCatalogDispatchCall,
  readDispatchCall,
  type DispatchTarget,
} from "../../packages/agent-core/src/dispatch-call.js";
import {
  groupToolCalls,
  type ToolCallGroup,
  type ToolCallIdentity,
} from "../chat/tool-call-grouping.js";
import { isAgentPlanProgressToolName } from "../session-cards/progress-card-input.js";
import { isToolCallDispatcherName } from "./tool-display-call.js";

export function formatSubagentProgressReference(id: string | undefined): string | undefined {
  const uuid = id?.match(/(?:^|:)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i)?.[1];
  return uuid ? `…${uuid.slice(-4)}` : undefined;
}

export function resolveCompletedActivityWrappers<
  Call extends ToolCallIdentity & {
    activity?: {
      status?: string;
      hideFromChannelProgress?: boolean;
      suppressChannelProgress?: boolean;
    };
  },
>(calls: readonly Call[]): Set<Call> {
  const wrappers = new Set<Call>();
  const parentsFirst: ToolCallGroup<Call>[] = [];
  const pending = groupToolCalls(calls);
  while (pending.length > 0) {
    const group = pending.pop()!;
    parentsFirst.push(group);
    for (const child of group.children) {
      pending.push(child);
    }
  }
  const shown = new Set<ToolCallGroup<Call>>();
  for (const group of parentsFirst.toReversed()) {
    const { activity } = group.card;
    const childShown = group.children.some((child) => shown.has(child));
    if (childShown && activity?.status === "completed") {
      wrappers.add(group.card);
    }
    if (
      childShown ||
      (activity && !activity.hideFromChannelProgress && !activity.suppressChannelProgress)
    ) {
      shown.add(group);
    }
  }
  return wrappers;
}

export function readActivityDispatch(
  name: string,
  args: unknown,
  targets?: readonly DispatchTarget[],
) {
  if (!isToolCallDispatcherName(name)) {
    return undefined;
  }
  const prepared = prepareDispatchArguments(args);
  const call = targets
    ? readCatalogDispatchCall(prepared, targets)
    : readDispatchCall(prepared, (selector) => [selector]);
  return "id" in call ? { id: call.id, args: call.input } : undefined;
}

export function isFailedCommandExit(details: Record<string, unknown> | undefined): boolean {
  return (
    details?.status === "completed" &&
    details.exitReason !== "manual-cancel" &&
    typeof details.exitCode === "number" &&
    Number.isFinite(details.exitCode) &&
    details.exitCode !== 0
  );
}

export function projectAgentActivityItem<
  Item extends {
    kind?: string;
    name?: string;
    status?: string;
    phase?: string;
    hideFromChannelProgress?: boolean;
  },
>(
  item: Item,
  facts: { args?: unknown; result?: unknown; nativeOperation?: "wait" | "process.poll" } = {},
): Item & { hideFromChannelProgress?: boolean } {
  if (item.kind === "analysis") {
    return { ...item, hideFromChannelProgress: true };
  }
  const name = normalizeLowercaseStringOrEmpty(item.name);
  const details = asRecord(asRecord(facts.result)?.details);
  if (
    item.phase === "end" &&
    item.status === "completed" &&
    (name === "exec" || name === "bash" || name === "process") &&
    isFailedCommandExit(details)
  ) {
    return { ...item, status: "failed" };
  }
  const args = asRecord(facts.args);
  const delivery = asRecord(details?.messageDelivery);
  const sourceReply =
    name === "message" &&
    item.status === "completed" &&
    ((details?.sourceReplySink === "internal-ui" && details.deliveryStatus === "sent") ||
      (args?.action === "send" &&
        args.dryRun !== true &&
        details?.sourceReplyRoute === "current-source" &&
        delivery?.status === "settled" &&
        delivery.partialDelivery === false));
  const routine =
    facts.nativeOperation === "wait" ||
    facts.nativeOperation === "process.poll" ||
    isAgentPlanProgressToolName(name) ||
    name === "sessions_yield" ||
    (name === "process" && args?.action === "poll") ||
    (name === "message" && args?.action === "react") ||
    sourceReply;
  return routine && (item.status === "running" || item.status === "completed")
    ? { ...item, hideFromChannelProgress: true }
    : item;
}

export function isCompleteAgentPreamble(item: { phase?: string; progressText?: string }): boolean {
  return !item.progressText?.trim() || (item.phase !== "start" && item.phase !== "update");
}

export function summarizeAgentActivity(
  items: readonly {
    itemId: string;
    toolCallId?: string;
    title: string;
    name?: string;
    commandBearing?: boolean;
    status?: string;
    hideFromChannelProgress?: boolean;
    suppressChannelProgress?: boolean;
    unpairedCall?: boolean;
  }[],
  opts: { ownSessionLaunches?: ReadonlySet<string> } = {},
) {
  const operations = new Map(
    items
      .filter((item) => !item.suppressChannelProgress)
      .map((item) => [item.toolCallId ?? item.itemId, item]),
  );
  const counts = {
    commands: 0,
    reads: 0,
    edits: 0,
    writes: 0,
    searches: 0,
    fetches: 0,
    other: 0,
    subagents: 0,
  };
  const outcomes = { failed: 0, blocked: 0, skipped: 0, unknown: 0 };
  let total = 0;
  for (const [operation, item] of operations) {
    if (item.hideFromChannelProgress) {
      continue;
    }
    const name = normalizeLowercaseStringOrEmpty(item.name);
    const named = ACTIVITY_CATEGORIES.get(name) ?? "other";
    const outcome =
      item.status === "failed" || item.status === "blocked" || item.status === "skipped"
        ? item.status
        : undefined;
    const category = item.commandBearing
      ? "commands"
      : named === "subagents" && (outcome || opts.ownSessionLaunches?.has(operation))
        ? "other"
        : named;
    counts[category] += 1;
    total += 1;
    if (outcome) {
      outcomes[outcome] += 1;
    } else if (!item.status && !item.unpairedCall) {
      outcomes.unknown += 1;
    }
  }
  return { total, counts, outcomes };
}

function categoryTools<Category extends string>(category: Category, names: string[]) {
  return names.map((name) => [name, category] as const);
}

const ACTIVITY_CATEGORIES = new Map([
  ...categoryTools("subagents", ["sessions_spawn"]),
  ...categoryTools("commands", ["exec", "bash", "shell", "run_command", "run_terminal_cmd"]),
  ...categoryTools("reads", ["read", "read_file", "readfile", "notebookread", "notebook_read"]),
  ...categoryTools("edits", [
    "edit",
    "apply_patch",
    "applypatch",
    "patch",
    "edit_file",
    "multiedit",
    "multi_edit",
    "notebookedit",
    "notebook_edit",
  ]),
  ...categoryTools("writes", ["write", "write_file", "create_file"]),
  ...categoryTools("searches", [
    "grep",
    "glob",
    "find",
    "ls",
    "list",
    "codebase_search",
    "web_search",
  ]),
  ...categoryTools("fetches", ["web_fetch", "webfetch", "fetch"]),
]);
