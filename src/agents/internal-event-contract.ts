export const AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION = "task_completion" as const;

const AGENT_INTERNAL_EVENT_SOURCES = [
  "subagent",
  "cron",
  "image_generation",
  "video_generation",
  "music_generation",
] as const;

const AGENT_INTERNAL_EVENT_STATUSES = ["ok", "timeout", "error", "unknown"] as const;

const GENERATED_MEDIA_COMPLETION_SOURCES = new Set<AgentInternalEventSource>([
  "image_generation",
  "video_generation",
  "music_generation",
]);

export type AgentInternalEventSource = (typeof AGENT_INTERNAL_EVENT_SOURCES)[number];
export type AgentInternalEventStatus = (typeof AGENT_INTERNAL_EVENT_STATUSES)[number];

export function hasVisibleCompletionResult(event: { noVisibleResult?: boolean }): boolean {
  return event.noVisibleResult !== true;
}

export function hasFailedSubagentNoOutputCompletion(
  events:
    | readonly {
        type: string;
        source: AgentInternalEventSource;
        status: AgentInternalEventStatus;
        noVisibleResult?: boolean;
      }[]
    | undefined,
) {
  return (
    events?.some(
      (event) =>
        event.type === AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION &&
        event.source === "subagent" &&
        event.status !== "ok" &&
        !hasVisibleCompletionResult(event),
    ) === true
  );
}

export function hasGeneratedMediaCompletionEvent(
  events?: readonly { type: string; source: AgentInternalEventSource }[],
): boolean {
  return Boolean(
    events?.some(
      (event) =>
        event.type === AGENT_INTERNAL_EVENT_TYPE_TASK_COMPLETION &&
        GENERATED_MEDIA_COMPLETION_SOURCES.has(event.source),
    ),
  );
}
