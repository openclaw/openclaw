import type { CronStandingGrantAuthority } from "./standing-grant-authority.types.js";
import { CronRunReceiptRevisionError } from "./store/run-receipt.types.js";

export type CronCompletionDeliveryFence = {
  standingGrantAuthority?: CronStandingGrantAuthority;
  prepare?: () => Promise<void>;
  beforeAttempt: () => Promise<void>;
  assertCurrent: () => void;
  nextRunInMs?: () => number | undefined;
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
