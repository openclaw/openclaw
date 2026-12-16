import type { SessionEntriesCurrentCheck } from "../../config/sessions/session-entry-current.types.js";

export type GatewayToolCallerReceiptAdmission = {
  prepare(): Promise<{
    current: SessionEntriesCurrentCheck;
    isCurrent(): boolean;
  }>;
};
