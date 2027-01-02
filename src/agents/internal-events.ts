import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { labelRuntimeContextText } from "../llm/types.js";
import { normalizeAgentRunRouteChange } from "./agent-run-terminal-receipt.js";
import {
  AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION,
  type AgentInternalEventSource,
  type AgentInternalEventStatus,
} from "./internal-event-contract.js";
import { escapeInternalRuntimeContextDelimiters } from "./internal-runtime-context.js";
import { wrapPromptDataBlock } from "./sanitize-for-prompt.js";

type AgentTaskCompletionInternalEvent = {
  type: typeof AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION;
  source: AgentInternalEventSource;
  childSessionKey: string;
  childSessionId?: string;
  announceType: string;
  taskLabel: string;
  status: AgentInternalEventStatus;
  statusLabel: string;
  result: string;
  modelRouteChange?: string;
  statsLine?: string;
  replyInstruction: string;
};

const MAX_TASK_COMPLETION_STATUS_LABEL_CHARS = 500;
const TASK_COMPLETION_STATUS_LABEL_TRUNCATION_MARKER = "…[truncated]";

const MEDIA_REFERENCE_CONTROL_CHARS = new RegExp(String.raw`[\u0000-\u001f\u007f]`, "g");

export type AgentInternalEvent = AgentTaskCompletionInternalEvent;

function sanitizeSingleLineField(value: string, fallback: string): string {
  const sanitized = escapeInternalRuntimeContextDelimiters(value)
    .replace(/\r?\n+/g, " ")
    .trim();
  return sanitized || fallback;
}

function sanitizeMultilineField(value: string): string {
  return escapeInternalRuntimeContextDelimiters(value).replace(/\r\n/g, "\n").trim();
}

function sanitizeMediaReference(value: string): string | null {
  const sanitized = escapeInternalRuntimeContextDelimiters(value)
    .replace(/\r?\n/g, " ")
    .replace(MEDIA_REFERENCE_CONTROL_CHARS, " ")
    .trim();
  return sanitized || null;
}

function formatChildResultDataBlock(value: string): string {
  return (
    wrapPromptDataBlock({
      label: "Child result",
      text: value,
      encoding: "verbatim",
    }) || "Child result: (no output)"
  );
}

function formatTaskCompletionEvent(event: AgentTaskCompletionInternalEvent): string {
  const sessionKey = sanitizeSingleLineField(event.childSessionKey, "unknown");
  const sessionId = sanitizeSingleLineField(event.childSessionId ?? "unknown", "unknown");
  const announceType = sanitizeSingleLineField(event.announceType, "unknown");
  const taskLabel = sanitizeSingleLineField(event.taskLabel, "unnamed task");
  const statusLabel = truncateWithMarker(
    sanitizeSingleLineField(event.statusLabel, event.status),
    MAX_TASK_COMPLETION_STATUS_LABEL_CHARS,
    {
      marker: TASK_COMPLETION_STATUS_LABEL_TRUNCATION_MARKER,
      reserve: TASK_COMPLETION_STATUS_LABEL_TRUNCATION_MARKER.length,
      trimEnd: true,
    },
  );
  const modelRouteChange = normalizeAgentRunRouteChange(event.modelRouteChange);
  const lines = [
    "[Internal task completion event]",
    `source: ${event.source}`,
    `session_key: ${sessionKey}`,
    `session_id: ${sessionId}`,
    `type: ${announceType}`,
    wrapPromptDataBlock({ label: "task", text: taskLabel }),
    `status: ${statusLabel}`,
    "",
    formatChildResultDataBlock(event.result),
  ];
  if (modelRouteChange) {
    lines.push("", modelRouteChange);
  }
  if (event.statsLine?.trim()) {
    lines.push("", sanitizeMultilineField(event.statsLine));
  }
  lines.push("", "Action:", sanitizeMultilineField(event.replyInstruction));
  return lines.join("\n");
}

export function formatAgentInternalEventsForPrompt(events?: AgentInternalEvent[]): string {
  const blocks = (events ?? [])
    .filter((event) => event.type === "task_completion")
    .map((event) => formatTaskCompletionEvent(event));
  if (blocks.length === 0) {
    return "";
  }
  return labelRuntimeContextText(
    [
      "This context is runtime-generated, not user-authored. Keep internal details private.",
      "",
      blocks.join("\n\n---\n\n"),
    ].join("\n"),
  );
}

export function formatGeneratedMediaDeliveredForPrompt(mediaUrls: string[]): string {
  return labelRuntimeContextText(
    [
      "This context is runtime-generated, not user-authored. Keep internal details private.",
      "",
      "[Generated media delivered]",
      "The host already sent this generated media to the original chat:",
      ...mediaUrls.flatMap((mediaUrl) => {
        const reference = sanitizeMediaReference(mediaUrl);
        return reference ? [`- ${reference}`] : [];
      }),
      "",
      "Do not send these files again. Your reply goes to the same chat after them.",
    ].join("\n"),
  );
}
