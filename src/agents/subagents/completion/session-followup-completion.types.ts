import type { ReplyPayload } from "../../../auto-reply/reply-payload.js";
import type { SourceReplyDeliveryMode } from "../../../auto-reply/source-reply-delivery-mode.types.js";
import type { ChatRef } from "../../../sessions/chat-ref.js";
import type { DeliveryContext, FinalDelivery } from "../../../utils/delivery-context.types.js";
import type { AgentWaitResult } from "../../run-wait.types.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";

type FollowupDelivery = FinalDelivery | { status: "routed" };

export type FollowupReplyPart = {
  assistantMessageIndex?: number;
  text: string;
  rejectedTextDigest?: string;
  mediaUrls?: string[];
  audioAsVoice?: boolean;
  delivery?: FollowupDelivery;
};

export type FollowupStreamedPart = {
  sourceText: string | { length: number; digest: string };
  approvedText?: string;
  sourceMediaUrls?: string[];
  audioAsVoice?: boolean;
  assistantMessageIndex?: number;
  assistantMessageStartIndex?: number;
  mediaUrls: string[];
  delivery?: FollowupDelivery;
};

export type FollowupReply = AgentWaitResult & {
  replyText?: string;
  preparedReply?: {
    chat: ChatRef;
    sessionId: string;
    lifecycleRevision?: string;
    payloads: ReplyPayload[];
  };
  finalParts?: readonly FollowupReplyPart[];
  streamedParts?: readonly FollowupStreamedPart[];
};
export type FollowupExecWake = {
  readonly withholdAnswer: boolean;
  ready: Promise<void>;
  start(
    runId: string,
    origin?: DeliveryContext,
  ): ((reply: FollowupReply) => Promise<void>) | undefined;
  release: () => void;
};
type FollowupCustody = {
  assertCurrent(): void;
  signal: AbortSignal;
  release(): void;
};
type RequesterCustody = FollowupCustody & {
  run<T>(work: () => T): T;
  runWithRequester<T>(work: () => Promise<T>): Promise<T>;
};
export type FollowupRequesterAuthority = {
  bind(params: { entry: SubagentRunRecord; runs: ReadonlyMap<string, SubagentRunRecord> }): void;
  release(): void;
  run<T>(runId: string, run: () => Promise<T>): Promise<T>;
};
export type FollowupRequest = {
  selfOrigin?: DeliveryContext;
  runId: string;
  requesterSessionKey: string;
  requesterSessionId: string;
  requesterAgentId: string;
  targetSessionKey: string;
  targetAgentId: string;
  custody: RequesterCustody;
  requesterAuthority?: FollowupRequesterAuthority | undefined;
  completion?: FollowupCompletionOwner<FollowupRequest>;
};
export type FollowupCompletionRequest = Pick<
  FollowupRequest,
  "runId" | "targetSessionKey" | "selfOrigin"
> & {
  targetAgentId?: string;
  custody: FollowupCustody & Partial<Pick<RequesterCustody, "run">>;
  getSourceReplyDeliveryMode?: () => SourceReplyDeliveryMode;
};
export type FollowupCohort = { entries: readonly SubagentRunRecord[]; generation: number };
export type FollowupSuccessor = {
  owner: FollowupCompletionOwner;
  cohort: FollowupCohort;
  runId: string;
  assertCurrent(): void;
};

export type FollowupSettlement = { kind: "yielded" } | { kind: "terminal"; reply: FollowupReply };
export interface FollowupCompletionOwner<
  Request extends FollowupCompletionRequest = FollowupCompletionRequest,
> {
  readonly request: Request;
  readonly signal: AbortSignal;
  readonly accepted: boolean;
  assertCurrent(): void;
  markAccepted(runId: string): void;
  finishExecution(runId: string): void;
  ownsExecution(runId: string): boolean;
  assertExecutionCurrent(runId: string): void;
  promoteYield(runId: string, entries: readonly SubagentRunRecord[], generation: number): void;
  successor(
    entries: readonly SubagentRunRecord[],
    runId: string,
    assertCurrent: () => void,
  ): FollowupSuccessor;
  prepareSuccessor(successor: FollowupSuccessor): Promise<void>;
  adopt(successor: FollowupSuccessor): void;
  settle(
    runId: string,
    reply: FollowupReply,
    assertCurrent?: () => void,
  ): Promise<FollowupSettlement>;
  take(timeoutMs?: number): Promise<FollowupReply | undefined>;
  replaceCohortEntry(previous: SubagentRunRecord, next: SubagentRunRecord): void;
  close(error?: unknown): void;
}
