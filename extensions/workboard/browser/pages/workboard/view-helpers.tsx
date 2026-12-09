/** @jsxImportSource @solidjs/web */
import type { CronJob } from "@openclaw/gateway-protocol";
import type { WorkboardSessionsBoardRead } from "@openclaw/workboard-contract";
import type { JSX } from "@solidjs/web";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { asDateTimestampMs } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { icons } from "../../components/icons.tsx";
import { workboardLocale } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import {
  getWorkboardState,
  workboardMutationsReady,
  type WorkboardClientContext,
} from "../../lib/workboard/runtime.ts";
import { isReservedSessionKey } from "../../lib/workboard/session-links.ts";
import type { WorkboardSessionResolution } from "../../lib/workboard/session-resolution.ts";
import { getCardSessionState } from "../../lib/workboard/session-state.ts";
import type {
  WorkboardCard,
  WorkboardEvent,
  WorkboardExecutionEngine,
  WorkboardLifecycle,
  WorkboardPriority,
  WorkboardStatus,
  WorkboardUiState,
} from "../../lib/workboard/types.ts";
import { agentDisplayName, findCardAgent, type WorkboardAgentsList } from "./agent-filter.ts";

export type BoardAutomationState = { jobId: string } & (
  | { status: "loading" }
  | { status: "loaded"; job: CronJob }
  | { status: "unavailable"; error: string }
);

export type WorkboardProps = {
  heading?: JSX.Element;
  scopeControl?: () => JSX.Element;
  revision?: number;
  pageError?: string | null;
  overlayOpen?: boolean;
  presented?: boolean;
  detailBoardAutomation?: BoardAutomationState;
  host: object;
  client: GatewayBrowserClient | null;
  /** Full Control UI host; set by the Workboard page so card details can offer voice. */
  controlUi?: ControlUiHost;
  connected: boolean;
  canWrite?: boolean;
  canGrant?: boolean;
  canModelOverride?: boolean;
  agentsList: WorkboardAgentsList | null;
  defaultAgentId?: string | null;
  sessions: ReadonlyMap<string, GatewaySessionRow>;
  sessionResolution?: WorkboardSessionResolution;
  /**
   * Dock-inclusive window for the card interaction fallback. Additive and separate from
   * `sessions`: that list feeds the attention/"Needs you" filter, so mixing dock rows
   * into it would move an unrelated read. Read only by `CardSession`, the session tab
   * and the interaction's "Open session" affordance.
   */
  interactionSessions?: readonly GatewaySessionRow[];
  scopeAgentId?: string | null;
  onClearAgentScope?: () => void;
  showAgentFilter?: boolean;
  onOpenSession: ControlUiHost["sessions"]["open"];
  onBoardFilterChange?: (boardFilter: string) => void;
  onNewBoard?: () => void;
  onRequestUpdate?: () => void;
};

export function workboardViewState(owner: () => Pick<WorkboardProps, "host" | "revision">) {
  return () => {
    const props = owner();
    void props.revision;
    return getWorkboardState(props.host);
  };
}

const eventLabelKeys: Record<WorkboardEvent["kind"], string> = {
  created: "workboard.eventCreated",
  edited: "workboard.eventEdited",
  moved: "workboard.eventMoved",
  linked: "workboard.eventLinked",
  specified: "workboard.eventSpecified",
  decomposed: "workboard.eventDecomposed",
  claimed: "workboard.eventClaimed",
  heartbeat: "workboard.eventHeartbeat",
  execution_updated: "workboard.eventExecutionUpdated",
  attempt_started: "workboard.eventAttemptStarted",
  attempt_updated: "workboard.eventAttemptUpdated",
  comment_added: "workboard.eventCommentAdded",
  link_added: "workboard.eventLinkAdded",
  unlinked: "workboard.eventUnlinked",
  proof_added: "workboard.eventProofAdded",
  artifact_added: "workboard.eventArtifactAdded",
  attachment_added: "workboard.eventAttachmentAdded",
  diagnostic: "workboard.eventDiagnostic",
  notification: "workboard.eventNotification",
  dispatch: "workboard.eventDispatch",
  orchestration: "workboard.eventOrchestration",
  protocol_violation: "workboard.eventProtocolViolation",
  archived: "workboard.eventArchived",
  unarchived: "workboard.eventUnarchived",
  stale: "workboard.eventStale",
};

