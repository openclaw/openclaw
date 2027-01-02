import type {
  SessionContext as CoreSessionContext,
  SessionTreeEntry,
} from "../../../packages/agent-core/src/harness/types.js";
import type { SessionIdleSummary } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";

export interface SessionHeader {
  type: "session";
  version?: number;
  id: string;
  timestamp: string;
  cwd: string;
  parentSession?: string;
  inheritedThrough?: string[];
}

export interface NewSessionOptions {
  id?: string;
  parentSession?: string;
}

export interface SessionEntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
  appendMode?: "side";
}

type CoreSessionEntry<Type extends SessionTreeEntry["type"]> = Extract<
  SessionTreeEntry,
  { type: Type }
>;

export interface SessionMessageEntry extends CoreSessionEntry<"message"> {
  supersedesEntryId?: string;
}

export interface ThinkingLevelChangeEntry extends CoreSessionEntry<"thinking_level_change"> {}

export interface ModelChangeEntry extends CoreSessionEntry<"model_change"> {}

export interface CompactionEntry<T = unknown> extends Omit<
  CoreSessionEntry<"compaction">,
  "details"
> {
  /** `idle`: a summary prepared while the session was idle, applied on return. */
  __openclaw?: { runId?: string; itemId?: string; idle?: true };
  tokensAfter?: number;
  details?: T;
}

export type ResetReason = CoreSessionEntry<"reset">["reason"];

export interface ResetEntry extends CoreSessionEntry<"reset"> {}

export interface BranchSummaryEntry<T = unknown> extends Omit<
  CoreSessionEntry<"branch_summary">,
  "details"
> {
  details?: T;
}

export interface CustomEntry<T = unknown> extends Omit<CoreSessionEntry<"custom">, "data"> {
  data?: T;
}

export interface LabelEntry extends CoreSessionEntry<"label"> {}

export interface SessionInfoEntry extends CoreSessionEntry<"session_info"> {}

export interface CustomMessageEntry<T = unknown> extends Omit<
  CoreSessionEntry<"custom_message">,
  "details"
> {
  details?: T;
}

export type SessionEntry =
  | SessionMessageEntry
  | ThinkingLevelChangeEntry
  | ModelChangeEntry
  | CompactionEntry
  | ResetEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | LabelEntry
  | SessionInfoEntry;

export type FileEntry = SessionHeader | SessionEntry;

export type AppendPersistenceOptions = {
  appendIntent?: "active-branch";
  beforeFreshMessageCommit?: () => void;
  config?: OpenClawConfig;
  idempotencyLookup?: "scan" | "scan-assistant" | "caller-checked";
  invalidateSerializedPrefixCache?: boolean;
  idleSummary?: SessionIdleSummary;
  /** Custom rows that belong in front of this message. One write stores them and the message. */
  leading?: readonly Pick<CustomEntry, "customType" | "data">[];
};

export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
  label?: string;
  labelTimestamp?: string;
}

export interface SessionContext extends CoreSessionContext {}

export type PreservedOpaqueFileEntry = {
  index: number;
  record: unknown;
};

export type SessionLeafControl = Extract<SessionTreeEntry, { type: "leaf" }>;
