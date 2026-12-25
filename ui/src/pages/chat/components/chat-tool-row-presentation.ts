import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { unwrapToolCallForDisplay } from "../../../../../src/agents/tool-display-call.js";
import { resolveExecTitle } from "../../../../../src/agents/tool-display-exec.js";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import { execTargetLabel, resolveToolCallInput } from "../../../lib/chat/tool-call-input.ts";
import type { ToolCallView } from "../../../lib/chat/tool-call-view.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  readSubagentCancellation,
  resolveSessionLaunchPresentation,
} from "../chat-spawned-subagent.ts";

const TOOL_ROW_VERB_KEYS = {
  read: ["reading", "read", "readFailed", "read"],
  search: ["searching", "searched", "searchFailed", "search"],
  fetch: ["fetching", "fetched", "fetchFailed", "fetch"],
} as const;

const MUTATION_VERB_KEYS = {
  update: ["editing", "edited", "edit"],
  add: ["creating", "created", "create"],
  delete: ["deleting", "deleted", "delete"],
  mixed: ["changing", "changed", "change"],
  write: ["writing", "wrote", "write"],
} as const;

export function byOutcome<T>(outcome: ToolCardOutcome, running: T, succeeded: T, other: T): T {
  return outcome === "running" ? running : outcome === "succeeded" ? succeeded : other;
}

export function resolveToolRowVerb(
  view: Pick<ToolCallView, "kind" | "fileOperations">,
  outcome: ToolCardOutcome,
): string | undefined {
  let mutation: keyof typeof MUTATION_VERB_KEYS | undefined;
  if (view.kind === "write") {
    mutation = "write";
  } else if (view.kind === "edit") {
    const operations = new Set(view.fileOperations?.map(({ operation }) => operation));
    mutation = operations.size > 1 ? "mixed" : (operations.values().next().value ?? "update");
  }
  if (mutation) {
    const [running, succeeded, fallback] = MUTATION_VERB_KEYS[mutation];
    return t(`chat.toolCards.verbs.${byOutcome(outcome, running, succeeded, fallback)}`);
  }
  if (view.kind === "read" || view.kind === "search" || view.kind === "fetch") {
    const [running, succeeded, failed, fallback] = TOOL_ROW_VERB_KEYS[view.kind];
    return t(
      `chat.toolCards.verbs.${byOutcome(outcome, running, succeeded, outcome === "failed" ? failed : fallback)}`,
    );
  }
  return undefined;
}

export function commandPreview(command: string): string {
  return truncateUtf16Safe(command.replace(/\s+/gu, " ").trim(), 200);
}

export const SESSION_LAUNCH_LIMIT_STYLE = {
  "white-space": "normal",
  "overflow-wrap": "anywhere",
} as const;

export function formatSessionLaunchLimit(
  launch: ReturnType<typeof resolveSessionLaunchPresentation>,
): string | undefined {
  if (launch?.capacity) {
    return t(
      launch.label
        ? "chat.toolCards.launch.subagent.namedLimitReached"
        : "chat.toolCards.launch.subagent.limitReached",
      { ...launch.capacity, name: launch.label ?? "" },
    );
  }
  return undefined;
}

export function toolOperationLabel(
  operationLabel: (
    card: ToolCard,
    outcome: ToolCardOutcome,
    addressed: { name?: string; names?: string[] } | undefined,
    detail: string | undefined,
    toolName: string,
    args: Record<string, unknown> | null,
  ) => string,
  card: ToolCard,
  outcome: ToolCardOutcome,
  addressed?: { name?: string; names?: string[] },
  detail = card.activity?.meta,
): string {
  const launch = resolveSessionLaunchPresentation(card, outcome);
  if (launch) {
    return (
      formatSessionLaunchLimit(launch) ??
      [t(`chat.toolCards.launch.${launch.kind}.${launch.phase}`), addressed?.name ?? launch.label]
        .filter(Boolean)
        .join(" ")
    );
  }
  const call = unwrapToolCallForDisplay(card);
  const args = asNullableRecord(call.args);
  const input = resolveToolCallInput(call.name, args);
  if (input.kind === "command") {
    const exec = input.exec;
    const title = exec ? resolveExecTitle(args) : undefined;
    if (title) {
      const target = execTargetLabel(args, card.details);
      return target ? `${target} · ${title}` : title;
    }
    if (typeof args?.command === "string" && args.command.trim()) {
      const target = exec && execTargetLabel(args, card.details);
      const key =
        outcome === "running"
          ? "chat.toolCards.runningCommand"
          : outcome === "succeeded" || (outcome === "failed" && card.exitCode !== undefined)
            ? "chat.toolCards.ranCommand"
            : "chat.toolCards.runCommand";
      const label = t(key, { command: commandPreview(args.command) });
      return target ? `${target} · ${label}` : label;
    }
    return t(
      `chat.toolCards.${byOutcome(outcome, "executingCode", "executedCode", "codeExecution")}`,
    );
  }
  const verb = resolveToolRowVerb(input, outcome);
  const target =
    input.kind === "fetch"
      ? input.url
      : input.kind === "search" && input.pattern
        ? input.pattern
        : input.path && pathDisplayName(input.path);
  if (verb && target) {
    return `${verb} ${target}`;
  }
  const cancellation = readSubagentCancellation(card);
  if (cancellation) {
    const action =
      outcome === "running"
        ? "stoppingSubagent"
        : cancellation.stopped
          ? "stoppedSubagent"
          : "stopSubagent";
    return [t("chat.toolCards." + action), addressed?.name].filter(Boolean).join(" ");
  }
  return operationLabel(card, outcome, addressed, detail, call.name, args);
}
