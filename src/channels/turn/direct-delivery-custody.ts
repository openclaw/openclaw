import {
  getReplyPayloadMetadata,
  readReplyPayloadSourceOccurrence,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../../auto-reply/reply-payload.js";
import { markFailedReplySettlement } from "../../auto-reply/reply/dispatch-processed-outcome.js";
import {
  assertSessionWriterDeliveryAuthorized,
  prepareSessionWriterDeliveryAuthority,
} from "../../auto-reply/reply/session-writer-delivery-authority.js";
import { PlatformMessageNotDispatchedError } from "../../infra/outbound/deliver-types.js";
import { settlePendingFinalDelivery } from "../../infra/outbound/delivery-completion.js";
import type { ChannelDeliveryInfo } from "./types.js";

type DirectPendingFinalCustody = Pick<
  ChannelDeliveryInfo,
  "bindPendingFinalDelivery" | "onPlatformSendRejected"
> & {
  assertPlatformSendAuthorized: () => void;
  onPlatformSendDispatch: () => Promise<void>;
  release: () => void;
};

export class PendingFinalDeliveryNotOwnedError extends PlatformMessageNotDispatchedError {
  constructor(state: string) {
    super("Pending final delivery ownership changed before platform dispatch", {
      cause: new Error(`pending final delivery is ${state}`),
      retryable: false,
    });
  }
}

export const NO_PENDING_FINAL_CUSTODY: DirectPendingFinalCustody = {
  assertPlatformSendAuthorized: () => undefined,
  onPlatformSendDispatch: () => Promise.resolve(),
  release: () => undefined,
};

export function resolvePendingFinalCompletion(payload: ReplyPayload) {
  const identity = getReplyPayloadMetadata(payload)?.pendingFinalDeliveryCompletion;
  return identity ? { kind: "pending-final" as const, ...identity } : undefined;
}

export async function createDirectPendingFinalCustody(
  payload: ReplyPayload,
  fallbackStorePath?: string,
  attempt?: ChannelDeliveryInfo,
): Promise<DirectPendingFinalCustody | undefined> {
  const completion = resolvePendingFinalCompletion(payload);
  const originalAuthority = getReplyPayloadMetadata(payload)?.sessionWriterDeliveryAuthority;
  if (!completion && !originalAuthority) {
    return undefined;
  }
  const writeFailed = (error: unknown): never => {
    if (attempt) {
      markFailedReplySettlement(attempt);
    }
    throw error;
  };
  const { authority, release } = await prepareSessionWriterDeliveryAuthority(
    originalAuthority,
    fallbackStorePath,
  ).catch(writeFailed);
  const identity = completion ? (({ kind: _kind, ...value }) => value)(completion) : undefined;
  let admission: Promise<void> | undefined;
  return {
    bindPendingFinalDelivery: (nextPayload) =>
      setReplyPayloadMetadata(nextPayload, {
        ...(identity ? { pendingFinalDeliveryCompletion: identity } : {}),
        ...(authority ? { sessionWriterDeliveryAuthority: authority } : {}),
      }),
    assertPlatformSendAuthorized: () => assertSessionWriterDeliveryAuthorized(authority),
    release,
    onPlatformSendRejected: async () => {
      const admitted = await admission?.then(
        () => true,
        () => false,
      );
      if (completion && admitted) {
        await settlePendingFinalDelivery(completion, "prepared", ["unknown"]).catch(writeFailed);
        admission = undefined;
      }
    },
    onPlatformSendDispatch: async () => {
      await (admission ??= (async () => {
        if (!completion) {
          return;
        }
        const result = await settlePendingFinalDelivery(completion, "unknown", [
          "prepared",
          "queued",
        ]).catch(writeFailed);
        if (result.state !== "unknown") {
          throw new PendingFinalDeliveryNotOwnedError(result.state);
        }
      })());
      assertSessionWriterDeliveryAuthorized(authority);
    },
  };
}

export function toCoreManagedDeliveryInfo(info: ChannelDeliveryInfo, payload: ReplyPayload) {
  const blockSource = info.kind === "block" ? readReplyPayloadSourceOccurrence(payload) : undefined;
  return {
    kind: info.kind,
    ...(info.participant ? { participant: info.participant } : {}),
    ...(info.assistantMessageIndex === undefined
      ? {}
      : { assistantMessageIndex: info.assistantMessageIndex }),
    ...(blockSource ? { blockSourceRange: blockSource.sourceRange } : {}),
    ...(info.adoptProgressDraft ? { adoptProgressDraft: info.adoptProgressDraft } : {}),
  };
}