type LifecycleCopy = readonly [
  labelKey: string,
  detailKey: string | undefined,
  tone: "blocked" | "done" | "idle" | "live",
];

const lifecycleCopy = {
  queued: ["sessionsView.statusQueued", undefined, "idle"],
  running: ["workboard.lifecycleRunning", "workboard.lifecycleRunningDetail", "live"],
  succeeded: ["workboard.lifecycleDone", "workboard.lifecycleDoneDetail", "done"],
  failed: ["workboard.lifecycleFailed", "workboard.lifecycleFailedDetail", "blocked"],
  timed_out: ["workboard.lifecycleTimedOut", "workboard.lifecycleFailedDetail", "blocked"],
  stopped: ["workboard.lifecycleStopped", "workboard.lifecycleStoppedDetail", "idle"],
  stale: ["workboard.lifecycleStale", "workboard.lifecycleStaleDetail", "blocked"],
  idle: ["workboard.lifecycleLinked", "workboard.lifecycleIdleDetail", "idle"],
  unknown: ["workboard.lifecycleUnknown", "workboard.lifecycleUnknownDetail", "idle"],
  unavailable: ["workboard.lifecycleUnavailable", "workboard.lifecycleUnavailableDetail", "idle"],
  ambiguous: ["workboard.lifecycleAmbiguous", "workboard.lifecycleAmbiguousDetail", "blocked"],
  unlinked: ["workboard.lifecycleUnlinked", "workboard.lifecycleUnlinkedDetail", "idle"],
} as const satisfies Record<ReturnType<typeof getCardSessionState>, LifecycleCopy>;

export const formatStatusLabel = (status: WorkboardStatus) => t(`workboard.status.${status}`);

export const formatPriorityLabel = (priority: WorkboardPriority) =>
  priority.charAt(0).toUpperCase() + priority.slice(1);

const priorityIcons = {
  low: "priorityLow",
  normal: "priorityNormal",
  high: "priorityHigh",
  urgent: "priorityUrgent",
} as const satisfies Record<WorkboardPriority, keyof typeof icons>;

export const renderPriorityIcon = (priority: WorkboardPriority) => icons[priorityIcons[priority]];

export function PriorityIcon(props: { priority: WorkboardPriority }) {
  return <>{renderPriorityIcon(props.priority)}</>;
}

