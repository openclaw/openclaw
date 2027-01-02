import type { CronRunReceiptHandle } from "../cron/store/run-receipt.types.js";

export type CronStandingGrantMintSpec = {
  agentId: string;
  cronJobId: string;
  jobConfigRevision: string;
  operationBinding: string;
  renewal?: {
    grantId: string;
    mintedByApprovalId: string;
    operationBinding: string;
    defaultAgentId?: string;
  };
};

export type CronStandingGrantUseInput = CronStandingGrantMintSpec & {
  handle: CronRunReceiptHandle;
  expectedGrant?: { grantId: string; mintedByApprovalId: string };
  nowMs?: number;
};

export type CronStandingGrantLookupInput =
  | CronStandingGrantUseInput
  | { renewGrantId: string; defaultAgentId?: string; replacementBinding?: string };

export type CronStandingGrantRecord = CronStandingGrantMintSpec & {
  grantId: string;
  mintedByApprovalId: string;
  createdAtMs: number;
  expiresAtMs: number | null;
  lastUsedAtMs: number | null;
  useCount: number;
};

export type ConsumeCronStandingGrantResult =
  | { outcome: "consumed"; grant: CronStandingGrantRecord }
  | {
      outcome:
        | "no-grant"
        | "revoked"
        | "expired"
        | "receipt-not-current"
        | "job-missing"
        | "job-revision-changed"
        | "approval-missing"
        | "approval-not-allow-always";
    };

export type CronStandingGrantListing = CronStandingGrantRecord & {
  cronJobName: string | null;
  revokedAtMs: number | null;
  revokedBy: string | null;
};

export type RevokeCronStandingGrantResult =
  | { outcome: "revoked"; grant: CronStandingGrantListing }
  | { outcome: "already-revoked" }
  | { outcome: "not-found" };
