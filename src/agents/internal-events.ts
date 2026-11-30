/**
 * Internal runtime event prompt formatting.
 * Sanitizes background task completion events into protected runtime-context
 * blocks or plain prompt text.
 */
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { truncateWithMarker } from "@openclaw/normalization-core/utf16-slice";
import { labelRuntimeContextText } from "../llm/types.js";
import {
  annotateInterSessionPromptText,
  type InputProvenance,
} from "../sessions/input-provenance.js";
import { normalizeAgentRunRouteChange } from "./agent-run-terminal-receipt.js";
import {
  formatGeneratedAttachmentLines,
  mediaUrlsFromGeneratedAttachments,
  type AgentGeneratedAttachment,
} from "./generated-attachments.js";
import {
  AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION,
  hasGeneratedMediaCompletionEvent,
  type AgentInternalEventSource,
  type AgentInternalEventStatus,
  type AgentRunDisposition,
} from "./internal-event-contract.js";
import {
  escapeInternalRuntimeContextDelimiters,
  type RuntimeContextFragment,
} from "./internal-runtime-context.js";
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
  /** Set by producers that own a child run; absent for sources without one. */
  disposition?: AgentRunDisposition;
  result: string;
  /** True only when the producer substituted placeholder text for an absent result. */
  noVisibleResult?: boolean;
  modelRouteChange?: string;
  attachments?: AgentGeneratedAttachment[];
  mediaUrls?: string[];
  statsLine?: string;
  replyInstruction: string;
};

type TaskCompletionPromptMode = "plain" | "protected" | "data";

// Status labels embed provider/lifecycle error text ("failed: <cause>",
// "timed out: <cause>"), which is caller-supplied and unbounded. Keep the
// single status line short so a large error cannot crowd out the child result
// or the reply instruction in the parent's prompt.
const MAX_TASK_COMPLETION_STATUS_LABEL_CHARS = 500;
const TASK_COMPLETION_STATUS_LABEL_TRUNCATION_MARKER = "…[truncated]";

const MEDIA_DIRECTIVE_CONTROL_CHARS = new RegExp(String.raw`[\u0000-\u001f\u007f]`, "g");

/** Internal event variants that can be rendered into agent prompt context. */
export type AgentInternalEvent = AgentTaskCompletionInternalEvent;

/** Collect ordered media descriptors and per-reference trust from internal events. */
export function collectAgentInternalEventMedia(events: AgentInternalEvent[] | undefined): {
  mediaUrls: string[];
  attachments: NonNullable<AgentInternalEvent["attachments"]>;
  trustByUrl: Map<string, boolean>;
} {
  const attachmentsByUrl = new Map<string, AgentGeneratedAttachment>();
  const trustByUrl = new Map<string, boolean>();
  for (const event of events ?? []) {
    const generatedMediaEvent = hasGeneratedMediaCompletionEvent([event]);
    const attachmentByUrl = new Map(
      (event.attachments ?? []).flatMap((attachment) => {
        const reference = normalizeOptionalString(
          attachment.path ?? attachment.url ?? attachment.mediaUrl ?? attachment.filePath,
        );
        return reference ? [[reference, attachment] as const] : [];
      }),
    );
    for (const mediaUrl of [
      ...(event.mediaUrls ?? []),
      ...mediaUrlsFromGeneratedAttachments(event.attachments),
    ]) {
      const normalized = normalizeOptionalString(mediaUrl);
      if (!normalized) {
        continue;
      }
      const metadata = attachmentByUrl.get(normalized);
      const existing = attachmentsByUrl.get(normalized);
      trustByUrl.set(normalized, trustByUrl.get(normalized) === true || generatedMediaEvent);
      if (!existing || (metadata && Object.keys(existing).length === 0)) {
        attachmentsByUrl.set(normalized, metadata ?? {});
      }
    }
  }
  return {
    mediaUrls: [...attachmentsByUrl.keys()],
    attachments: [...attachmentsByUrl.values()],
    trustByUrl,
  };
}

