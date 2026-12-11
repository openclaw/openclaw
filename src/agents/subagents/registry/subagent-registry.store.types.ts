import type { SessionInboxInsert } from "../../../sessions/session-inbox.kernel.js";
import type { SessionStateNotice } from "../../../sessions/session-state-events.kernel.js";
import type { SessionStateEventWrite } from "../../../sessions/session-state-events.worker-contract.js";
import type { SubagentRunSqliteRow } from "./subagent-registry.store.row.js";
import type { SubagentRunRecord } from "./subagent-registry.types.js";

export type SubagentRegistryWrite = {
  writeId: string;
  values: readonly SubagentRunSqliteRow[];
  deleteRunIds: readonly string[];
  removalReason?: string;
  terminalRows?: ReadonlyMap<string, SubagentRunRecord>;
  /** Completions this write makes owed; they commit in the same transaction as the rows. */
  inboxRows?: readonly SessionInboxInsert[];
  terminalEvents?: readonly Pick<
    SessionStateEventWrite,
    "event" | "now" | "sessionEntryCurrentSource"
  >[];
};

export type SubagentRegistryWriteReceipt = {
  writeId: string;
  notices: SessionStateNotice[];
};
