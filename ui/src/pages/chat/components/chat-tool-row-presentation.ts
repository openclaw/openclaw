import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  resolveExecTitle,
  unwrapToolCallForDisplay,
} from "../../../../../src/agents/tool-display-call.js";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import type { ToolCard, ToolCardOutcome } from "../../../lib/chat/chat-types.ts";
import {
  PATCH_TOOL_NAMES,
  execTargetLabel,
  resolveToolCallInput,
} from "../../../lib/chat/tool-call-input.ts";
import type { ToolCallView } from "../../../lib/chat/tool-call-view.ts";
import { resolveToolDisplayIdentity } from "../../../lib/chat/tool-display-identity.ts";
import { pathDisplayName } from "../../../lib/path-display.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  readSubagentCancellation,
  resolveSessionLaunchPresentation,
} from "../chat-spawned-subagent.ts";

registerChatToolLabelsEnglish();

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

export type ToolOperation = {
  label: string;
  hasTarget?: boolean;
  delivery?: boolean;
  reviewId?: string;
};

export function toolOperation(
  catalogOperation: (
    card: ToolCard,
    outcome: ToolCardOutcome,
    addressed?: { name?: string; names?: string[] },
    detail?: string,
  ) => ToolOperation | undefined,
  card: ToolCard,
  outcome: ToolCardOutcome,
  addressed?: { name?: string; names?: string[] },
  detail = card.activity?.meta,
): ToolOperation {
  const launch = resolveSessionLaunchPresentation(card, outcome);
  if (launch) {
    return {
      label:
        formatSessionLaunchLimit(launch) ??
        [t(`chat.toolCards.launch.${launch.kind}.${launch.phase}`), addressed?.name ?? launch.label]
          .filter(Boolean)
          .join(" "),
    };
  }
  const call = unwrapToolCallForDisplay(card);
  const args = asNullableRecord(call.args);
  const input = resolveToolCallInput(call.name, args);
  if (input.kind === "command") {
    const command = typeof args?.command === "string" ? args.command : undefined;
    if (command?.trim()) {
      const preview = commandPreview(command);
      const key = byOutcome(
        outcome,
        "runningCommand",
        "ranCommand",
        outcome === "unrecorded" ? "runCommand" : undefined,
      );
      const label = key ? t("chat.toolCards." + key, { command: preview }) : preview;
      const target = input.exec && execTargetLabel(args, card.details);
      return { label: target ? `${target} · ${label}` : label };
    }
    const title = input.exec && resolveExecTitle(args);
    if (title) {
      return { label: title };
    }
    return {
      label: t(
        `chat.toolCards.${byOutcome(outcome, "executingCode", "executedCode", "codeExecution")}`,
      ),
    };
  }
  const verb = resolveToolRowVerb(input, outcome);
  const target =
    input.kind === "fetch"
      ? input.url
      : input.kind === "search" && input.pattern
        ? input.pattern
        : input.path && pathDisplayName(input.path);
  if (verb && target) {
    return { label: `${verb} ${target}` };
  }
  const cancellation = readSubagentCancellation(card);
  if (cancellation) {
    const action =
      outcome === "running"
        ? "stoppingSubagent"
        : cancellation.stopped
          ? "stoppedSubagent"
          : "stopSubagent";
    return { label: [t("chat.toolCards." + action), addressed?.name].filter(Boolean).join(" ") };
  }
  const name = call.name.trim().toLowerCase();
  if (PATCH_TOOL_NAMES.has(name)) {
    return {
      label: t(
        `chat.toolCards.${byOutcome(outcome, "changingFiles", "changedFiles", "fileChanges")}`,
      ),
    };
  }
  const context = name === "sessions_history" || addressed ? addressed?.name : detail;
  const action = catalogOperation(card, outcome, addressed, detail);
  if (action) {
    return context && !action.hasTarget
      ? {
          ...action,
          label: t("chat.toolCards.namedOperation", { action: action.label, name: context }),
        }
      : action;
  }
  return {
    label: [resolveToolDisplayIdentity(call.name).label, context].filter(Boolean).join(" "),
  };
}
