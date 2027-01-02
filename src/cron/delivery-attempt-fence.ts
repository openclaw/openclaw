import type { CronStandingGrantAuthority } from "./standing-grant-authority.types.js";
import { CronRunReceiptRevisionError } from "./store/run-receipt.types.js";
import type { CronRunDiagnostics } from "./types.js";

export type CronCompletionDeliveryFence = {
  standingGrantAuthority?: CronStandingGrantAuthority;
  prepare?: () => Promise<void>;
  beforeAttempt: () => Promise<void>;
  assertCurrent: () => void;
  sendFollowUps?: (recordWarning: (warning?: CronRunDiagnostics) => void) => Promise<void>;
  recordWithheld?: (outcome: {
    runId: string;
    sessionKey?: string;
    error: string;
  }) => Promise<void>;
};
export class CronDeliveryAuthorityError extends CronRunReceiptRevisionError {
  constructor(
    receiptId: string,
    message: string,
    readonly jobId: string,
    readonly fence: CronCompletionDeliveryFence,
    reason?: CronRunReceiptRevisionError["reason"],
  ) {
    super(receiptId, message, reason);
  }
}
