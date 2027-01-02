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
  sessionKey: string;
  standalone?: boolean;
  clearAgent: boolean;
  enabled: boolean;
  lifetime?: CronJob["lifetime"];
  deleteAfterRun: boolean;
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
  tokenBudget: string;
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
  | "tokenBudget"
  | "deliveryMode"
  | "deliveryDirectPolicy"
  | "deliveryTo"
  | "failureAlertAfter"
  | "failureAlertCooldownSeconds";

export type CronFieldErrors = Partial<Record<CronFieldKey, string>>;

export type CronJobsState<Row = CronJob> = {
  canRefresh?: () => boolean;
  client: GatewayBrowserClient | null;
  connected: boolean;
  cronLoading: boolean;
  cronJobsError: string | null;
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

export type CronDraft = { job: CronJob; form: CronFormState; conflict: string | null };

export type CronState<Row = CronJob> = CronJobsState<Row> & {
  canRefreshRuns?: () => boolean;
  canExecuteJob?: (job: CronJob) => boolean;
  ownerName?: (id: string | undefined) => string | undefined;
  cronEditingDisplayName?: boolean;
  cronStatus: CronStatus | null;
  cronScopedTotal: number | null;
  cronScopedNextWakeAtMs: number | null;
  cronStatusError: string | null;
  cronError: string | null;
  onActionError?: (message: string) => void;
  cronNotice: string | null;
  cronForm: CronFormState;
  cronFormEdited: boolean;
  cronDraftConflict: string | null;
  cronCreateOpen: boolean;
  cronFieldErrors: CronFieldErrors;
  cronEditingJob: CronJob | null;
  cronCloningJob: CronJob | null;
  cronRunsError: CronRunsFailure | null;
  cronRunsJobId: string | null;
  cronRunsRunId?: string | null;
  cronRunsLoadingMore: boolean;
  cronRuns: CronRunLogEntry[];
  cronRunsHasMore: boolean;
  cronRunsNextOffset: number | null;
  cronRunsLimit: number;
  cronRunsScope: CronRunScope;
  cronRunsStatuses: CronRunsStatusValue[];
  cronRunsDeliveryStatuses: CronDeliveryStatus[];
  cronRunsQuery: string;
  cronRunsSortDir: CronSortDir;
  cronMutations: Map<string | null, "command" | "toggle">;
  cronActionFeedback: Map<
    string,
    { name: string; field: "cronError" | "cronNotice"; message: string }
  >;
};
