import type { CronRunLogEntry as CronRunLogWireEntry } from "../../packages/gateway-protocol/src/schema/cron.types.js";
import type { NormalizeReplySkipReason } from "../auto-reply/reply/normalize-reply-skip-reason.js";

export type CronRunLogEntry = Omit<CronRunLogWireEntry, "deliverySuppressionReason"> & {
  deliverySuppressionReason?: NormalizeReplySkipReason;
};
