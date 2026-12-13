import { registerReplyTurnStore, runWithTurnObjectOwner } from "../infra/turn-object-census.js";
import { runWithAsyncStore } from "../shared/async-store.js";
import type {
  ReplyOperation,
  SessionControllerInput,
  SessionControllerMailboxClaim,
} from "./session-controller.contracts.js";
import {
  matchingEntries,
  inputMatchesSessionId,
  selectedClaims,
  selectedEffects,
  selectedOperations,
} from "./session-controller.lifecycle-projections.js";
import { ownerContext } from "./session-controller.owner-context.js";
import { assertSessionControllerOperation } from "./session-controller.state.js";
import { targetFrom, type SessionTarget } from "./session-controller.target.js";

export function withSessionControllerOwner<T>(operation: ReplyOperation, run: () => T): T {
  assertSessionControllerOperation(operation);
  const current = ownerContext.getStore();
  const store = {
    sourceInput: current?.sourceInput,
    operation,
    claim: current?.claim,
    effects: current?.effects ?? new Set(),
    mutations: current?.mutations ?? new Set(),
  };
  registerReplyTurnStore(operation, store);
  return runWithTurnObjectOwner(operation, () => runWithAsyncStore(ownerContext, store, run));
}
export function getCurrentSessionControllerOwner(): ReplyOperation | undefined {
  return ownerContext.getStore()?.operation;
}

export function getCurrentSessionControllerClaim(): SessionControllerMailboxClaim | undefined {
  return ownerContext.getStore()?.claim;
}
export function withSessionControllerClaim<T>(
  claim: SessionControllerMailboxClaim,
  run: () => T,
): T {
  if (
    claim.released ||
    claim.releaseRequested ||
    claim.mailbox.claim !== claim ||
    claim.mailbox.owner.mailbox !== claim.mailbox
  ) {
    throw new Error("Mailbox claim is no longer current");
  }
  const current = ownerContext.getStore();
  const store = {
    sourceInput: current?.sourceInput,
    operation: claim.operation,
    claim,
    effects: current?.effects ?? new Set(),
    mutations: current?.mutations ?? new Set(),
  };
  if (claim.operation) {
    registerReplyTurnStore(claim.operation, store);
    return runWithTurnObjectOwner(claim.operation, () =>
      runWithAsyncStore(ownerContext, store, run),
    );
  }
  return runWithAsyncStore(ownerContext, store, run);
}
/** True when the input is claimed by the turn executing in this async context. */
export function isCurrentSessionControllerTurnInput(input: SessionControllerInput): boolean {
  const current = ownerContext.getStore();
  if (current?.sourceInput === input) {
    return true;
  }
  const claim = input.claim;
  return Boolean(
    claim &&
    current &&
    (claim === current.claim ||
      (current.operation !== undefined && claim.operation === current.operation)),
  );
}

/** Identify raw cleanup without granting a turn, effect admission, or execution authority. */
export function withSessionControllerSource<T>(input: SessionControllerInput, run: () => T): T {
  const current = ownerContext.getStore();
  return runWithAsyncStore(
    ownerContext,
    {
      sourceInput: input,
      operation: current?.operation,
      claim: current?.claim,
      effects: current?.effects ?? new Set(),
      mutations: current?.mutations ?? new Set(),
    },
    run,
  );
}

export function sourceSettlements(
  target: SessionTarget,
  requiredSessionId?: string,
  selection: "all" | "admissions" | "retiring" = "all",
): Promise<void>[] {
  return matchingEntries(target).flatMap(
    (entry) =>
      entry.mailbox?.entries
        .filter(
          (input) =>
            inputMatchesSessionId(input, requiredSessionId) &&
            (selection !== "admissions" || (input.claim !== undefined && !input.claim.operation)) &&
            (selection !== "retiring" || input.retirementRequested) &&
            !isCurrentSessionControllerTurnInput(input),
        )
        .map((input) => input.settlement.promise) ?? [],
  );
}

function hasQueuedInput(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId: string | undefined,
  counts: (input: SessionControllerInput) => boolean,
): boolean {
  return matchingEntries(targetFrom({ scope, identities, agentId })).some((entry) => {
    const mailbox = entry.mailbox;
    return Boolean(
      mailbox &&
      (mailbox.droppedCount > 0 ||
        mailbox.entries.some(
          (input) =>
            input.phase !== "consumed" &&
            !isCurrentSessionControllerTurnInput(input) &&
            counts(input),
        )),
    );
  });
}

/** Includes direct producers and accepted unbound sources, not only reply payloads. */
export function hasSessionControllerQueuedWork(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
): boolean {
  return hasQueuedInput(scope, identities, agentId, () => true);
}

/**
 * Queued work that becomes a reply turn: a bound reply source or a reserved one still preparing.
 * A native task with no reply source (for example post-turn session maintenance) is not a turn.
 */
export function hasSessionControllerQueuedTurn(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
  isTurn?: (input: SessionControllerInput) => boolean,
): boolean {
  return hasQueuedInput(
    scope,
    identities,
    agentId,
    (input) => input.source !== undefined || input.task === undefined || isTurn?.(input) === true,
  );
}
export function isCompetingSessionControllerWorkActive(
  scope: string,
  identities: Iterable<string | undefined>,
  agentId?: string,
): boolean {
  const target = targetFrom({ scope, identities, agentId });
  const current = ownerContext.getStore();
  return (
    selectedClaims(target).some(
      (claim) =>
        claim !== current?.claim && (!current?.operation || claim.operation !== current.operation),
    ) ||
    [...selectedOperations([target])].some((operation) => operation !== current?.operation) ||
    [...selectedEffects([target])].some(
      (effect) =>
        (effect.phase === "acquired" || effect.phase === "writer") && !current?.effects.has(effect),
    )
  );
}
