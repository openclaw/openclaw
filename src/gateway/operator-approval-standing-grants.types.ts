import type { CronRunReceiptHandle } from "../cron/store/run-receipt.types.js";

type CronStandingGrantKey = {
  agentId: string;
  cronJobId: string;
  jobConfigRevision: string;
  operationBinding: string;
};

export type CronStandingGrantMintSpec = CronStandingGrantKey & {
  legacyScratchEnvHash?: string;
};

export type CronStandingGrantLookupInput = CronStandingGrantKey & {
  handle: CronRunReceiptHandle;
  legacyLoginBindings?: readonly string[];
  expectedGrant?: { grantId: string; mintedByApprovalId: string };
  nowMs?: number;
};

export type CronStandingGrantRecord = CronStandingGrantKey & {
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
