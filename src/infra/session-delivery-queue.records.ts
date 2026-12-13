import type { ReplyMediaAttachment } from "../auto-reply/reply-payload.js";
import type { SourceReplyDeliveryMode } from "../auto-reply/source-reply-delivery-mode.types.js";
import type { ChatType } from "../channels/chat-type.js";
import type { InputProvenance } from "../sessions/input-provenance.js";
import type { DeliveryContext } from "../utils/delivery-context.types.js";
import { sha256Hex } from "./crypto-digest.js";
import type { DeliveryQueueCompletionRetention } from "./delivery-queue-sqlite.types.js";
import { generateSecureUuid } from "./secure-random.js";

export const SESSION_DELIVERY_QUEUE_NAME = "session";

type SessionDeliveryOwnerReference = {
  kind: "subagent_completion";
  runId: string;
  taskId: string;
  generation: number;
  deadlineAt: number;
};

type SessionDeliveryContext = Pick<DeliveryContext, "channel" | "to" | "accountId" | "threadId">;

type SessionDeliveryRetryPolicy = {
  maxRetries?: number;
  completionRetention?: DeliveryQueueCompletionRetention;
};

export type SessionDeliveryRoute = {
  channel: string;
  to: string;
  accountId?: string;
  replyToId?: string;
  threadId?: string;
  chatType: ChatType;
};

export type SessionDeliverySettledOutcome = "recovered" | "moved-to-failed";

export type SessionDeliveryRequesterBinding = Readonly<{
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId: string;
  lifecycleRevision: string | null;
}>;

type ProducedSessionDeliveryPayload = {
  sessionKey: string;
  message?: string;
  messageId: string;
  expectedSessionId?: string;
  requesterBinding?: SessionDeliveryRequesterBinding;
  route?: SessionDeliveryRoute;
  deliveryContext?: SessionDeliveryContext;
  inputProvenance?: InputProvenance;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  expectedMediaUrls?: string[];
  expectedMediaAttachments?: Record<string, ReplyMediaAttachment>;
  preparedMediaBlocks?: Record<string, Array<Record<string, unknown>>>;
  suppressTextDelivery?: true;
  idempotencyKey?: string;
  owner?: SessionDeliveryOwnerReference;
} & SessionDeliveryRetryPolicy;

export type QueuedSessionDeliveryPayload =
  | ({
      kind: "systemEvent";
      sessionKey: string;
      agentId?: string;
      text: string;
      deliveryContext?: SessionDeliveryContext;
      idempotencyKey?: string;
    } & SessionDeliveryRetryPolicy)
  | ({ kind: "agentTurn"; reviewedTaskId?: string } & ProducedSessionDeliveryPayload)
  | ({
      kind: "mediaCandidate";
      taskId: string;
      disposition: "review_pending" | "superseded";
      inspectionContext?: string;
    } & ProducedSessionDeliveryPayload);

export type SessionDeliveryCandidateMedia = {
  expectedMediaUrls: string[];
  expectedMediaAttachments?: Extract<
    QueuedSessionDeliveryPayload,
    { kind: "agentTurn" }
  >["expectedMediaAttachments"];
};

export type QueuedSessionDelivery = QueuedSessionDeliveryPayload & {
  id: string;
  enqueuedAt: number;
  agentRunAttempt?: number;
  retryCount: number;
  lastAttemptAt?: number;
  lastError?: string;
  deliveryStartedAt?: number;
  acknowledgedAt?: number;
  settlementOutcome?: SessionDeliverySettledOutcome;
  availableAt?: number;
  retainOnFailure?: true;
};

export function isProducedSessionDelivery(entry: QueuedSessionDelivery): boolean {
  return entry.kind === "agentTurn" && (entry.expectedMediaUrls?.length ?? 0) > 0;
}

export function prepareClaimedSessionDelivery(
  params: QueuedSessionDeliveryPayload,
  initialAttemptLeaseMs: number,
  now = Date.now(),
): QueuedSessionDelivery {
  return {
    ...params,
    retainOnFailure: true,
    id: buildEntryId(params.idempotencyKey),
    enqueuedAt: now,
    retryCount: 0,
    availableAt: now + Math.max(0, initialAttemptLeaseMs),
  };
}

export class SessionDeliveryDeferredError extends Error {
  override name = "SessionDeliveryDeferredError";
}

export class SessionDeliveryRetryChargedError extends Error {
  override name = "SessionDeliveryRetryChargedError";
}

export class SessionDeliveryAttemptStartError extends Error {
  override name = "SessionDeliveryAttemptStartError";
}

export class SessionDeliverySafeRetryError extends Error {
  override name = "SessionDeliverySafeRetryError";
}

export class SessionDeliveryDeadLetteredError extends Error {
  override name = "SessionDeliveryDeadLetteredError";
}

function buildEntryId(idempotencyKey?: string): string {
  if (!idempotencyKey) {
    return generateSecureUuid();
  }
  return sha256Hex(idempotencyKey);
}

export class SessionDeliveryAcknowledgementFinalizeError extends Error {
  constructor(id: string, options?: ErrorOptions) {
    super(`Session delivery ${id} still needs settlement finalization`, options);
    this.name = "SessionDeliveryAcknowledgementFinalizeError";
  }
}
