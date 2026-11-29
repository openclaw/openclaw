/**
 * This module owns the provider-facing control tool, conservative intent
 * classifier, and user-visible status/queue/cancel messages used by Talk.
 */
import { asNonArrayRecord, asRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { isStringOption, readTrimmedStringAlias } from "../utils/string-readers.js";
import type { RealtimeVoiceTool } from "./provider-types.js";
import type { TalkEvent } from "./talk-events.js";

const REALTIME_VOICE_AGENT_CONTROL_MODES = ["status", "steer", "cancel", "followup"] as const;

export type RealtimeVoiceAgentControlMode = (typeof REALTIME_VOICE_AGENT_CONTROL_MODES)[number];

/**
 * `cancelled_by_user`: the user stopped the work; the model must not retry unasked.
 * `cancelled`: OpenClaw itself cancelled the consult (for example a superseded Discord turn).
 */
export type RealtimeVoiceAgentControlProviderResult = {
  status: "cancelled_by_user" | "cancelled";
  message: string;
};

/** Stable provider-facing tool name for active-run voice control. */
export const REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME = "openclaw_agent_control";

/** Shown when a runtime accepted steered input but did not confirm it reached the transcript. */
export const AGENT_INPUT_UNCONFIRMED_MESSAGE =
  "OpenClaw could not confirm that input. It was not sent again; check the conversation before retrying.";

export const REALTIME_VOICE_AGENT_CONTROL_TOOL: RealtimeVoiceTool = {
  type: "function",
  name: REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
  description:
    "Control an active OpenClaw tool-backed voice run. Use this when the caller asks in any language for status/progress, cancellation, a redirect/change to the active work, or a follow-up after the current work. Do not use this for ordinary greetings or chatter unless the caller is asking about the active work.",
  parameters: {
    type: "object",
    properties: {
      text: {
        type: "string",
        description: "The caller's exact spoken request or a concise semantic equivalent.",
      },
      mode: {
        type: "string",
        enum: REALTIME_VOICE_AGENT_CONTROL_MODES,
        description:
          "status for progress questions, cancel for stop/abort, steer for changing the current work, followup for work to do after the current result.",
      },
    },
    required: ["text", "mode"],
  },
};

type RealtimeVoiceAgentControlIntent = {
  mode: RealtimeVoiceAgentControlMode;
  shouldAutoControl: boolean;
};

/** Snapshot of active work used when recent Talk events cannot describe status. */
export type RealtimeVoiceAgentRunActivity = {
  activeWorkKind?: "tool_call" | "model_call" | "embedded_run";
  hasActiveEmbeddedRun?: boolean;
  activeToolName?: string;
  activeToolCallId?: string;
  activeToolAgeMs?: number;
  lastProgressAgeMs?: number;
  lastProgressReason?: string;
};

export type RealtimeVoiceAgentControlResult = {
  ok: boolean;
  mode: RealtimeVoiceAgentControlMode;
  sessionKey: string;
  sessionId?: string;
  active: boolean;
  queued?: boolean;
  aborted?: boolean;
  target?: "embedded_run" | "reply_run";
  reason?: string;
  message: string;
  speak: boolean;
  show: boolean;
  suppress: boolean;
  providerResult?: RealtimeVoiceAgentControlProviderResult;
  enqueuedAtMs?: number;
  deliveredAtMs?: number;
};

function normalizeRealtimeVoiceAgentControlMode(
  value: unknown,
): RealtimeVoiceAgentControlMode | undefined {
  const normalized = normalizeOptionalLowercaseString(value);
  return isStringOption(normalized, REALTIME_VOICE_AGENT_CONTROL_MODES) ? normalized : undefined;
}

const CANCEL_CONTROL_PATTERNS = [
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:please\s+)?(?:cancel|cancle|abort)(?:\s+(?:that|this|it|the\s+(?:check|run|task|work)))?(?:\s*[.!?])?$/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:please\s+)?(?:never mind|nevermind|forget it|kill it|end that)(?:\s*[.!?])?$/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:please\s+)?stop(?:\s+(?:that|this|it|the\s+(?:check|run|task|work)))?(?:\s*[.!?])?$/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:can|could|would)\s+you\s+(?:please\s+)?(?:cancel|cancle|stop|abort)(?:\s+(?:that|this|it|the\s+(?:check|run|task|work)))?(?:\s*[.!?])?$/,
  /^(?:(?:ok|okay|alright|all right|actually)[,\s]+)?(?:can|could|would)\s+(?:we|you)\s+(?:just\s+)?(?:cancel|cancle|stop|abort)(?:\s+(?:that|this|it|the\s+(?:check|run|task|work)))?(?:\s*[.!?])?$/,
  /\b(?:cancel|cancle|stop|abort)\s+(?:that|this|it|the\s+(?:check|run|task|work))\b/,
] as const;