function sanitizeSingleLineField(value: string, fallback: string, raw = false): string {
  const sanitized = (raw ? value : escapeInternalRuntimeContextDelimiters(value))
    .replace(/\r?\n+/g, " ")
    .trim();
  return sanitized || fallback;
}

function sanitizeMultilineField(value: string): string {
  return escapeInternalRuntimeContextDelimiters(value).replace(/\r\n/g, "\n").trim();
}

function sanitizeMediaDirectiveValue(value: string, raw = false): string | null {
  const sanitized = (raw ? value : escapeInternalRuntimeContextDelimiters(value))
    .replace(/\r?\n/g, " ")
    .replace(MEDIA_DIRECTIVE_CONTROL_CHARS, " ")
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

function formatGeneratedMediaDirectiveLines(
  event: Pick<AgentTaskCompletionInternalEvent, "mediaUrls" | "attachments">,
  raw = false,
): string[] {
  const mediaUrls = Array.from(
    new Set(
      [...(event.mediaUrls ?? []), ...mediaUrlsFromGeneratedAttachments(event.attachments)]
        .map((value) => sanitizeMediaDirectiveValue(value, raw))
        .filter((value): value is string => value !== null),
    ),
  );
  if (mediaUrls.length === 0) {
    return [];
  }
  return [
    "Generated media:",
    ...mediaUrls.map((mediaUrl) => {
      // Delimit literal quotes and suffixes that the unquoted parser treats as serialized output.
      const reference =
        mediaUrl.includes('"') || /[`'\\})\],]$/u.test(mediaUrl) ? `"${mediaUrl}"` : mediaUrl;
      return `MEDIA:${reference}`;
    }),
  ];
}

function backgroundTaskSummary(event: AgentTaskCompletionInternalEvent): string {
  return event.source === "subagent" && event.status === "unknown"
    ? "The Gateway could not confirm a background task's outcome."
    : "A background task completed.";
}

function formatTaskCompletionEvent(
  event: AgentTaskCompletionInternalEvent,
  mode: TaskCompletionPromptMode,
): string {
  const singleLine = (value: string, fallback: string) =>
    sanitizeSingleLineField(value, fallback, mode === "data");
  const sessionKey = singleLine(event.childSessionKey, "unknown");
  const sessionId = singleLine(event.childSessionId ?? "unknown", "unknown");
  const announceType = singleLine(event.announceType, "unknown");
  const taskLabel = singleLine(event.taskLabel, "unnamed task");
  const statusLabel = truncateWithMarker(
    singleLine(event.statusLabel, event.status),
    MAX_TASK_COMPLETION_STATUS_LABEL_CHARS,
    {
      marker: TASK_COMPLETION_STATUS_LABEL_TRUNCATION_MARKER,
      reserve: TASK_COMPLETION_STATUS_LABEL_TRUNCATION_MARKER.length,
      trimEnd: true,
    },
  );
  const result =
    mode === "data" ? event.result || "(no output)" : formatChildResultDataBlock(event.result);
  const modelRouteChange = normalizeAgentRunRouteChange(event.modelRouteChange);
  const attachmentLines = formatGeneratedAttachmentLines(event.attachments);
  const mediaDirectiveLines = formatGeneratedMediaDirectiveLines(event, mode === "data");
  const lines =
    mode !== "plain"
      ? ["[Internal task completion event]"]
      : [
          `${backgroundTaskSummary(event)} Use this result to reply to the user in your normal assistant voice.`,
          "",
        ];
  lines.push(
    `source: ${event.source}`,
    `session_key: ${sessionKey}`,
    `session_id: ${sessionId}`,
    `type: ${announceType}`,
    `task: ${taskLabel}`,
    `status: ${statusLabel}`,
  );
  if (event.disposition) {
    // A machine-readable liveness fact, so a parent never has to infer it from
    // the status prose (or from journal lines and a worktree reflog).
    lines.push(`disposition: ${event.disposition}`);
  }
  lines.push("", result);
  if (modelRouteChange) {
    lines.push("", modelRouteChange);
  }
  if (attachmentLines.length > 0) {
    lines.push("", ...attachmentLines);
  }
  if (mediaDirectiveLines.length > 0) {
    lines.push("", ...mediaDirectiveLines);
  }
  if (event.statsLine?.trim()) {
    lines.push("", mode === "data" ? event.statsLine : sanitizeMultilineField(event.statsLine));
  }
  if (mode !== "data") {
    lines.push(
      "",
      mode === "protected" ? "Action:" : "Instruction:",
      sanitizeMultilineField(event.replyInstruction),
    );
  }
  return lines.join("\n");
}

/** Provenance comes from the producer event; child output and labels remain data. */
export function buildAgentInternalEventContext(
  events?: AgentInternalEvent[],
  supplemental: readonly RuntimeContextFragment[] = [],
): RuntimeContextFragment[] {
  return [
    ...(events ?? []).flatMap((event): RuntimeContextFragment[] => [
      {
        kind: "runtime-instruction",
        text: `${backgroundTaskSummary(event)} Keep internal details private and use its result to reply in your normal assistant voice.`,
      },
      { kind: "conversation-data", text: formatTaskCompletionEvent(event, "data") },
      { kind: "runtime-instruction", text: event.replyInstruction },
    ]),
    ...supplemental,
  ];
}

/** Format internal runtime events for the protected runtime-context prompt block. */
export function formatAgentInternalEventsForPrompt(events?: AgentInternalEvent[]): string {
  const blocks = (events ?? [])
    .filter((event) => event.type === "task_completion")
    .map((event) => formatTaskCompletionEvent(event, "protected"));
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

/** Tell a completion turn which generated media the host already delivered. */
export function formatGeneratedMediaDeliveredForPrompt(mediaUrls: string[]): string {
  return labelRuntimeContextText(
    [
      "This context is runtime-generated, not user-authored. Keep internal details private.",
      "",
      "[Generated media delivered]",
      "The host already sent this generated media to the original chat:",
      ...mediaUrls.flatMap((mediaUrl) => {
        const reference = sanitizeMediaDirectiveValue(mediaUrl);
        return reference ? [`- ${reference}`] : [];
      }),
      "",
      "Do not send these files again. Your reply goes to the same chat after them.",
    ].join("\n"),
  );
}

/** Format internal runtime events for plain prompts that lack context delimiters. */
function formatAgentInternalEventsForPlainPrompt(events?: AgentInternalEvent[]): string {
  return (events ?? [])
    .filter((event) => event.type === "task_completion")
    .map((event) => formatTaskCompletionEvent(event, "plain"))
    .join("\n\n---\n\n");
}

/** Remove only the canonical duplicate carried by the existing internal-events API. */
export function resolveInternalEventPromptBody(
  body: string,
  events: AgentInternalEvent[] | undefined,
  inputProvenance?: InputProvenance,
  retainProvenance = false,
): string {
  const rendered = formatAgentInternalEventsForPrompt(events);
  if (rendered) {
    for (const carrier of [rendered, annotateInterSessionPromptText(rendered, inputProvenance)]) {
      if (body === carrier || body.startsWith(`${carrier}\n\n`)) {
        return [
          retainProvenance ? carrier.slice(0, -rendered.length).trimEnd() : "",
          body.slice(carrier.length).trimStart(),
        ]
          .filter(Boolean)
          .join("\n\n");
      }
    }
  }
  return body;
}

/** Plain runtimes and transcripts retain the existing visible event representation. */
export function resolveAcpPromptBody(
  body: string,
  events: AgentInternalEvent[] | undefined,
  inputProvenance?: InputProvenance,
): string {
  const rendered = formatAgentInternalEventsForPlainPrompt(events);
  return rendered
    ? [rendered, resolveInternalEventPromptBody(body, events, inputProvenance, true)]
        .filter(Boolean)
        .join("\n\n")
    : body;
}

export function resolveInternalEventTranscriptBody(
  body: string,
  events: AgentInternalEvent[] | undefined,
  inputProvenance?: InputProvenance,
): string {
  return resolveInternalEventPromptBody(body, events, inputProvenance) === body
    ? body
    : resolveAcpPromptBody(body, events, inputProvenance);
}
