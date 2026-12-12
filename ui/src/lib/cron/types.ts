import type { CronScriptOffer } from "../../../../src/cron/script-offer.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  CronJob,
  CronDeliveryStatus,
  CronJobsEnabledFilter,
  CronJobsScheduleKindFilter,
  CronJobsTriggerFilter,
  CronJobsSortBy,
  CronRunStatus,
  CronRunScope,
  CronRunLogEntry,
  CronRunsStatusValue,
  CronSortDir,
  CronStatus,
  CronPayload,
} from "../../api/types.ts";

type CronDelivery = NonNullable<CronJob["delivery"]>;
type CronFormAnnounceDelivery = Extract<CronDelivery, { mode: "announce" }>;

export type CronRunsFailure = {
  reason: "load" | "more" | "readAccess" | "accessDenied" | "automationUnavailable" | "blocked";
  detail: string;
};

export type CronFormState = {
  name: string;
  description: string;
  agentId: string;
  ownerProfileId: string;
  sessionKey: string;
  clearAgent: boolean;
  enabled: boolean;
  deleteAfterRun: boolean;
  // Process-backed schedules are read-only because the form cannot edit their commands.
  // Preserve their schedule verbatim on save instead of rebuilding it.
  scheduleKind: CronJob["schedule"]["kind"];
  eventServer: string;
  eventName: string;
  eventArguments: string;
  eventSource: string;
  scheduleAt: string;
  originalScheduleAt?: { at: string; local: string };
  everyAmount: string;
  everyUnit: "seconds" | "minutes" | "hours" | "days";
  cronExpr: string;
  cronTz: string;
  scheduleExact: boolean;
  staggerAmount: string;
  staggerUnit: "seconds" | "minutes";
  activeHoursEnabled: boolean;
  activeHoursStart: string;
  activeHoursEnd: string;
  activeHoursTimezone: string;
  idleOnly: boolean;
  payloadSkipIfScratchEmpty: boolean;
  deliveryTarget: "" | "owner";
  deliveryDirectPolicy: "" | "allow" | "block";
  triggerEnabled: boolean;
  triggerScript: string;
  triggerOnce: boolean;
  sessionTarget: "main" | "isolated" | "current" | `session:${string}`;
  wakeMode: CronJob["wakeMode"];
  // Commands and scripts are read-only. Script copies submit the saved source, not editor text.
  payloadKind: CronPayload["kind"];
  payloadLocked: boolean;
  payloadText: string;
  payloadModel: string;
  payloadThinking: string;
  payloadLightContext: boolean;
  payloadIncludeReasoning: boolean;
  deliveryMode: "" | CronDelivery["mode"];
  deliveryChannel: string;
  deliveryTo: string;
  deliveryAccountId: string;
  deliveryBestEffort: boolean;
  deliveryThreadId: CronDelivery["threadId"] | undefined;
  deliveryCompletionDestination: CronFormAnnounceDelivery["completionDestination"] | undefined;
  deliveryFailureDestination: CronDelivery["failureDestination"] | undefined;
  failureAlertMode: "inherit" | "disabled" | "custom";
  failureAlertAfter: string;
  failureAlertCooldownSeconds: string;
  failureAlertChannel: string;
  failureAlertTo: string;
  failureAlertDeliveryMode: "" | "announce" | "webhook";
  failureAlertAccountId: string;
  failureAlertThreadId: CronDelivery["threadId"] | undefined;
  timeoutSeconds: string;
};

export type CronFieldKey =
  | "recentChatSource"
  | "name"
  | "eventServer"
  | "eventName"
  | "eventArguments"
  | "scheduleAt"
  | "everyAmount"
  | "cronExpr"
  | "cronTz"
  | "staggerAmount"
  | "activeHoursStart"
  | "activeHoursEnd"
  | "activeHoursTimezone"
  | "triggerScript"
  | "payloadText"
  | "payloadModel"
  | "payloadThinking"
  | "timeoutSeconds"
  | "deliveryMode"
  | "deliveryDirectPolicy"
  | "deliveryTo"
  | "failureAlertAfter"
  | "failureAlertCooldownSeconds";

export type CronFieldErrors = Partial<Record<CronFieldKey, string>>;

export type CronJobsState<Row = CronJob> = {
  // Read admission belongs to the page; accepted mutation chains remain independent.
  canRefresh?: () => boolean;
  client: GatewayBrowserClient | null;
  connected: boolean;
  cronLoading: boolean;
  cronJobsError: string | null;
  /** A rejected inventory read, independent of the last connection advertisement. */
  cronJobsReadDenied?: boolean;
  cronJobsLoadingMore: boolean;
  cronJobsReloadPending: boolean;
  cronJobsReloadPendingTableFilters: boolean;
  cronJobs: Row[];
  cronJobsSnapshotRevision: string | null;
  cronJobsTotal: number;
  cronJobsHasMore: boolean;
  cronJobsNextOffset: number | null;
  cronJobsLimit: number;
  cronJobsQuery: string;
  cronJobsEnabledFilter: CronJobsEnabledFilter;
  cronJobsScheduleKindFilter: CronJobsScheduleKindFilter;
  cronJobsLastStatusFilter: "all" | CronRunStatus | "unknown";
  cronJobsTriggerFilter: CronJobsTriggerFilter;
  cronJobsSortBy: CronJobsSortBy;
  cronJobsSortDir: CronSortDir;
  cronAgentId: string | null;
  cronSessionFilter?: { sessionKey: string; sessionAgentId: string };
};

export type CronState<Row = CronJob> = CronJobsState<Row> & {
  // History reads follow the presented surface, independently of scheduler reads.
  canRefreshRuns?: () => boolean;
  cronStatus: CronStatus | null;
  cronScopedTotal: number | null;
  cronScopedNextWakeAtMs: number | null;
  cronStatusError: string | null;
  cronError: string | null;
  onActionError?: (message: string) => void;
  // Neutral outcome of the last action, e.g. a queued run.
  cronNotice: string | null;
  cronForm: CronFormState;
  cronFormEdited: boolean;
  // True while the create panel owns the detail pane; job selection (editing)
  // always wins over it when deriving the visible panel.
  cronCreateOpen: boolean;
  cronFieldErrors: CronFieldErrors;
  // Exact definition the editor was opened or refreshed against; cronJobs is
  // only the current filtered/paged table cache.
  cronEditingJob: CronJob | null;
  cronCloningJob: CronJob | null;
  cronRunsError: CronRunsFailure | null;
  cronRunsJobId: string | null;
  cronRunsRunId?: string | null;
  cronRunsLoadingMore: boolean;
  cronRuns: CronRunLogEntry[];
  cronRunsHasMore: boolean;
  /** The job's newest runs replayed against a script, from the same history read. */
  cronRunsScriptOffer: CronScriptOffer | null;
  cronRunsNextOffset: number | null;
  cronRunsLimit: number;
  cronRunsScope: CronRunScope;
  cronRunsStatuses: CronRunsStatusValue[];
  cronRunsDeliveryStatuses: CronDeliveryStatus[];
  cronRunsQuery: string;
  cronRunsSortDir: CronSortDir;
  // A null key is a create with no saved job id yet. Replacing the map retires old replies.
  cronMutations: Map<string | null, "command" | "toggle">;
  cronActionFeedback: Map<
    string,
    { name: string; field: "cronError" | "cronNotice"; message: string; learnMoreUrl?: string }
  >;
};
