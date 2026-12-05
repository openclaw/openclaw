import type { OpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.types.js";
import type { ChannelIngressQueueClaim } from "./ingress-queue.types.js";

type IssuedClaim = {
  context: OpenClawStateWorkerContext;
  channel: string;
  accountId: string;
  claim: { id: string; token: string };
  assertQueueCurrent: () => void;
};

type DrainParticipant = {
  assertPending: () => void;
  transferred: () => void;
};

export type IngressReplyHandoff = {
  claim: IssuedClaim["claim"];
  assertCurrent: () => void;
  transferred: () => void;
};

// Only the native queue issues transferable claims. A plugin-supplied queue, a
// copied claim, or a reconstructed signal has no binding in the delivery owner.
const issued = new WeakMap<object, IssuedClaim>();
const active = new WeakMap<AbortSignal, IssuedClaim & DrainParticipant>();

export function bindNativeIngressClaim<T extends ChannelIngressQueueClaim<unknown> | null>(
  claim: T,
  context: OpenClawStateWorkerContext,
  assertCurrent: (context: OpenClawStateWorkerContext) => void,
): T {
  if (claim?.channelId === "telegram") {
    issued.set(claim, {
      context,
      channel: claim.channelId,
      accountId: claim.accountId,
      claim: { id: claim.id, token: claim.claim.token },
      assertQueueCurrent: () => assertCurrent(context),
    });
  }
  return claim;
}

export function bindIngressReplyHandoff(
  claim: object,
  signal: AbortSignal,
  lifecycle: DrainParticipant,
): void {
  const source = issued.get(claim);
  if (source) {
    issued.delete(claim);
    active.set(signal, { ...source, ...lifecycle });
  }
}

export function resolveIngressReplyHandoff(
  signal: AbortSignal,
  channel: string,
  accountId: string | undefined,
  context: OpenClawStateWorkerContext | undefined,
  abortSignal?: AbortSignal,
): IngressReplyHandoff | undefined {
  const source = active.get(signal);
  // A captured physical DB generation, not an ambient state dir or a caller's queue name.
  return source &&
    context &&
    source.channel === channel &&
    source.accountId === accountId &&
    (source.context.assertPublicationCurrent ?? source.context.admission.assertCurrent) ===
      (context.assertPublicationCurrent ?? context.admission.assertCurrent) &&
    source.context.maintenanceScope === context.maintenanceScope &&
    source.context.databaseEngineSelection === context.databaseEngineSelection &&
    source.context.existingSchemaPath === context.existingSchemaPath
    ? {
        claim: source.claim,
        assertCurrent: () => {
          abortSignal?.throwIfAborted();
          source.assertPending();
          source.assertQueueCurrent();
        },
        transferred: source.transferred,
      }
    : undefined;
}
