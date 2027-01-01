import { throwIfSettledRejected } from "../../infra/error-graph-internal.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import type { SessionPendingInputOwner } from "./session-pending-input-owner.types.js";
import type { SessionPendingInputReceipt } from "./session-pending-input-receipt.types.js";
import { parseSessionPendingInputMessage } from "./session-pending-input-value.js";
import type {
  SessionPendingInputWorkerFacts,
  SessionPendingInputWorkerReceipt,
} from "./session-pending-input.types.js";
import type { PreparedSessionMentionInvitation } from "./session-sharing-authority.types.js";

export function bindPendingInputMentionInvitation(
  owner: SessionPendingInputOwner | undefined,
  prepare: (message: PersistedUserTurnMessage) => PreparedSessionMentionInvitation | undefined,
): void {
  if (!owner || owner.consumed || owner.mentionInvitation) {
    return;
  }
  const prepared = prepare(parseSessionPendingInputMessage(owner.messageJson));
  if (prepared) {
    owner.mentionInvitation = structuredClone(prepared.invitation);
    owner.assertMentionInvitationCurrent = prepared.assertCurrent;
  }
}

export function hydratePendingInputWorkerOwner(
  facts: SessionPendingInputWorkerFacts,
  assertCurrent: () => void,
): SessionPendingInputOwner {
  const hydrate = (current: SessionPendingInputWorkerFacts): SessionPendingInputOwner => ({
    ...current,
    workerDatabasePath: current.databasePath,
    sources: current.sources?.map(hydrate),
    assertCurrent,
    assertReadCurrent: assertCurrent,
    finish: () => {
      throw new Error("Worker custody cannot finish its host owner");
    },
    release: () => {
      throw new Error("Worker custody cannot release its host owner");
    },
    relinquish: () => {
      throw new Error("Worker custody cannot relinquish its host owner");
    },
  });
  return hydrate(facts);
}

export function copySessionPendingInputWorkerFacts(
  owner: SessionPendingInputOwner,
): SessionPendingInputWorkerFacts {
  return {
    agentId: owner.agentId,
    databaseAgentId: owner.databaseAgentId,
    inputId: owner.inputId,
    transcriptInputId: owner.transcriptInputId,
    sessionId: owner.sessionId,
    sessionKey: owner.sessionKey,
    databasePath: owner.workerDatabasePath,
    idempotencyKey: owner.idempotencyKey,
    lifecycleGeneration: owner.lifecycleGeneration,
    messageJson: owner.messageJson,
    deferredChatRecovery: owner.deferredChatRecovery,
    redeliveredMedia: owner.redeliveredMedia,
    mentionInvitation: owner.mentionInvitation,
    preparedAuthority:
      owner.authority || owner.sources?.some((source) => source.authority) ? true : undefined,
    ...(owner.sources ? { sources: owner.sources.map(copySessionPendingInputWorkerFacts) } : {}),
  };
}

export function publishConsumedSessionPendingInputSources(
  owner: SessionPendingInputOwner | undefined,
  sources: readonly SessionPendingInputOwner[],
  consumedInputIds?: ReadonlySet<string>,
): void {
  for (const source of sources) {
    if (consumedInputIds && !consumedInputIds.has(source.inputId)) {
      continue;
    }
    source.consumed = true;
    if (owner?.sources) {
      source.promotedOwner = owner;
    }
  }
}

export function publishSessionPendingInputWorkerReceipt(
  owner: SessionPendingInputOwner,
  receipt: SessionPendingInputWorkerReceipt,
): void {
  owner.transcriptInputId = receipt.transcriptInputId;
  publishConsumedSessionPendingInputSources(
    owner,
    owner.sources ?? [owner],
    new Set(receipt.consumedInputIds),
  );
}

export async function collectForeignLiveSessionPendingInputEntries(
  params: {
    readLiveOwners: () => Iterable<SessionPendingInputOwner>;
    currentOwner: SessionPendingInputOwner | undefined;
    assertActive: (owner: SessionPendingInputOwner) => void;
  },
  scope: { databasePath: string; sessionId: string; sessionKey: string },
): Promise<ReadonlyMap<string, string>> {
  const entries = new Map<string, string>();
  const eligible = (owner: SessionPendingInputOwner) =>
    owner !== (params.currentOwner?.promotedOwner ?? params.currentOwner) &&
    !entries.has(owner.transcriptInputId) &&
    owner.workerDatabasePath === scope.databasePath &&
    owner.sessionId === scope.sessionId &&
    owner.sessionKey === scope.sessionKey;
  const sources = [...params.readLiveOwners()];
  for (const source of sources) {
    if (source.awaitsCommittedReply || !eligible(source.promotedOwner ?? source)) {
      continue;
    }
    try {
      params.assertActive(source);
      if (source.authority) {
        source.authority.assertLifetimeCurrent();
      } else {
        const checking = source.assertReadCurrent();
        if (checking !== undefined) {
          await checking;
        }
      }
      params.assertActive(source);
      const owner = source.promotedOwner ?? source;
      if (eligible(owner)) {
        entries.set(owner.transcriptInputId, owner.idempotencyKey);
      }
    } catch {}
  }
  return entries;
}

function visitPendingInputSources(
  sources: readonly SessionPendingInputOwner[],
  verb: "finish" | "release" | "relinquish",
  visit: (source: SessionPendingInputOwner) => void,
): void {
  const failures: unknown[] = [];
  for (const source of sources) {
    try {
      visit(source);
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length) {
    throw new AggregateError(failures, `Failed to ${verb} collected input custody`);
  }
}

export function finishPendingInputSources(
  sources: readonly SessionPendingInputOwner[],
  disposition: "cancelled" | "interrupted",
  endCause: SessionPendingInputEndCause,
): void {
  visitPendingInputSources(sources, "finish", (source) => source.finish(disposition, endCause));
}

export function releasePendingInputSources(sources: readonly SessionPendingInputOwner[]): void {
  visitPendingInputSources(sources, "release", (source) => source.release());
}

export function relinquishPendingInputSources(sources: readonly SessionPendingInputOwner[]): void {
  visitPendingInputSources(sources, "relinquish", (source) => source.relinquish());
}

export async function settlePendingInputReceipts(
  receipts: readonly SessionPendingInputReceipt[],
): Promise<void> {
  const results = await Promise.allSettled(receipts.map(async (receipt) => receipt.settled?.()));
  throwIfSettledRejected(results, "Failed to settle collected input custody");
}
