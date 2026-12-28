import type { CronCompactJob, CronJob } from "../../api/types.ts";
import type { buildCronViewProps } from "./view-props.ts";

type CronViewProps = ReturnType<typeof buildCronViewProps>;
type OptionalViewProp =
  | "attached"
  | "connectionStatus"
  | "sessions"
  | "conversationAgentId"
  | "canLinkReport"
  | "ownerOptions"
  | "toggleSavingJobId"
  | "reads"
  | "statusError"
  | "eventSource"
  | "channelLabels"
  | "channelMeta"
  | "highlightedRunId"
  | "onRunMount"
  | "transferConflict"
  | "sharedOwnerVerificationUnavailable"
  | "onMakeStandalone"
  | "onAcceptTransfer";

export type CronProps = Omit<CronViewProps, OptionalViewProp | "gateway"> &
  Partial<Pick<CronViewProps, OptionalViewProp>> & {
    gateway: CronViewProps["gateway"] | null;
    canCreate?: boolean;
    listsJobs?: boolean;
    canManageJob?: (job: CronJob) => boolean;
    runsInProgress?: CronCompactJob[];
  };

export type CronPanelMode = "overview" | "create" | "job";

export type CronJobActionProps = Pick<
  CronProps,
  | "canManage"
  | "canCreate"
  | "busy"
  | "connected"
  | "toggleSavingJobId"
  | "onRun"
  | "onToggle"
  | "onClone"
  | "onMakeStandalone"
  | "onRemove"
>;
