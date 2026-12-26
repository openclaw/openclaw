import type { SessionEntry } from "../../config/sessions.js";
import type { TypingMode } from "../../config/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayContextResolver } from "../../gateway/server-methods/types.js";
import type { ReplyOperation, ReplyTurnKind } from "../../sessions/session-controller.js";
import type { SessionControllerMailboxClaim } from "../../sessions/session-controller.mailbox.js";
import type { ReplyPayload } from "../types.js";
import type { CompactionNoticePhase } from "./compaction-notice.js";
import type { InternalGetReplyOptions } from "./get-reply.types.js";
import type { InternalFollowupRun } from "./queue/types.js";
import type { createReplyTurnRotationEvidence } from "./reply-turn-rotation.js";
import type { TypingController } from "./typing.js";

export type FollowupRunnerParams = {
  resolveGatewayContext?: GatewayContextResolver;
  opts?: InternalGetReplyOptions;
  typing: TypingController;
  typingMode: TypingMode;
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  sessionKey?: string;
  storePath?: string;
  defaultModel: string;
  toolProgressDetail?: "explain" | "raw";
};

export type FollowupSessionOwner = {
  current: () => SessionEntry | undefined;
  publish(entry: SessionEntry | undefined): void;
} & ({ kind: "detached" } | { kind: "session"; key: string; storePath?: string });

export type AdmittedFollowupTurn = {
  readonly runId: string;
  queued: InternalFollowupRun;
  operation: ReplyOperation;
  config: OpenClawConfig;
  session: FollowupSessionOwner;
  sessionStore?: Record<string, SessionEntry>;
  sendPolicy: "allow" | "deny";
  preflightCompactionApplied: boolean;
  memoryFlushAttempted?: boolean;
  preflightFailurePayload?: ReplyPayload;
  preflightError?: Error;
  releaseSourceAdmission?: () => Promise<void>;
};

export type PrepareReplyAgentTurnParams<TConfigured> = {
  queued: InternalFollowupRun;
  defaults: FollowupRunnerParams;
  kind?: ReplyTurnKind;
  resetTriggered?: boolean;
  routeThreadId?: string | number;
  providedReplyOperation?: ReplyOperation;
  rotationEvidence?: ReturnType<typeof createReplyTurnRotationEvidence>;
  claimSource?: () => Promise<SessionControllerMailboxClaim | undefined>;
  onOperationOwned?: (operation: ReplyOperation) => boolean | void;
  configure?: (config: OpenClawConfig) => Promise<TConfigured> | TConfigured;
  signalRunStart?: () => Promise<void>;
  trace?: <T>(phase: string, run: () => Promise<T>) => Promise<T>;
  onCompactionNotice?: (
    phase: CompactionNoticePhase,
    text: string | undefined,
    turn: AdmittedFollowupTurn,
  ) => Promise<void>;
};

export type PreparedReplyAgentTurn<TConfigured> =
  | { kind: "admitted"; configured: TConfigured; turn: AdmittedFollowupTurn }
  | {
      kind: "skipped";
      reason: "active-run" | "aborted" | "lifecycle-invalidated" | "goal-inactive";
      operation?: ReplyOperation;
    };