const STATUS_CONTROL_PATTERNS = [
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:status|progress|update)(?:\s*[.!?])?$/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:give me|what'?s|any)\s+(?:an?\s+)?update(?:\s*[.!?])?$/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(where are we|what'?s happening|what (?:are you|is it) doing|what'?s it doing|how (?:is|are) (?:it|you|that|this) going|how'?s it going|are you still working|is it done|did it finish)(\b|[.!?])/,
] as const;

const FOLLOWUP_CONTROL_PATTERNS = [
  /^(after that|when you'?re done|when it'?s done|next|then|also|one more thing|follow up)(\b|[,.!?])/,
] as const;

const STEER_CONTROL_PATTERNS = [
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:please\s+)?update\s+\S/,
  /^(?:actually|instead|change|switch|focus|use|try|prefer|make|do|check|look at|go with|redirect|steer|tell it to)\b/,
  /^(?:can|could|would)\s+you\s+(?:actually\s+)?(?:change|switch|focus|use|try|prefer|make|do|check|look at|go with|redirect|steer)\b/,
  /\b(?:instead|not that|rather than|change that|switch to|focus on|use the|try the|go with|tell it to)\b/,
] as const;

const STOP_REDIRECT_CONTROL_PATTERNS = [
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:please\s+)?stop\s+(?:using|doing|checking|looking at|focusing on|trying)\b/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:can|could|would)\s+(?:you|we)\s+(?:please\s+)?stop\s+(?:using|doing|checking|looking at|focusing on|trying)\b/,
  /^(?:(?:ok|okay|alright|all right)[,\s]+)?(?:please\s+)?stop\s+(?:that|this|it|the\s+(?:check|run|task|work))\s+from\b/,
] as const;

function hasNegatedCancelIntent(text: string): boolean {
  return (
    /\b(?:don'?t|do\s+not|not|never)\s+(?:please\s+)?(?:cancel|cancle|stop|abort|kill|end)\b/.test(
      text,
    ) || /\bstop\s+(?:it|that|this)\s+from\b/.test(text)
  );
}

const CONTROL_INTENT_RULES = [
  ["steer", STOP_REDIRECT_CONTROL_PATTERNS],
  ["cancel", CANCEL_CONTROL_PATTERNS],
  ["status", STATUS_CONTROL_PATTERNS],
  ["followup", FOLLOWUP_CONTROL_PATTERNS],
  ["steer", STEER_CONTROL_PATTERNS],
] as const;

/** Classify raw spoken control text with conservative auto-control gating. */
export function resolveRealtimeVoiceAgentControlIntent(params: {
  text: string;
  mode?: unknown;
}): RealtimeVoiceAgentControlIntent {
  const explicitMode = normalizeRealtimeVoiceAgentControlMode(params.mode);
  if (explicitMode) {
    return {
      mode: explicitMode,
      shouldAutoControl: true,
    };
  }

  const normalized = params.text.trim().toLowerCase();
  // "Stop using X" redirects the active work; it must not be treated as an
  // abort of the whole run just because it starts with "stop".
  for (const [mode, patterns] of CONTROL_INTENT_RULES) {
    if (
      (mode !== "cancel" || !hasNegatedCancelIntent(normalized)) &&
      patterns.some((pattern) => pattern.test(normalized))
    ) {
      return {
        mode,
        shouldAutoControl: true,
      };
    }
  }
  return {
    mode: "status",
    shouldAutoControl: false,
  };
}

/** Return the best control mode for a spoken utterance, even if auto-routing is unsafe. */
export function classifyRealtimeVoiceAgentControlText(text: string): RealtimeVoiceAgentControlMode {
  return resolveRealtimeVoiceAgentControlIntent({ text }).mode;
}

/** Whether a spoken utterance is safe to route automatically to the control tool. */
export function shouldAutoControlRealtimeVoiceAgentText(text: string): boolean {
  return resolveRealtimeVoiceAgentControlIntent({ text }).shouldAutoControl;
}

