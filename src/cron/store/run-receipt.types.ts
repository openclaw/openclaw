import type { CronAgentScope } from "../types-shared.js";
export type CronRunReceiptStatus =
  | "running"
  | "ok"
  | "error"
  | "skipped"
  | "interrupted"
  | "superseded";

export type CronRunReceipt = {
  receiptId: string;
  storeKey: string;
  jobId: string;
  configRevision: string;
  agentId: string;
  requestRunId?: string;
  status: CronRunReceiptStatus;
  ownerPid: number;
  ownerStartTime: number | null;
  startedAtMs: number;
  finishedAtMs: number | null;
  error?: string;
  deliveryNotStarted?: true;
};

export type CronRunReceiptHandle = Pick<
  CronRunReceipt,
  | "agentId"
  | "configRevision"
  | "jobId"
  | "ownerPid"
  | "ownerStartTime"
  | "receiptId"
  | "startedAtMs"
  | "storeKey"
>;
export type CronRunDeliveryReceipt = Pick<
  CronRunReceiptHandle,
  "receiptId" | "storeKey" | "jobId" | "startedAtMs"
> &
  Partial<Pick<CronRunReceiptHandle, "configRevision">> & {
    scheduleActivatedAtMs?: number | null;
    directDelivery?: true;
    resolvedTarget?: { requestedTo: string; canonicalTo: string };
  };
export type CronFailureAlertReceipt = {
  storeKey: string;
  jobId: string;
  runAtMs: number;
  alertAtMs: number;
  notificationId: string;
};
export type CronQueuedDeliveryReceipt = CronRunDeliveryReceipt | CronFailureAlertReceipt;
export type CronRunReceiptRecoveryCandidate = CronRunReceiptHandle;

export type CronRunReceiptCurrentReadCommand = {
  type: "cron.currentReceipt";
  handle: Pick<
    CronRunReceiptHandle,
    "receiptId" | "storeKey" | "jobId" | "agentId" | "ownerPid" | "ownerStartTime"
  >;
  includeJob: boolean;
  includeAvailability: boolean;
};

export type CronRunWindows = {
  open: Array<Pick<CronRunReceipt, "jobId" | "startedAtMs">>;
  finished: Array<{ sessionKey: string; startedAtMs: number; finishedAtMs: number }>;
};

export type CronRunWindowsReadCommand = {
  type: "cron.runWindows";
  jobIds: string[];
  sessionKeys: string[];
};

export type CronRunReceiptCurrentFacts = {
  receipt: CronRunReceiptHandle | undefined;
  job: (CronAgentScope & { hasCanonicalDeliveryMode: boolean }) | undefined;
  deletionBlocked: boolean;
};

export class CronRunReceiptRevisionError extends Error {
  constructor(
    readonly receiptId: string,
    message = "cron run configuration changed",
    readonly reason: "revision-changed" | "owner-unavailable" = "revision-changed",
  ) {
    super(message);
    this.name = "CronRunReceiptRevisionError";
  }
}
