import type { RequesterOrigin } from "../../agents/requester-origin.js";
import type { QueuedOperatorRecoverySource } from "../../gateway/operator-run-recovery-source.codec.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import type { SessionPendingInputOwner } from "./session-pending-input-owner.types.js";
import type { SessionPendingInputReceipt } from "./session-pending-input-receipt.types.js";

type ReceiptOwner = {
  owner: SessionPendingInputOwner;
  assertCurrent: () => void;
  runWithPersistence: <T>(persist: () => T) => T;
};

const receiptOwners = new WeakMap<SessionPendingInputReceipt, ReceiptOwner>();
const requesterInputClaims = new WeakSet<object>();

/** The pending-input issuer registers its exact receipt and existing lifetime operations. */
export function registerSessionPendingInputReceiptOwner(
  receipt: SessionPendingInputReceipt,
  owner: ReceiptOwner,
): void {
  receiptOwners.set(receipt, owner);
}

export function readSessionPendingInputReceiptOwner(
  receipt: SessionPendingInputReceipt,
): SessionPendingInputOwner | undefined {
  return receiptOwners.get(receipt)?.owner;
}

/** A borrow of the exact host-owned input, not a serializable execution grant. */
export type HostAcceptedRequesterInput = Readonly<{
  agentId?: string;
  sessionKey: string;
  sessionId: string;
  inputId: string;
  requesterOrigin?: RequesterOrigin;
  recoverySource?: QueuedOperatorRecoverySource;
  assertCurrent: () => void;
}>;

export function assertHostAcceptedRequesterInput(input: HostAcceptedRequesterInput): void {
  if (!requesterInputClaims.has(input)) {
    throw new SessionPendingInputCustodyError("Requester input claim is not host-issued");
  }
  input.assertCurrent();
}

export async function withAcceptedRequesterInput<T>(
  receipt: SessionPendingInputReceipt,
  consume: (input: HostAcceptedRequesterInput) => Promise<T>,
): Promise<T> {
  const registered = receiptOwners.get(receipt);
  if (!registered) {
    throw new SessionPendingInputCustodyError("Requester input requires its original host owner");
  }
  const { owner, assertCurrent, runWithPersistence } = registered;
  assertCurrent();
  const input: HostAcceptedRequesterInput = Object.freeze({
    agentId: owner.agentId,
    sessionKey: owner.sessionKey,
    sessionId: owner.sessionId,
    inputId: owner.transcriptInputId,
    requesterOrigin: owner.requesterOrigin,
    recoverySource: owner.recoverySource,
    assertCurrent,
  });
  requesterInputClaims.add(input);
  try {
    return await runWithPersistence(() => consume(input));
  } finally {
    requesterInputClaims.delete(input);
  }
}