/** Parse provider-owned control tool args from JSON strings or object payloads. */
export function parseRealtimeVoiceAgentControlToolArgs(args: unknown): {
  text: string;
  mode: RealtimeVoiceAgentControlMode;
} {
  let parsed = args;
  if (typeof args === "string") {
    const trimmed = args.trim();
    try {
      parsed = trimmed ? JSON.parse(trimmed) : {};
    } catch {
      parsed = { text: trimmed };
    }
  }
  const record = asNonArrayRecord(parsed);
  const text = readTrimmedStringAlias(record, ["text", "message", "request", "query"]);
  if (!text) {
    throw new Error("text required");
  }
  const mode =
    normalizeRealtimeVoiceAgentControlMode(record.mode) ??
    resolveRealtimeVoiceAgentControlIntent({ text }).mode;
  return { text, mode };
}

/** Fixed user-visible failure; private execution/readiness errors stay in host diagnostics. */
export const REALTIME_VOICE_AGENT_CONTROL_FAILURE_MESSAGE =
  "OpenClaw could not process that voice control. Please try again.";

/** Build the system-style instruction that forces exact spoken status output. */
export function buildRealtimeVoiceAgentControlSpeechMessage(text: string): string {
  return [
    "Internal OpenClaw voice control result.",
    "Do not delegate this message or call any tools.",
    "Speak this exact OpenClaw status to the voice call, without adding, removing, or rephrasing words.",
    `Status: ${JSON.stringify(text)}`,
  ].join("\n");
}

/** Provider result payload used when the control tool cancels active work. */
export function buildRealtimeVoiceAgentCancelProviderResult(
  message?: string,
  userStopped = false,
): RealtimeVoiceAgentControlProviderResult {
  return {
    status: userStopped ? "cancelled_by_user" : "cancelled",
    message:
      message ??
      (userStopped
        ? "The user stopped this task. Do not retry unless the user asks again."
        : "Cancelled the active OpenClaw run."),
  };
}

/** Wrap follow-up text so an active run treats it as deferred context. */
export function buildRealtimeVoiceAgentFollowupSteeringText(text: string): string {
  return [
    "Spoken follow-up for the current voice call.",
    "If you are mid-task, incorporate this after the current step or result unless it directly changes the current task.",
    "",
    text,
  ].join("\n");
}

/** User-facing message for queue failures while steering or adding follow-up work. */
export function formatRealtimeVoiceAgentQueueRejection(
  mode: RealtimeVoiceAgentControlMode,
  reason: string,
): string {
  if (reason === "guarded_injection_unsupported") {
    return "This agent runtime cannot safely accept scoped voice steering. Check status, cancel the run, or start a new explicit request. Update the runtime when guarded injection is supported.";
  }
  if (reason === "tool_authority_mismatch") {
    return "This agent runtime cannot safely accept scoped voice steering. Check status, cancel the run, or start a new explicit request.";
  }
  if (reason === "compacting") {
    return "OpenClaw is compacting the active run and cannot accept voice steering yet.";
  }
  if (reason === "injection_unavailable" || reason === "not_streaming") {
    return "OpenClaw has an active run, but it is not currently accepting steering.";
  }
  return mode === "followup"
    ? "OpenClaw could not queue that follow-up."
    : "OpenClaw could not steer the active run.";
}

/** Format a concise spoken status for the active or most recent voice run. */
export function formatRealtimeVoiceAgentStatus(params: {
  active: boolean;
  recentEvents?: readonly TalkEvent[];
  activity?: RealtimeVoiceAgentRunActivity;
}): string {
  const recent = params.recentEvents ?? [];
  if (!params.active) {
    const turnEnded = recent.findLast((event) => event.type === "turn.ended");
    return turnEnded
      ? "OpenClaw finished the last voice request."
      : "I'm not working on an active request right now.";
  }

  const toolEvent = recent.findLast(
    (event) =>
      event.type.startsWith("tool.") &&
      normalizeOptionalString(asRecord(event.payload).name) !==
        REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME,
  );
  if (toolEvent) {
    const payload = asRecord(toolEvent.payload);
    const name = normalizeOptionalString(payload.name);
    const phase = normalizeOptionalString(payload.phase);
    if (toolEvent.type === "tool.call") {
      return name ? `OpenClaw is starting ${name}.` : "OpenClaw is starting a tool.";
    }
    if (toolEvent.type === "tool.result") {
      return name
        ? `OpenClaw finished ${name} and is continuing.`
        : "OpenClaw finished a tool and is continuing.";
    }
    if (toolEvent.type === "tool.progress") {
      return name
        ? `OpenClaw is working in ${name}${phase ? ` (${phase})` : ""}.`
        : "OpenClaw is still working.";
    }
  }

  if (params.activity?.activeToolName) {
    return `OpenClaw is running ${params.activity.activeToolName}.`;
  }
  if (params.activity?.activeWorkKind === "model_call") {
    return "OpenClaw is waiting on the model.";
  }
  return "OpenClaw is working on the current voice request.";
}