function formatRefreshTime(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

let updatedTimeLocale: string | undefined;
let updatedTimeFormatter: Intl.DateTimeFormat | undefined;

export function formatUpdatedTime(value: number | undefined): string {
  const timestamp = value ? asDateTimestampMs(value) : undefined;
  if (timestamp === undefined) {
    return "";
  }
  const locale = workboardLocale();
  if (!updatedTimeFormatter || updatedTimeLocale !== locale) {
    updatedTimeLocale = locale;
    updatedTimeFormatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }
  return updatedTimeFormatter.format(timestamp);
}

export function dispatchSummaryMessage(state: WorkboardUiState) {
  const summary = state.lastDispatchSummary;
  if (!summary) {
    return "";
  }
  const total =
    summary.started +
    summary.failures +
    summary.promoted +
    summary.blocked +
    summary.reclaimed +
    summary.orchestrated;
  const message = t(total === 0 ? "workboard.dispatchSummaryEmpty" : "workboard.dispatchSummary", {
    started: String(summary.started),
    failures: String(summary.failures),
    promoted: String(summary.promoted),
    blocked: String(summary.blocked),
    reclaimed: String(summary.reclaimed),
    orchestrated: String(summary.orchestrated),
  });
  const withFailure = summary.firstFailure
    ? `${message}
${t("workboard.dispatchFirstFailure", { message: formatUiExternalText(summary.firstFailure) })}`
    : message;
  return summary.queued
    ? `${withFailure} ${t("workboard.dispatchSummaryQueued", { count: String(summary.queued) })}`
    : withFailure;
}

export function refreshStatusLabel(state: WorkboardUiState) {
  if (state.lastRefreshAt) {
    return state.lastRefreshError
      ? t("workboard.refreshError")
      : t("workboard.lastRefreshed", { time: formatRefreshTime(state.lastRefreshAt) });
  }
  return state.lastRefreshError ? t("workboard.refreshError") : "";
}

export function workboardErrorMessage(
  state: Pick<WorkboardUiState, "error" | "lastRefreshError">,
  pageError?: string | null,
) {
  return state.error ?? pageError ?? state.lastRefreshError;
}

export function canMutate(workboard: WorkboardProps): boolean {
  return workboard.canWrite !== false && workboardMutationsReady(getWorkboardState(workboard.host));
}

export function workboardMutationContext(workboard: WorkboardProps): WorkboardClientContext {
  return {
    host: workboard.host,
    client: workboard.client,
  };
}

export function formatEventLabel(event: WorkboardEvent): string {
  if (event.kind === "moved" && event.toStatus) {
    return t("workboard.eventMovedTo", { status: formatStatusLabel(event.toStatus) });
  }
  return t(eventLabelKeys[event.kind]);
}

export function matchesCardQuery(card: WorkboardCard, search: string): boolean {
  // Normalize comparison text only; card labels/notes/diagnostics are user/agent-writable
  // and may be NFD (e.g. from mobile IME), which would fail to match NFC storage text.
  const query = search.trim().toLowerCase().normalize("NFC");
  if (!query) {
    return true;
  }
  return [
    card.id,
    card.title,
    card.notes,
    card.agentId,
    card.sessionKey,
    card.execution?.engine,
    card.execution?.mode,
    card.execution?.model,
    card.execution?.sessionKey,
    card.metadata?.templateId,
    card.metadata?.automation?.tenant,
    card.metadata?.automation?.idempotencyKey,
    card.metadata?.automation?.workspace?.kind,
    card.metadata?.automation?.workspace?.path,
    card.metadata?.automation?.workspace?.branch,
    ...(card.metadata?.automation?.skills ?? []),
    ...(card.metadata?.automation?.createdCardIds ?? []),
    ...(card.metadata?.comments ?? []).map((comment) => comment.body),
    ...(card.metadata?.links ?? []).flatMap((link) => [link.title, link.url, link.targetCardId]),
    ...(card.metadata?.proof ?? []).flatMap((proof) => [
      proof.label,
      proof.command,
      proof.url,
      proof.note,
    ]),
    ...(card.metadata?.artifacts ?? []).flatMap((artifact) => [
      artifact.label,
      artifact.url,
      artifact.path,
      artifact.mimeType,
    ]),
    ...(card.metadata?.attachments ?? []).flatMap((attachment) => [
      attachment.fileName,
      attachment.mimeType,
      attachment.note,
    ]),
    ...(card.metadata?.workerLogs ?? []).map((log) => log.message),
    card.metadata?.workerProtocol?.state,
    card.metadata?.workerProtocol?.detail,
    card.metadata?.claim?.ownerId,
    ...(card.metadata?.diagnostics ?? []).flatMap((diagnostic) => [
      diagnostic.kind,
      diagnostic.severity,
      diagnostic.title,
      diagnostic.detail,
    ]),
    ...(card.metadata?.notifications ?? []).map((notification) => notification.message),
    ...card.labels,
  ]
    .filter((value): value is string => typeof value === "string")
    .some((value) => value.toLowerCase().normalize("NFC").includes(query));
}

export function workboardSessionName(
  session:
    | {
        key: string;
        label?: string;
        displayName?: string;
        derivedTitle?: string;
      }
    | null
    | undefined,
): string | undefined {
  if (!session) {
    return undefined;
  }
  for (const title of [session.label, session.displayName, session.derivedTitle]) {
    const name = title?.trim();
    if (name && name !== session.key) {
      return name;
    }
  }
  return undefined;
}

export function workboardLinkedSessionTitle(session: Parameters<typeof workboardSessionName>[0]) {
  return (
    workboardSessionName(session) ??
    t(session ? "workboard.untitledSession" : "workboard.linkedSession")
  );
}

export function isWorkboardSessionChoice(
  session: GatewaySessionRow,
  alreadyLinked: boolean,
): boolean {
  if ((!alreadyLinked && session.archived) || isReservedSessionKey(session.key)) {
    return false;
  }
  const raw = [session.key, session.label, session.displayName]
    .filter((value): value is string => typeof value === "string")
    .join(":")
    .toLowerCase();
  return !/(^|:)heartbeat(:|$)/.test(raw);
}

// The roster names sessions the operator can see; the open board names sessions it already shows.
export function workboardScopeSessionChoices(
  boardSessions: Readonly<WorkboardSessionsBoardRead["sessions"]> | undefined,
  roster: readonly GatewaySessionRow[],
) {
  const choices = new Map<string, string>();
  for (const session of boardSessions ?? []) {
    choices.set(session.key, session.label || session.derivedTitle || session.key);
  }
  for (const session of roster) {
    if (isWorkboardSessionChoice(session, false)) {
      choices.set(
        session.key,
        session.displayName || session.label || choices.get(session.key) || session.key,
      );
    }
  }
  return [...choices].map(([key, label]) => ({ key, label }));
}

export function engineBlockedByRuntime(
  props: WorkboardProps,
  card: WorkboardCard,
  engine: WorkboardExecutionEngine | null,
): string | null {
  if (!engine) {
    return null;
  }
  const agent = findCardAgent(card, props.agentsList);
  const runtime = agent?.agentRuntime?.id?.trim();
  if (!runtime) {
    return null;
  }
  const normalized = runtime.toLowerCase();
  if (normalized === "openclaw" || normalized === "pi") {
    return null;
  }
  return t("workboard.engineDisabledRuntime", {
    agent: agentDisplayName(agent, card.agentId ?? t("workboard.defaultAgent")),
    runtime,
  });
}

export function formatLifecycle(lifecycle: WorkboardLifecycle): {
  label: string;
  detail: string | undefined;
  tone: "blocked" | "done" | "idle" | "live";
} {
  const [labelKey, detailKey, tone] = lifecycleCopy[getCardSessionState(lifecycle)];
  return { label: t(labelKey), detail: detailKey === undefined ? undefined : t(detailKey), tone };
}

export function cardHasUnresolvedStartedRun(card: WorkboardCard): boolean {
  const sessionKey = card.sessionKey ?? card.execution?.sessionKey;
  const runId = card.runId ?? card.execution?.runId;
  return card.status === "running" && Boolean(sessionKey && runId);
}

/** The running indicator for the interaction fallback; identical to the lifecycle one. */
export function InteractionSpinner() {
  return <span class="session-run-spinner" aria-hidden="true" />;
}

export function renderLifecycleIcon(lifecycle: WorkboardLifecycle) {
  if (lifecycle.state === "running") {
    return <InteractionSpinner />;
  }
  const icon =
    lifecycle.state === "failed" &&
    (lifecycle.session?.status === "killed" || lifecycle.session?.abortedLastRun)
      ? icons.stop
      : lifecycle.state === "queued"
        ? icons.hourglass
        : lifecycle.state === "stale"
          ? icons.alertTriangle
          : lifecycle.state === "succeeded"
            ? icons.check
            : lifecycle.state === "idle" || lifecycle.state === "unlinked"
              ? icons.messageSquare
              : icons.alertTriangle;
  return (
    <span class="workboard-card__session-icon" aria-hidden="true">
      {icon}
    </span>
  );
}

export function LifecycleIcon(props: { lifecycle: WorkboardLifecycle }) {
  return <>{renderLifecycleIcon(props.lifecycle)}</>;
}
